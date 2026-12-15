/**
 * The workspace: one VFS joined to one git branch on the same Durable Object
 * SQLite database.
 * @module workspace/workspace
 */

import {
    GitError,
    createSqliteObjectStore,
    createSqliteRefStore,
    diffTrees,
    readCommit,
} from '../git/index.js';
import { checkVfsInvariants, createVirtualFileSystem } from '../vfs/index.js';
import { canonicalizePath } from '../vfs/paths.js';
import { listChanges, listFilesAt, pruneTombstones } from '../vfs/tree.js';
import {
    buildLocalChanges,
    fromTreeChange,
    listTreeFilesAt,
    loadIgnoreMatcher,
    selectChangesAt,
    takeSnapshot,
} from './local-changes.js';
import { compareUtf8, getParentPath, isAtOrBelow, toGitPath } from './paths.js';
import { pruneWorkspace } from './prune.js';
import {
    deleteConflictRecords,
    openWorkspaceSchema,
    readConflictRecords,
    readDeferredPaths,
    readWorkspaceMeta,
} from './schema.js';
import { cloneWorkspace, syncWorkspace } from './sync.js';
import { formatUnifiedDiff } from './unified-diff.js';


/**
 * @typedef {Object} Identity
 * @property {string} name - Must not contain `<`, `>` or a newline
 * @property {string} email - Must not contain `<`, `>` or a newline
 */

/**
 * @typedef {Object} SyncResult
 * @property {boolean} isCloned - True when this sync cloned the branch
 * @property {string} commit - The commit the VFS now matches (the new last
 *   synced commit)
 * @property {string|null} previousCommit - The last synced commit before the
 *   sync; `null` for a clone
 * @property {boolean} isPushed - True when a commit was pushed
 * @property {Array<{path: string, status: string}>} committed - Local
 *   changes pushed; `status` is `'added' | 'modified' | 'deleted'`
 * @property {Array<{path: string, status: string}>} pulled - Remote changes
 *   brought into the VFS (every file for a clone); `status` as in
 *   `committed`
 * @property {Array<{path: string, branch: string}>} conflicts - Local
 *   changes the remote version replaced, each recorded in `ws_conflicts`
 *   with the conflict branch that keeps them
 * @property {string|null} conflictBranch - The full ref of the conflict
 *   branch pushed by this sync, or `null`
 * @property {string[]} deferred - Remote changes skipped because a local
 *   write landed on the path during the sync
 * @property {string[]} replacedUntracked - Untracked VFS entries replaced by
 *   remote files
 * @property {number} attempts - Push attempts made; 0 for a clone
 * @property {{objects: number, shallowAdded: number, shallowRemoved: number, retainSkipped: string[], tombstones: number}} pruned -
 *   The prune that ends the sync; `retainSkipped` is `[]` for a clone
 */

/**
 * @typedef {Object} WorkspaceStatus
 * @property {string} branch
 * @property {string} commit - The last synced commit
 * @property {number} rev - The current VFS rev
 * @property {Array<{path: string, status: string}>} changes - Local changes
 *   a sync would commit, sorted by path; `status` is `'added' | 'modified'
 *   | 'deleted'`
 * @property {Array<{path: string, branch: string, localCommit: string, remoteCommit: string, createdAt: number}>} conflicts
 * @property {string[]} deferred
 */

/**
 * @typedef {Object} CommitInfo
 * @property {string} oid - The commit oid
 * @property {string} tree - The root tree oid
 * @property {string[]} parents - Parent oids in order
 * @property {import('../git/object/commit.js').Identity} author - `{ name,
 *   email, timestamp, timezone }`; `timestamp` in seconds
 * @property {import('../git/object/commit.js').Identity} committer
 * @property {string} message - Verbatim, including its trailing newline
 */

/**
 * @typedef {Object} CommitFile
 * @property {string} path - The VFS path, such as `/src/a.txt`
 * @property {string} oid - The blob oid (a commit oid for a gitlink)
 * @property {string} mode - `'100644' | '100755'`; `'120000'` (symlink) or
 *   `'160000'` (gitlink) only in commits the workspace did not make
 */

/**
 * @typedef {Object} CommitChange
 * @property {string} path - The VFS path
 * @property {string} status - `'added' | 'modified' | 'deleted'`; a
 *   mode-only change is `'modified'` with equal oids
 * @property {string|null} oldOid - `null` when added
 * @property {string|null} newOid - `null` when deleted
 * @property {string|null} oldMode - `null` when added
 * @property {string|null} newMode - `null` when deleted
 */

/**
 * @typedef {Object} Workspace
 * @property {import('../vfs/file-system.js').VirtualFileSystem} fs - The
 *   VFS; its methods never wait for a sync
 * @property {function(Object=): Promise<SyncResult>} sync -
 *   `sync({ message, identity, onConflict, onto })`: the first call clones the
 *   branch into an empty VFS (validating, then ignoring, `onConflict`;
 *   rejecting any `onto` with `InvalidArgument` `'stale-onto'`,
 *   `data.expected` `null`, before cloning);
 *   later calls commit the local changes, pull and push (see
 *   `syncWorkspace` in `workspace/sync.js`). `message` defaults to
 *   `Update <n> files` followed by one `A|M|D <path>` line per change (at
 *   most 20); `identity` defaults to the workspace identity. A local change that conflicts with a
 *   remote one (the same path changed differently, a file against a
 *   directory, or a path a previous sync deferred) loses by default
 *   (`onConflict: 'remote-wins'`): the remote
 *   version is kept, the original local commit is pushed to
 *   `refs/heads/conflicts/<workspaceId>/<YYYYMMDD>T<HHMMSSmmm>Z-<oid8>` (UTC
 *   time, first 8 hex digits of the local commit), and the path
 *   is recorded until `clearConflicts`. With `onConflict: 'stop'` the sync
 *   pushes nothing, changes nothing and rejects with `GitError`
 *   `Conflict` (`'diverged'`, with `data.baseCommit`, `localCommit`,
 *   `remoteCommit` and `conflicts`). Any other `onConflict` is a
 *   `TypeError`. `onto`, the `remoteCommit` of a stopped sync, commits the
 *   caller's resolution on that commit instead of the last synced one:
 *   paths the VFS changed win, the rest keep `onto`'s version, and only
 *   remote changes after `onto` can conflict; paths a previous sync
 *   deferred no longer count as remote changes. It must be 40 lowercase hex
 *   characters (else `TypeError`) and equal `refs/remotes/origin/<branch>`
 *   (else `InvalidArgument` `'stale-onto'`, with `data.expected` and
 *   `data.actual`, changing nothing); an unstored `onto` is `NotFound`
 *   (`data.oid`). Rejects with `GitError` `Conflict`
 *   (`'workspace-not-empty'`) when the VFS is not empty before the first
 *   clone; `Unsupported` (`'symlink'`, `'submodule'`, `'invalid-path'`,
 *   with `data.path`) when the branch has content the VFS cannot hold (a
 *   clone leaves no refs; a pull keeps the last synced state);
 *   `PushRejected` (`'retries-exhausted'`) after 5 rejected pushes; or any
 *   clone, fetch or push error. A failed sync leaves the VFS and the local
 *   changes as they were, except for a failure of the final prune (such as
 *   a `retainCommits` error): the push, the VFS apply and the synced state
 *   are then already done, and the next `sync()` or `prune()` retries the
 *   prune.
 * @property {function(): Promise<boolean>} isCloned - Resolves `true` once
 *   the first sync has cloned the branch; `false` before and during it. Does
 *   not wait for a running sync.
 * @property {function(): Promise<WorkspaceStatus>} status - Rejects with
 *   `GitError` `NotFound` (`'not-cloned'`) before the first clone
 * @property {function(string=): Promise<string>} diff - `diff(path)`: a
 *   git-style unified diff of the local changes at or below `path` (all
 *   changes when omitted), in path order; `''` when nothing changed.
 *   Rejects as `status`, or with `VfsError` `EINVAL` for a bad path.
 * @property {function(Object=): Promise<number>} clearConflicts -
 *   `clearConflicts({ paths })`: deletes the conflict records of `paths`
 *   (every record when omitted) and resolves the number deleted. Records
 *   are never cleared otherwise. Rejects with `TypeError` when `paths` is
 *   not an array, and with `VfsError` `EINVAL` for a bad path.
 * @property {function(): Promise<{objects: number, shallowAdded: number, shallowRemoved: number, retainSkipped: string[], tombstones: number}>} prune -
 *   Deletes unreachable objects untouched for `gcGraceMs` and VFS
 *   tombstones at or below the synced rev, and resets the shallow record;
 *   every sync also runs it. The roots include the commits `retainCommits`
 *   returns; `retainSkipped` lists those not kept. Rejects as `status`, with
 *   `TypeError` for a bad `retainCommits` value, or with the error
 *   `retainCommits` throws; nothing is deleted then.
 * @property {function(): Promise<string[]>} checkInvariants - Resolves one
 *   description per violated invariant; empty when the workspace is sound
 * @property {function(string): Promise<CommitInfo>} readCommitInfo -
 *   `readCommitInfo(oid)`: a stored commit, parsed. Does not wait for a
 *   running sync. Rejects with `TypeError` when `oid` is not 40 lowercase
 *   hex characters (checked first); `GitError` `NotFound` (`'not-cloned'`)
 *   before the first clone; `NotFound` with `data.oid` for a missing
 *   object; `ParseError` (`'type-mismatch'`) for an object of another type.
 *   Only the last synced commit, `refs/heads/<branch>`,
 *   `refs/remotes/origin/<branch>` and the `retainCommits` commits are
 *   guaranteed readable; prune may delete anything else.
 * @property {function(string): Promise<CommitFile[]>} listFilesAt -
 *   `listFilesAt(commitOid)`: every file in the commit's tree, sorted by
 *   the UTF-8 bytes of the path. Reads the commit and its trees, not the
 *   blobs. Does not wait for a running sync; rejects as `readCommitInfo`
 *   (`data.oid` may name a tree of the commit).
 * @property {function(string): Promise<Uint8Array>} readBlob -
 *   `readBlob(oid)`: a blob's bytes, in a new array on every call. Does not
 *   wait for a running sync; rejects as `readCommitInfo`.
 * @property {function(string, string): Promise<CommitChange[]>} diffCommits -
 *   `diffCommits(oldCommitOid, newCommitOid)`: the file changes between the
 *   two commits' trees, like `git diff-tree -r`, sorted by the UTF-8 bytes
 *   of the path; `[]` for equal trees. Reads the commits and the trees on
 *   changed paths, not the blobs. Does not wait for a running sync; rejects
 *   as `readCommitInfo`.
 */

const DEFAULT_GC_GRACE_MS = 10 * 60 * 1000;

const HEX_OID_PATTERN = /^[0-9a-f]{40}$/;

const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const FORBIDDEN_IDENTITY_CHARACTERS = /[<>\n]/;
const ON_CONFLICT_VALUES = new Set([ 'remote-wins', 'stop' ]);

// git check-ref-format rules for the branch part of refs/heads/<branch>.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_REF_CHARACTERS = /[\x00-\x20\x7f~^:?*[\\]/;


/**
 * Creates a workspace over a Durable Object's storage, creating or upgrading
 * the `git_`, `vfs_` and `ws_` tables. Keep one instance per Durable Object:
 * `sync`, `status`, `diff`, `clearConflicts`, `prune` and `checkInvariants`
 * run one at a time within an instance, and a second instance over the same
 * storage has its own lock. `isCloned`, `readCommitInfo`, `listFilesAt`,
 * `readBlob`, `diffCommits` and `fs` never wait.
 * @param {import('../vfs/file-system.js').SqliteStorage} storage - The
 *   Durable Object's `ctx.storage`
 * @param {Object} options
 * @param {Object} options.remote
 * @param {string} options.remote.url - The repository URL
 * @param {HeadersInit} [options.remote.headers] - Sent unchanged with every
 *   request; never included in errors or results
 * @param {Function} [options.remote.fetch=globalThis.fetch]
 * @param {string} options.branch - A short branch name, such as `main`
 * @param {Identity} options.identity - The commit author and committer
 * @param {string} options.workspaceId - Names conflict branches; see
 *   {@link isValidWorkspaceId}
 * @param {function(): number} [options.now] - Milliseconds since the epoch;
 *   defaults to `Date.now()`
 * @param {number} [options.gcGraceMs=600000] - How long an unreferenced
 *   object survives prune after its last write
 * @param {number} [options.maxFileSize=16777216] - Passed to the VFS (16 MiB
 *   is the VFS default); an HTTP layer must cap request bodies at the same
 *   value
 * @param {function(): string[]} [options.retainCommits] - Called with no
 *   arguments, synchronously and under the workspace lock, once per prune
 *   (each `prune()` and the prune ending each sync, never the clone). Must
 *   return an array of 40-hex lowercase commit oids; each one stored with
 *   its full tree is kept by the prune (commit and tree, not parents). The
 *   array is not kept or mutated
 * @returns {Workspace}
 * @throws {TypeError} For a bad storage or option
 * @throws {GitError} `Unsupported` (`'schema-too-new'`) when newer code
 *   wrote the database; `InvalidArgument` (`'branch-mismatch'`) when it
 *   belongs to another branch
 */
export function createWorkspace(storage, options) {
    const {
        remote,
        branch,
        identity,
        workspaceId,
        now = () => Date.now(),
        gcGraceMs = DEFAULT_GC_GRACE_MS,
        maxFileSize,
        retainCommits,
    } = options ?? {};

    assertRemote(remote);
    assertBranch(branch);
    assertIdentity(identity, 'options.identity');
    assertWorkspaceId(workspaceId);
    if (typeof now !== 'function') {
        throw new TypeError('options.now must be a function');
    }
    if (!Number.isInteger(gcGraceMs) || gcGraceMs < 0) {
        throw new TypeError('options.gcGraceMs must be a non-negative integer');
    }
    if (retainCommits !== undefined && typeof retainCommits !== 'function') {
        throw new TypeError('options.retainCommits must be a function');
    }

    const objects = createSqliteObjectStore(storage, { now });
    const refs = createSqliteRefStore(storage);
    const fs = createVirtualFileSystem(storage, maxFileSize === undefined ? { objects, now } : { objects, now, maxFileSize });
    openWorkspaceSchema(storage, { branch });

    const { sql } = storage;
    const repo = { objects, refs };
    const network = { url: remote.url, headers: remote.headers, fetch: remote.fetch };
    const context = {
        storage,
        repo,
        network,
        branch,
        workspaceId,
        identity,
        now,
        gcGraceMs,
        retainCommits: retainCommits ?? null,
    };

    let lockTail = Promise.resolve();

    function withLock(fn) {
        const result = lockTail.then(fn);
        lockTail = result.catch(() => {});
        return result;
    }

    function assertCloned() {
        if (readWorkspaceMeta(sql).syncedCommit === null) {
            throw new GitError('NotFound', 'The workspace has not been cloned yet', { data: { reason: 'not-cloned' } });
        }
    }

    async function readLocalChanges() {
        assertCloned();
        const snapshot = takeSnapshot(storage);
        const conflicts = readConflictRecords(sql);
        const deferred = readDeferredPaths(sql);
        const changes = await buildLocalChanges(objects, snapshot);

        return { snapshot, conflicts, deferred, changes };
    }

    // Returns the store's array: a new one on every read, so the caller owns it.
    async function readBlobData(oid) {
        const object = await objects.read(oid);
        if (object === null) {
            throw new GitError('NotFound', `Blob ${ oid } not found`, { data: { oid } });
        }
        if (object.type !== 'blob') {
            throw new GitError('ParseError', `Object ${ oid } is a ${ object.type }, expected a blob`, {
                data: { reason: 'type-mismatch', oid, expected: 'blob', actual: object.type },
            });
        }
        return object.data;
    }

    async function formatChangeDiff(change) {
        return formatUnifiedDiff({
            path: toGitPath(change.path),
            oldBytes: change.oldOid === null ? null : await readBlobData(change.oldOid),
            newBytes: change.newOid === null ? null : await readBlobData(change.newOid),
            oldOid: change.oldOid,
            newOid: change.newOid,
            oldMode: change.oldMode,
            newMode: change.newMode,
        });
    }

    return {
        fs,

        // No lock: one row read, so a caller is never queued behind a sync.
        // The clone sets synced_commit last, so this stays false during it.
        async isCloned() {
            return readWorkspaceMeta(sql).syncedCommit !== null;
        },

        // The read methods take no lock: objects are immutable and content
        // addressed, so a concurrent sync can only make a read fail with
        // NotFound (its prune deleted the object).
        async readCommitInfo(oid) {
            assertOid(oid, 'readCommitInfo oid');
            assertCloned();

            const { tree, parents, author, committer, message } = await readCommit(objects, oid);
            return { oid, tree, parents, author, committer, message };
        },

        async listFilesAt(commitOid) {
            assertOid(commitOid, 'listFilesAt commitOid');
            assertCloned();

            const { tree } = await readCommit(objects, commitOid);
            const files = await listTreeFilesAt(objects, tree, '/');

            return Array.from(files, ([ path, { oid, mode } ]) => ({ path, oid, mode }))
                .sort((a, b) => compareUtf8(a.path, b.path));
        },

        async readBlob(oid) {
            assertOid(oid, 'readBlob oid');
            assertCloned();

            // No copy: the SQLite store resolves a new array on every read.
            return await readBlobData(oid);
        },

        async diffCommits(oldCommitOid, newCommitOid) {
            assertOid(oldCommitOid, 'diffCommits oldCommitOid');
            assertOid(newCommitOid, 'diffCommits newCommitOid');
            assertCloned();

            // In order, so a missing old commit is the one reported.
            const oldCommit = await readCommit(objects, oldCommitOid);
            const newCommit = await readCommit(objects, newCommitOid);
            const changes = await diffTrees(objects, oldCommit.tree, newCommit.tree);

            return changes
                .map((change) => {
                    const { path, status, oldOid, newOid, oldMode, newMode } = fromTreeChange(change);
                    return { path, status, oldOid, newOid, oldMode, newMode };
                })
                .sort((a, b) => compareUtf8(a.path, b.path));
        },

        async sync(syncOptions) {
            assertSyncOptions(syncOptions);

            return await withLock(async () => {
                if (readWorkspaceMeta(sql).syncedCommit === null) {
                    return await cloneWorkspace(context, syncOptions);
                }
                return await syncWorkspace(context, syncOptions);
            });
        },

        status() {
            return withLock(async () => {
                const { snapshot, conflicts, deferred, changes } = await readLocalChanges();

                return {
                    branch,
                    commit: snapshot.syncedCommit,
                    rev: snapshot.rev,
                    changes: changes.map(toPathStatus),
                    conflicts,
                    deferred,
                };
            });
        },

        async diff(path) {
            const root = path === undefined ? '/' : canonicalizePath(path, 'diff').path;

            return await withLock(async () => {
                const { changes } = await readLocalChanges();

                let text = '';
                for (const change of selectChangesAt(changes, root)) {
                    text += await formatChangeDiff(change);
                }
                return text;
            });
        },

        async clearConflicts(clearOptions) {
            const paths = normalizeConflictPaths(clearOptions);

            return await withLock(async () => storage.transactionSync(() => deleteConflictRecords(sql, paths)));
        },

        prune() {
            return withLock(async () => {
                assertCloned();
                const pruned = await pruneWorkspace(context);

                // The apply already deletes these; this only catches leftovers.
                const tombstones = storage.transactionSync(() => pruneTombstones(sql, readWorkspaceMeta(sql).syncedRev));

                return { ...pruned, tombstones };
            });
        },

        checkInvariants() {
            return withLock(async () => await checkWorkspaceInvariants(storage, objects));
        },
    };
}

/**
 * Tests whether a value is a valid workspace id: 1 to 100 characters from
 * `[A-Za-z0-9._-]`, starting with a letter or digit, with no `..` and not
 * ending in `.lock` or `.`. `createWorkspace` throws `TypeError` for any
 * other `workspaceId`.
 * @param {*} value
 * @returns {boolean}
 */
export function isValidWorkspaceId(value) {
    // `..` would make the conflict branch name an invalid ref.
    return typeof value === 'string'
        && WORKSPACE_ID_PATTERN.test(value)
        && !value.includes('..')
        && !value.endsWith('.lock')
        && !value.endsWith('.');
}


// Checks the VFS invariants and the workspace invariant that lets a sync
// compare only the paths changed since the last sync: every tracked path
// outside those affected roots has the same oid and mode in the VFS as in
// the last synced commit's tree, and every VFS file outside them is tracked
// or ignored.
async function checkWorkspaceInvariants(storage, objects) {
    const { sql } = storage;
    const violations = await checkVfsInvariants(storage, { objects });

    const meta = readWorkspaceMeta(sql);
    const deferred = readDeferredPaths(sql);

    if (meta.syncedCommit === null) {
        if (meta.syncedRev !== null) {
            violations.push('synced_rev is set without synced_commit');
        }
        if (deferred.length > 0) {
            violations.push('ws_deferred has rows before the first clone');
        }
        return violations;
    }

    // Everything from here to the first await describes one rev.
    const snapshot = takeSnapshot(storage);
    const files = listFilesAt(sql, '/');
    const { removed } = listChanges(sql, 0);

    if (!Number.isInteger(meta.syncedRev) || meta.syncedRev > snapshot.rev) {
        violations.push(`synced_rev ${ meta.syncedRev } is not an integer at or below rev ${ snapshot.rev }`);
    }
    for (const tombstone of removed) {
        if (tombstone.rev <= meta.syncedRev) {
            violations.push(`tombstone ${ tombstone.path } at rev ${ tombstone.rev } is at or below synced_rev`);
        }
    }

    const ignoreFiles = new Map();
    for (const file of files) {
        if (file.path.endsWith('/.gitignore')) {
            ignoreFiles.set(getParentPath(file.path), file.oid);
        }
    }

    let tracked;
    try {
        const { tree } = await readCommit(objects, meta.syncedCommit);
        tracked = await listTreeFilesAt(objects, tree, '/');
    } catch (error) {
        violations.push(`synced commit ${ meta.syncedCommit } is unreadable: ${ error.message }`);
        return violations;
    }

    const matcher = await loadIgnoreMatcher(objects, ignoreFiles);
    const isCovered = (path) => snapshot.roots.some((root) => isAtOrBelow(path, root));
    const current = new Map(files.map((file) => [ file.path, file ]));

    for (const [ path, base ] of tracked) {
        if (base.mode !== '100644' && base.mode !== '100755') {
            violations.push(`tracked path ${ path } has unsupported mode ${ base.mode }`);
        }
        if (isCovered(path)) {
            continue;
        }

        const file = current.get(path);
        if (file === undefined) {
            violations.push(`tracked path ${ path } is missing from the VFS but not covered by a change`);
        } else if (file.oid !== base.oid || (file.isExecutable ? '100755' : '100644') !== base.mode) {
            violations.push(`tracked path ${ path } differs from the synced commit but is not covered by a change`);
        }
    }

    for (const file of files) {
        if (!isCovered(file.path) && !tracked.has(file.path) && !matcher.isIgnored(file.path, false)) {
            violations.push(`untracked file ${ file.path } is neither ignored nor covered by a change`);
        }
    }

    return violations;
}

function assertOid(value, label) {
    // RegExp.test coerces, so an array or object could otherwise pass.
    if (typeof value !== 'string' || !HEX_OID_PATTERN.test(value)) {
        throw new TypeError(`${ label } must be 40 lowercase hex characters`);
    }
}

function toPathStatus(change) {
    return { path: change.path, status: change.status };
}

function normalizeConflictPaths(clearOptions) {
    const { paths } = clearOptions ?? {};

    if (paths === undefined) {
        return null;
    }
    if (!Array.isArray(paths)) {
        throw new TypeError('clearConflicts options.paths must be an array');
    }
    return paths.map((path) => canonicalizePath(path, 'clearConflicts').path);
}

function assertRemote(remote) {
    if (remote === null || typeof remote !== 'object') {
        throw new TypeError('options.remote must be an object');
    }
    if (typeof remote.url !== 'string' || remote.url === '') {
        throw new TypeError('options.remote.url must be a non-empty string');
    }
    if (remote.fetch !== undefined && typeof remote.fetch !== 'function') {
        throw new TypeError('options.remote.fetch must be a function');
    }
}

function assertBranch(branch) {
    if (typeof branch !== 'string' || branch === '') {
        throw new TypeError('options.branch must be a non-empty string');
    }

    const components = branch.split('/');
    const isValid = !FORBIDDEN_REF_CHARACTERS.test(branch)
        && !branch.includes('..')
        && !branch.includes('@{')
        && branch !== '@'
        && !branch.startsWith('-')
        && !branch.endsWith('.')
        && components.every((component) => component !== '' && !component.startsWith('.') && !component.endsWith('.lock'));

    if (!isValid) {
        throw new TypeError(`options.branch is not a valid branch name: ${ JSON.stringify(branch) }`);
    }
}

function assertIdentity(identity, label) {
    if (identity === null || typeof identity !== 'object') {
        throw new TypeError(`${ label } must be an object`);
    }
    for (const field of [ 'name', 'email' ]) {
        const value = identity[field];
        if (typeof value !== 'string' || value === '' || FORBIDDEN_IDENTITY_CHARACTERS.test(value)) {
            throw new TypeError(`${ label }.${ field } must be a non-empty string without <, > or a newline`);
        }
    }
}

function assertWorkspaceId(workspaceId) {
    if (!isValidWorkspaceId(workspaceId)) {
        throw new TypeError(`options.workspaceId is not valid: ${ JSON.stringify(workspaceId) }`);
    }
}

function assertSyncOptions(syncOptions) {
    const { message, identity, onConflict, onto } = syncOptions ?? {};

    if (message !== undefined && (typeof message !== 'string' || message === '')) {
        throw new TypeError('sync options.message must be a non-empty string');
    }
    if (identity !== undefined) {
        assertIdentity(identity, 'sync options.identity');
    }
    if (onConflict !== undefined && !ON_CONFLICT_VALUES.has(onConflict)) {
        throw new TypeError('sync options.onConflict must be \'remote-wins\' or \'stop\'');
    }
    if (onto !== undefined) {
        assertOid(onto, 'sync options.onto');
    }
}
