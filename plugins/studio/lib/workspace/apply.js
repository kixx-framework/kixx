/**
 * Writing remote changes into the VFS: the one synchronous transaction that
 * moves the workspace from the VFS state at the rev a sync started from to
 * the commit it pushed or pulled, and the checks that refuse content the VFS
 * cannot hold.
 * @module workspace/apply
 */

import { GitError, MODES, readTree, readSqliteObjectInfo } from '../git/index.js';
import { canonicalizePath, validateName } from '../vfs/paths.js';
import {
    createTarget,
    createTransactionContext,
    isRootEmpty,
    listChanges,
    listDirectory,
    listFilesAt,
    makeDirectory,
    pruneTombstones,
    removeEntry,
    resolveTarget,
    setFile,
} from '../vfs/tree.js';
import { getParentPath, listAncestors, toVfsPath } from './paths.js';
import { replaceDeferredPaths, writeSyncedState } from './schema.js';


const SYSCALL = 'sync';
const IGNORE_FILE_NAME = '.gitignore';


/**
 * @typedef {Object} ApplyResult
 * @property {string[]} deferred - Paths skipped because a write landed on
 *   them (or on an ancestor or descendant) during the sync
 * @property {string[]} replacedUntracked - Untracked VFS entries removed or
 *   overwritten because they blocked a remote change
 * @property {number} tombstones - Tombstones pruned at or below the new
 *   `synced_rev`
 * @property {number} syncedRev - The `synced_rev` written
 */


/**
 * Applies remote changes to the VFS in one transaction, then records the
 * new synced state.
 *
 * `changes` must be exactly the difference between the VFS's tracked files
 * at rev `rev` and `tree(commit)`. A change is skipped (deferred) when a
 * path changed since `rev` equals it, is its ancestor, or lies below it: a
 * write made during the sync is never clobbered. Deletions run first and
 * remove directories they leave empty. Additions replace untracked
 * obstacles (a file at an ancestor path, a directory at the path, or an
 * untracked file at the path), create parent directories, and set the file
 * by oid, size and executable flag.
 *
 * Afterwards `synced_commit` is `commit` (recorded as the newest version
 * when it changed), `ws_deferred` holds exactly the
 * deferred paths, and tombstones at or
 * below `synced_rev` are deleted. `synced_rev` is `rev` when a write landed
 * since `rev`, so those writes stay visible to the next snapshot. Otherwise
 * it is the VFS rev after this transaction, so the next snapshot does not
 * walk the files this transaction wrote (they equal `tree(commit)`); the
 * exception is a non-empty VFS whose changes include a `.gitignore`, where
 * `rev` is kept so untracked files the new ignore rules expose are found.
 * @param {import('../vfs/file-system.js').SqliteStorage} storage
 * @param {Object} options
 * @param {import('./local-changes.js').LocalChange[]} options.changes -
 *   VFS-form changes; `newOid` and `newMode` are the remote side
 * @param {number} options.rev - The VFS rev the changes are relative to (the
 *   rev at the start of the sync or clone)
 * @param {string} options.commit - The commit the VFS will match
 * @param {number} options.now - Milliseconds since the epoch
 * @returns {ApplyResult}
 * @throws {GitError} `NotFound` when a blob to apply is not stored (the
 *   transaction rolls back)
 */
export function applyRemoteChanges(storage, options) {
    const {
        changes,
        rev,
        commit,
        now,
    } = options ?? {};

    const { sql } = storage;

    return storage.transactionSync(() => {
        const context = createTransactionContext(storage, now);
        const writesSinceRev = listChanges(sql, rev);
        const isDirty = createDirtyTest(writesSinceRev);

        // With no write since rev, the VFS is still exactly as it was at
        // rev, so the emptiness test and the ignore check describe rev.
        const hasWrites = writesSinceRev.removed.length > 0 || writesSinceRev.changed.length > 0;
        const canAdvanceRev = !hasWrites && (isRootEmpty(sql) || !changes.some(isIgnoreFileChange));

        const deferred = [];
        const replacedUntracked = [];

        for (const change of changes) {
            if (change.newOid !== null) {
                continue;
            }
            if (isDirty(change.path)) {
                deferred.push(change.path);
            } else {
                removeTrackedFile(context, change.path);
            }
        }

        for (const change of changes) {
            if (change.newOid === null) {
                continue;
            }
            if (isDirty(change.path)) {
                deferred.push(change.path);
            } else {
                writeTrackedFile(storage, context, change, replacedUntracked);
            }
        }

        replaceDeferredPaths(sql, deferred);
        const syncedRev = canAdvanceRev ? listChanges(sql, Number.MAX_SAFE_INTEGER).rev : rev;
        writeSyncedState(sql, commit, syncedRev, now);
        const tombstones = pruneTombstones(sql, syncedRev);

        return { deferred, replacedUntracked, tombstones, syncedRev };
    });
}

/**
 * Applies changes to the draft (the VFS) in one transaction, all or
 * nothing: restore, discard and revert use it to set the draft to a tree.
 *
 * `changes` must be relative to the VFS's tracked files at rev `rev`. When
 * any write landed after `rev` the transaction rejects before writing
 * anything; nothing is deferred. Deletions run first and remove directories
 * they leave empty; writes replace untracked obstacles and create parent
 * directories, as {@link applyRemoteChanges} does. The synced state,
 * versions and checkpoints are untouched.
 * @param {import('../vfs/file-system.js').SqliteStorage} storage
 * @param {Object} options
 * @param {import('./local-changes.js').LocalChange[]} options.changes -
 *   VFS-form changes; `newOid` and `newMode` are the side to write
 * @param {number} options.rev - The VFS rev the changes were computed at
 * @param {number} options.now - Milliseconds since the epoch
 * @param {boolean} [options.clearDeferred=false] - Also empties
 *   `ws_deferred`
 * @returns {{replacedUntracked: string[]}}
 * @throws {GitError} `Conflict` (`'draft-changed'`, `data.rev`) when a write
 *   landed after `rev`; `NotFound` when a blob to write is not stored (the
 *   transaction rolls back)
 */
export function applyDraftChanges(storage, options) {
    const {
        changes,
        rev,
        now,
        clearDeferred = false,
    } = options ?? {};

    const { sql } = storage;

    return storage.transactionSync(() => {
        const writesSinceRev = listChanges(sql, rev);
        if (writesSinceRev.removed.length > 0 || writesSinceRev.changed.length > 0) {
            throw new GitError('Conflict', `The draft changed after rev ${ rev }`, {
                data: { reason: 'draft-changed', rev },
            });
        }

        const context = createTransactionContext(storage, now);
        const replacedUntracked = [];

        for (const change of changes) {
            if (change.newOid === null) {
                removeTrackedFile(context, change.path);
            }
        }
        for (const change of changes) {
            if (change.newOid !== null) {
                writeTrackedFile(storage, context, change, replacedUntracked);
            }
        }

        if (clearDeferred) {
            replaceDeferredPaths(sql, []);
        }

        return { replacedUntracked };
    });
}

/**
 * Removes every entry of the VFS root in one transaction, ignored files and
 * empty directories included: discard on a never-synced workspace, so the
 * next sync clones.
 * @param {import('../vfs/file-system.js').SqliteStorage} storage
 * @param {number} now - Milliseconds since the epoch
 * @returns {string[]} The files removed, sorted by the UTF-8 bytes of the
 *   path
 */
export function emptyDraft(storage, now) {
    const { sql } = storage;

    return storage.transactionSync(() => {
        const context = createTransactionContext(storage, now);
        const files = listFilesAt(sql, '/').map((file) => file.path);

        for (const { name } of listDirectory(sql, toTarget('/'))) {
            removeEntry(context, toTarget(`/${ name }`), true);
        }

        return files;
    });
}

/**
 * Lists every file of a tree for a clone, refusing anything the VFS cannot
 * hold.
 * @param {import('../git/stores/store-types.js').ObjectStore} objects
 * @param {string} treeOid
 * @returns {Promise<import('./local-changes.js').LocalChange[]>} One
 *   `added` change per file, in tree order
 * @throws {GitError} `Unsupported` as {@link assertStorableEntry}
 */
export async function listCloneFiles(objects, treeOid) {
    const changes = [];

    async function walk(oid, prefix) {
        for (const entry of await readTree(objects, oid)) {
            const path = prefix === '' ? entry.name : `${ prefix }/${ entry.name }`;
            if (entry.mode === MODES.TREE) {
                assertStorableName(path, entry.name);
                await walk(entry.oid, path);
            } else {
                assertStorableEntry(path, entry.mode);
                changes.push({ path: toVfsPath(path), status: 'added', oldOid: null, newOid: entry.oid, oldMode: null, newMode: entry.mode });
            }
        }
    }

    await walk(treeOid, '');
    return changes;
}

/**
 * Refuses a tree leaf the VFS cannot hold: a symlink, a submodule, or a
 * path with a name or length the VFS rejects.
 * @param {string} gitPath - The leaf's git path
 * @param {string} mode
 * @returns {void}
 * @throws {GitError} `Unsupported` with `data.path` (VFS form) and
 *   `data.reason` `'symlink'`, `'submodule'` or `'invalid-path'`
 */
export function assertStorableEntry(gitPath, mode) {
    const path = toVfsPath(gitPath);

    if (mode === MODES.SYMLINK) {
        throw unsupported(path, 'symlink', 'Symlinks are not supported');
    }
    if (mode === MODES.GITLINK) {
        throw unsupported(path, 'submodule', 'Submodules are not supported');
    }

    const names = gitPath.split('/');
    names.forEach((name) => assertStorableName(gitPath, name));

    // The names are valid, so canonicalization changes nothing and only
    // checks the total length.
    try {
        canonicalizePath(path, SYSCALL);
    } catch (error) {
        throw toInvalidPath(path, error);
    }
}


function assertStorableName(gitPath, name) {
    try {
        validateName(name, SYSCALL);
    } catch (error) {
        throw toInvalidPath(toVfsPath(gitPath), error);
    }
}

function toInvalidPath(path, error) {
    if (error.name !== 'VfsError') {
        throw error;
    }
    return new GitError('Unsupported', `The VFS cannot store ${ JSON.stringify(path) }`, {
        data: { reason: 'invalid-path', path, vfsReason: error.data?.reason },
        cause: error,
    });
}

function unsupported(path, reason, message) {
    return new GitError('Unsupported', `${ message }: ${ path }`, { data: { reason, path } });
}

function isIgnoreFileChange(change) {
    return change.path.endsWith(`/${ IGNORE_FILE_NAME }`);
}

// p is dirty when a path changed since the sync's starting rev equals p, is
// its ancestor, or lies below it.
function createDirtyTest(changesSinceRev) {
    const dirty = new Set();
    const dirtyAncestors = new Set();

    for (const { path } of [ ...changesSinceRev.removed, ...changesSinceRev.changed ]) {
        dirty.add(path);
        for (const ancestor of listAncestors(path)) {
            dirtyAncestors.add(ancestor);
        }
    }

    return (path) => dirty.has(path) || dirtyAncestors.has(path) || listAncestors(path).some((ancestor) => dirty.has(ancestor));
}

function toTarget(path) {
    return createTarget(SYSCALL, canonicalizePath(path, SYSCALL));
}

// Resolves without throwing when an ancestor is missing or a file.
function findNode(sql, target) {
    try {
        return resolveTarget(sql, target).node;
    } catch (error) {
        if (error.name === 'VfsError') {
            return null;
        }
        throw error;
    }
}

function removeTrackedFile(context, path) {
    const target = toTarget(path);
    const node = findNode(context.sql, target);

    if (node?.type === 'file') {
        removeEntry(context, target, false);
    }

    // Git has no empty directories: remove the ones this deletion emptied.
    let parent = getParentPath(path);
    while (parent !== '/') {
        const parentTarget = toTarget(parent);
        if (findNode(context.sql, parentTarget)?.type !== 'directory') {
            return;
        }
        try {
            removeEntry(context, parentTarget, false);
        } catch (error) {
            // ENOTEMPTY is checked before anything is written.
            if (error.name === 'VfsError' && error.code === 'ENOTEMPTY') {
                return;
            }
            throw error;
        }
        parent = getParentPath(parent);
    }
}

function writeTrackedFile(storage, context, change, replacedUntracked) {
    const { sql } = context;
    const target = toTarget(change.path);

    // Create parents, replacing untracked files that sit where a directory
    // must go (tracked ones were deleted first or made the path dirty).
    for (let i = 1; i < target.segments.length; i += 1) {
        const segments = target.segments.slice(0, i);
        const ancestor = createTarget(SYSCALL, { path: `/${ segments.join('/') }`, segments });
        const node = findNode(sql, ancestor);

        if (node?.type === 'directory') {
            continue;
        }
        if (node?.type === 'file') {
            removeEntry(context, ancestor, false);
            replacedUntracked.push(ancestor.path);
        }
        makeDirectory(context, ancestor, false);
    }

    const existing = findNode(sql, target);
    if (existing?.type === 'directory') {
        removeEntry(context, target, true);
        replacedUntracked.push(change.path);
    } else if (existing?.type === 'file' && change.status === 'added' && existing.oid !== change.newOid) {
        // Not in the base tree, so the file is untracked (an ignored file the
        // remote now tracks).
        replacedUntracked.push(change.path);
    }

    const info = readSqliteObjectInfo(storage, change.newOid);
    if (info === null || info.type !== 'blob') {
        throw new GitError('NotFound', `Blob ${ change.newOid } not found`, {
            data: { oid: change.newOid, path: change.path },
        });
    }

    setFile(context, target, change.newOid, info.size, change.newMode === MODES.EXECUTABLE);
}
