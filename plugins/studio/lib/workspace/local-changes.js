/**
 * What counts as a local change: the snapshot of the VFS taken at the start
 * of a sync, `status()` or `diff()`, and the builder that compares it with
 * the last synced commit (written S below).
 *
 * Only the paths that changed since `synced_rev` are compared (the
 * "affected roots"); everything else in the VFS equals `tree(S)` by the
 * workspace invariant. Changes are keyed by path and rev, never by inode.
 * @module workspace/local-changes
 */

import { GitError, MODES, readCommit, readTree } from '../git/index.js';
import { listChanges, listFilesAt } from '../vfs/tree.js';
import { createIgnoreMatcher } from './ignore.js';
import { readDeferredPaths, readWorkspaceMeta } from './schema.js';
import { compareUtf8, getParentPath, isAtOrBelow, listAncestors, selectMaximalPaths, toGitPath, toVfsPath } from './paths.js';


const IGNORE_FILE_NAME = '.gitignore';

const textDecoder = new TextDecoder();


/**
 * @typedef {Object} Snapshot
 * @property {string} syncedCommit - The last synced commit (S)
 * @property {number} syncedRev - The VFS rev of S
 * @property {number} rev - The VFS rev at the snapshot
 * @property {string[]} roots - The maximal affected roots, sorted
 * @property {Map<string, import('../vfs/tree.js').FileEntry[]>} files - The
 *   VFS files at or below each root
 * @property {Map<string, string>} ignoreFiles - Directory path to the blob
 *   oid of its `.gitignore`, for every ignore file that applies to a root
 * @property {string[]} deferred - The deferred paths (`ws_deferred`), sorted
 */

/**
 * @typedef {Object} LocalChange
 * @property {string} path - The canonical VFS path
 * @property {string} status - `'added' | 'modified' | 'deleted'`
 * @property {string|null} oldOid - The blob in `tree(S)`; `null` when added
 * @property {string|null} newOid - The blob in the VFS; `null` when deleted
 * @property {string|null} oldMode - `'100644' | '100755'`; `null` when added
 * @property {string|null} newMode - `null` when deleted
 */


/**
 * Takes the snapshot of a cloned workspace. Synchronous: everything it
 * reads describes one VFS rev.
 *
 * The affected roots are every tombstone path, every changed file or
 * directory, the directory of every changed or removed `.gitignore` (so
 * un-ignoring a file brings in old files), and every deferred path.
 * @param {import('../vfs/file-system.js').SqliteStorage} storage
 * @returns {Snapshot}
 */
export function takeSnapshot(storage) {
    const { sql } = storage;
    const { syncedCommit, syncedRev } = readWorkspaceMeta(sql);
    const { rev, removed, changed } = listChanges(sql, syncedRev);

    const affected = [];
    for (const { path } of [ ...removed, ...changed ]) {
        affected.push(path);
        if (path.endsWith(`/${ IGNORE_FILE_NAME }`)) {
            affected.push(getParentPath(path));
        }
    }
    const deferred = readDeferredPaths(sql);
    affected.push(...deferred);

    const roots = selectMaximalPaths(affected);
    const files = new Map();
    const ignoreFiles = new Map();

    for (const root of roots) {
        const entries = listFilesAt(sql, root);
        files.set(root, entries);

        for (const entry of entries) {
            if (entry.path.endsWith(`/${ IGNORE_FILE_NAME }`)) {
                ignoreFiles.set(getParentPath(entry.path), entry.oid);
            }
        }

        for (const directory of listAncestors(root)) {
            if (!ignoreFiles.has(directory)) {
                const oid = readIgnoreFileOid(sql, directory);
                if (oid !== null) {
                    ignoreFiles.set(directory, oid);
                }
            }
        }
    }

    return { syncedCommit, syncedRev, rev, roots, files, ignoreFiles, deferred };
}

/**
 * Compares a snapshot with `tree(S)`. For each root, a VFS file is wanted
 * when it is tracked (in `tree(S)`) or not ignored; a wanted file missing
 * from `tree(S)` is added, a tracked file missing from the VFS is deleted,
 * and a file whose oid or mode differs is modified. Reads trees and ignore
 * files only; writes nothing.
 * @param {import('../git/stores/store-types.js').ObjectStore} objects
 * @param {Snapshot} snapshot
 * @returns {Promise<LocalChange[]>} Sorted by the UTF-8 bytes of the path
 * @throws {GitError} `NotFound` when S, one of its trees, or an ignore
 *   file's blob is missing
 */
export async function buildLocalChanges(objects, snapshot) {
    // Nothing changed since the synced rev: the VFS equals tree(S) without
    // reading it.
    if (snapshot.roots.length === 0) {
        return [];
    }

    const { tree } = await readCommit(objects, snapshot.syncedCommit);
    const matcher = await loadIgnoreMatcher(objects, snapshot.ignoreFiles);
    const treeCache = new Map();
    const changes = [];

    for (const root of snapshot.roots) {
        const tracked = await listTreeFilesAt(objects, tree, root, treeCache);
        const current = snapshot.files.get(root);
        const currentPaths = new Set();

        for (const file of current) {
            currentPaths.add(file.path);

            const base = tracked.get(file.path);
            if (base === undefined && matcher.isIgnored(file.path, false)) {
                continue;
            }

            const mode = file.isExecutable ? MODES.EXECUTABLE : MODES.FILE;
            if (base === undefined) {
                changes.push(createChange(file.path, 'added', null, file.oid, null, mode));
            } else if (base.oid !== file.oid || base.mode !== mode) {
                changes.push(createChange(file.path, 'modified', base.oid, file.oid, base.mode, mode));
            }
        }

        for (const [ path, base ] of tracked) {
            if (!currentPaths.has(path)) {
                changes.push(createChange(path, 'deleted', base.oid, null, base.mode, null));
            }
        }
    }

    return changes.sort((a, b) => compareUtf8(a.path, b.path));
}

/**
 * Builds the changes of a first commit with no parent: every VFS file
 * except the ignored ones, as `'added'`. Nothing is tracked yet, so every
 * `.gitignore` among `files` applies.
 * @param {import('../git/stores/store-types.js').ObjectStore} objects
 * @param {import('../vfs/tree.js').FileEntry[]} files - Every VFS file, as
 *   `listFilesAt(sql, '/')` lists them at one rev
 * @returns {Promise<LocalChange[]>} In the order of `files`
 * @throws {GitError} `NotFound` when an ignore file's blob is missing
 */
export async function buildInitialChanges(objects, files) {
    const ignoreFiles = new Map();
    for (const file of files) {
        if (file.path.endsWith(`/${ IGNORE_FILE_NAME }`)) {
            ignoreFiles.set(getParentPath(file.path), file.oid);
        }
    }

    const matcher = await loadIgnoreMatcher(objects, ignoreFiles);

    return files
        .filter((file) => !matcher.isIgnored(file.path, false))
        .map((file) => createChange(file.path, 'added', null, file.oid, null, file.isExecutable ? MODES.EXECUTABLE : MODES.FILE));
}

/**
 * Lists the leaf entries of a git tree at or below a VFS path: the entry at
 * the path itself, or every leaf below it when it is a directory.
 * @param {import('../git/stores/store-types.js').ObjectStore} objects
 * @param {string} treeOid - The root tree
 * @param {string} path - A canonical VFS path; `/` lists every leaf
 * @param {Map<string, Array>} [treeCache] - Parsed trees by oid, shared
 *   between calls
 * @returns {Promise<Map<string, {oid: string, mode: string}>>} Keyed by VFS
 *   path
 * @throws {GitError} `NotFound` when a tree on the walk is missing
 */
export async function listTreeFilesAt(objects, treeOid, path, treeCache) {
    const cache = treeCache ?? new Map();
    const result = new Map();

    async function readCached(oid) {
        let entries = cache.get(oid);
        if (entries === undefined) {
            entries = await readTree(objects, oid);
            cache.set(oid, entries);
        }
        return entries;
    }

    async function collect(oid, prefix) {
        for (const entry of await readCached(oid)) {
            const entryPath = `${ prefix }/${ entry.name }`;
            if (entry.mode === MODES.TREE) {
                await collect(entry.oid, entryPath);
            } else {
                result.set(entryPath, { oid: entry.oid, mode: entry.mode });
            }
        }
    }

    if (path === '/') {
        await collect(treeOid, '');
        return result;
    }

    const segments = path.slice(1).split('/');
    let entries = await readCached(treeOid);

    for (let i = 0; i < segments.length; i += 1) {
        const entry = entries.find((candidate) => candidate.name === segments[i]);
        if (entry === undefined) {
            return result;
        }

        if (i === segments.length - 1) {
            if (entry.mode === MODES.TREE) {
                await collect(entry.oid, path);
            } else {
                result.set(path, { oid: entry.oid, mode: entry.mode });
            }
            return result;
        }

        if (entry.mode !== MODES.TREE) {
            return result;
        }
        entries = await readCached(entry.oid);
    }

    return result;
}

/**
 * Selects the untracked files a restore, discard or revert must remove
 * (OP15). An untracked file is a VFS file the draft's tree, tree(V), does
 * not hold: tree(V) leaves out exactly the ignored, untracked files. Once
 * the draft becomes the result tree, its `.gitignore` files are the result
 * tree's, so an untracked file those no longer ignore would be committed by
 * the next sync. Each such file the result tree does not hold is selected.
 * A file where the result tree holds a file or a directory, or below a
 * file of the result tree, is left to the apply, which replaces it as an
 * obstacle (`replacedUntracked`). Reads trees and ignore files
 * only.
 * @param {import('../git/stores/store-types.js').ObjectStore} objects
 * @param {Object} options
 * @param {import('../vfs/tree.js').FileEntry[]} options.files - Every VFS
 *   file, listed at the snapshot's rev
 * @param {string} options.draftTree - tree(V)
 * @param {string} options.resultTree - The tree the draft becomes
 * @param {Map<string, Array>} [options.treeCache] - Parsed trees by oid
 * @returns {Promise<string[]>} VFS paths, sorted by their UTF-8 bytes
 * @throws {GitError} `NotFound` when a tree or an ignore file's blob is
 *   missing
 */
export async function selectExposedUntracked(objects, options) {
    const { files, draftTree, resultTree } = options;
    const treeCache = options.treeCache ?? new Map();

    const draftFiles = await listTreeFilesAt(objects, draftTree, '/', treeCache);
    const untracked = files.map((file) => file.path).filter((path) => !draftFiles.has(path));

    if (untracked.length === 0) {
        return [];
    }

    const resultFiles = await listTreeFilesAt(objects, resultTree, '/', treeCache);
    const resultDirectories = new Set();
    const ignoreFiles = new Map();
    for (const [ path, { oid } ] of resultFiles) {
        listAncestors(path).forEach((ancestor) => resultDirectories.add(ancestor));
        if (path.endsWith(`/${ IGNORE_FILE_NAME }`)) {
            ignoreFiles.set(getParentPath(path), oid);
        }
    }
    const matcher = await loadIgnoreMatcher(objects, ignoreFiles);

    const isObstacle = (path) => resultFiles.has(path)
        || resultDirectories.has(path)
        || listAncestors(path).some((ancestor) => resultFiles.has(ancestor));

    return untracked
        .filter((path) => !isObstacle(path) && !matcher.isIgnored(path, false))
        .sort(compareUtf8);
}

/**
 * Builds an ignore matcher from `.gitignore` blobs.
 * @param {import('../git/stores/store-types.js').ObjectStore} objects
 * @param {Map<string, string>} ignoreFiles - Directory path to blob oid
 * @returns {Promise<import('./ignore.js').IgnoreMatcher>}
 * @throws {GitError} `NotFound` when a blob is missing
 */
export async function loadIgnoreMatcher(objects, ignoreFiles) {
    const matcher = createIgnoreMatcher();

    for (const [ directory, oid ] of ignoreFiles) {
        const object = await objects.read(oid);
        if (object === null) {
            throw new GitError('NotFound', `Ignore file blob ${ oid } not found`, {
                data: { oid, path: directory === '/' ? `/${ IGNORE_FILE_NAME }` : `${ directory }/${ IGNORE_FILE_NAME }` },
            });
        }
        matcher.addIgnoreFile(directory, textDecoder.decode(object.data));
    }

    return matcher;
}

/**
 * Turns local changes into `writeTreeWithEdits` edits on `tree(S)`: the
 * deletes first, then writes that reference the VFS blobs by oid. A file
 * that replaces a directory also deletes the directory itself.
 * @param {LocalChange[]} changes
 * @returns {Array<Object>} Edits with git paths
 */
export function toTreeEdits(changes) {
    const deleted = changes.filter((change) => change.status === 'deleted');
    const written = changes.filter((change) => change.status !== 'deleted');

    const emptiedDirectories = new Set();
    for (const change of deleted) {
        listAncestors(change.path).forEach((ancestor) => emptiedDirectories.add(ancestor));
    }

    // writeTreeWithEdits refuses to write a file over a directory, even one
    // the deletes before it emptied; deleting the directory removes it.
    const replacedDirectories = written.filter((change) => emptiedDirectories.has(change.path));

    return [
        ...deleted.map((change) => ({ path: toGitPath(change.path), isDelete: true })),
        ...replacedDirectories.map((change) => ({ path: toGitPath(change.path), isDelete: true })),
        ...written.map((change) => ({ path: toGitPath(change.path), oid: change.newOid, mode: change.newMode })),
    ];
}

/**
 * Selects the changes at or below a VFS path.
 * @param {LocalChange[]} changes
 * @param {string} root - A canonical VFS path
 * @returns {LocalChange[]}
 */
export function selectChangesAt(changes, root) {
    return changes.filter((change) => isAtOrBelow(change.path, root));
}

/**
 * Converts a git tree change (from `diffTrees`) to VFS form.
 * @param {import('../git/object/tree-diff.js').TreeChange} change
 * @returns {LocalChange}
 */
export function fromTreeChange(change) {
    return { ...change, path: toVfsPath(change.path) };
}


function createChange(path, status, oldOid, newOid, oldMode, newMode) {
    return { path, status, oldOid, newOid, oldMode, newMode };
}

function readIgnoreFileOid(sql, directory) {
    const path = directory === '/' ? `/${ IGNORE_FILE_NAME }` : `${ directory }/${ IGNORE_FILE_NAME }`;

    // A directory named .gitignore lists the files below it; only a file at
    // exactly this path is an ignore file.
    const entry = listFilesAt(sql, path).find((candidate) => candidate.path === path);
    return entry === undefined ? null : entry.oid;
}
