/**
 * Revert: write into a clean draft the changes that take a commit (C) back
 * to a base (B), so the next sync commits one linear commit that undoes C.
 * The reversal is checked path by path against the last synced commit (S);
 * any path that cannot be reversed cleanly stops the revert with every
 * conflict and changes nothing.
 * @module workspace/revert
 */

import { EMPTY_TREE_OID, GitError, diffTrees, fetchCommit, readCommit, writeTreeWithEdits } from '../git/index.js';
import { listFilesAt } from '../vfs/tree.js';
import { applyDraftChanges } from './apply.js';
import { buildLocalChanges, fromTreeChange, listTreeFilesAt, selectExposedUntracked, takeSnapshot, toTreeEdits } from './local-changes.js';
import { compareUtf8 } from './paths.js';
import { assertStorableChanges, findFirstBlob } from './sync.js';


/**
 * @typedef {Object} RevertConflict
 * @property {string} path - The VFS path
 * @property {string|null} commitOid - The blob at `path` in C; `null` when
 *   absent or a directory (as every pair below)
 * @property {string|null} commitMode
 * @property {string|null} baseOid - The blob at `path` in B
 * @property {string|null} baseMode
 * @property {string|null} currentOid - The blob at `path` in S
 * @property {string|null} currentMode
 */

/**
 * @typedef {Object} RevertPlan
 * @property {import('./local-changes.js').LocalChange[]} changes - The
 *   changes that reverse C, relative to S (`old` is C's version, `new` is
 *   B's), sorted by the UTF-8 bytes of the path
 * @property {RevertConflict[]} conflicts - Sorted by the UTF-8 bytes of the
 *   path
 */

/**
 * @typedef {Object} RevertResult
 * @property {string} commit - The reverted commit
 * @property {string|null} base - The base commit; `null` for the empty tree
 *   (a root commit reverted without a base)
 * @property {Array<{path: string, status: string}>} changes - The draft's
 *   files written or deleted, sorted by path; `[]` when every path was
 *   already at B's version
 * @property {string[]} replacedUntracked - Untracked VFS entries replaced
 *   because they blocked a file the reversal writes
 * @property {string[]} removedUntracked - Untracked files removed because
 *   the `.gitignore` files after the reversal no longer ignore them (OP15),
 *   sorted by the UTF-8 bytes of the path
 */


/**
 * Plans a reversal against the current tree. Per path of the reversal, by
 * oid and mode: when S's version equals C's, the path is reversed (B's
 * version written, or the file deleted when B has none); when it equals
 * B's, nothing is done; otherwise it conflicts. A version is the blob at
 * the path, or none when the path is absent or a directory. A path to be
 * written also conflicts where S has a directory holding a file the
 * reversal does not delete (reported at that path), or a file at an
 * ancestor the reversal does not delete (reported at the ancestor). Reads
 * trees only.
 * @param {import('../git/stores/store-types.js').ObjectStore} objects
 * @param {Object} options
 * @param {import('./local-changes.js').LocalChange[]} options.reversal - The
 *   VFS-form changes from C's tree to B's tree
 * @param {string} options.commitTree - C's tree
 * @param {string} options.baseTree - B's tree (`EMPTY_TREE_OID` for none)
 * @param {string} options.currentTree - S's tree
 * @param {Map<string, Array>} [options.treeCache] - Parsed trees by oid
 * @returns {Promise<RevertPlan>}
 * @throws {GitError} `NotFound` when a tree on a walk is missing
 */
export async function planRevert(objects, options) {
    const { reversal, commitTree, baseTree, currentTree } = options;
    const treeCache = options.treeCache ?? new Map();

    const reversed = [];
    const conflictPaths = new Set();
    const firstBlobs = new Map();

    for (const change of reversal) {
        const found = await findFirstBlob(objects, currentTree, change.path, treeCache);
        const current = found !== null && found.path === change.path ? found : null;
        firstBlobs.set(change.path, found);

        if (isSameVersion(current, change.oldOid, change.oldMode)) {
            reversed.push(change);
        } else if (!isSameVersion(current, change.newOid, change.newMode)) {
            conflictPaths.add(change.path);
        }
    }

    const deleted = new Set(reversed.filter((change) => change.newOid === null).map((change) => change.path));

    for (const change of reversed) {
        if (change.newOid === null) {
            continue;
        }

        const found = firstBlobs.get(change.path);
        if (found !== null && found.path !== change.path && !deleted.has(found.path)) {
            conflictPaths.add(found.path);
        }

        const below = await listTreeFilesAt(objects, currentTree, change.path, treeCache);
        for (const filePath of below.keys()) {
            if (filePath !== change.path && !deleted.has(filePath)) {
                conflictPaths.add(change.path);
                break;
            }
        }
    }

    const conflicts = [];
    for (const path of conflictPaths) {
        const inCommit = await readBlobAt(objects, commitTree, path, treeCache);
        const inBase = await readBlobAt(objects, baseTree, path, treeCache);
        const inCurrent = await readBlobAt(objects, currentTree, path, treeCache);

        conflicts.push({
            path,
            commitOid: inCommit?.oid ?? null,
            commitMode: inCommit?.mode ?? null,
            baseOid: inBase?.oid ?? null,
            baseMode: inBase?.mode ?? null,
            currentOid: inCurrent?.oid ?? null,
            currentMode: inCurrent?.mode ?? null,
        });
    }

    const changes = reversed.map(({ path, oldOid, newOid, oldMode, newMode }) => ({
        path,
        status: toStatus(oldOid, newOid),
        oldOid,
        newOid,
        oldMode,
        newMode,
    }));

    return {
        changes: changes.sort((a, b) => compareUtf8(a.path, b.path)),
        conflicts: conflicts.sort((a, b) => compareUtf8(a.path, b.path)),
    };
}

/**
 * Writes the reversal of C (against B) into a clean draft, in one
 * transaction. The snapshot (rev r1) comes first, so a write that lands
 * during a fetch rejects `'draft-changed'`. C and B are fetched by oid only
 * when they are not stored with their full trees. Untracked files that the
 * `.gitignore` files after the reversal no longer ignore are removed in the
 * same transaction (OP15). Commits nothing: the caller's next `sync()`
 * commits the reversal. Run it under the workspace lock, once cloned.
 * @param {import('./sync.js').SyncContext} context - With the per-call
 *   backoff `network`
 * @param {string} commitOid - C
 * @param {string} [baseOid] - B; defaults to C's only parent, or the empty
 *   tree for a root commit
 * @returns {Promise<RevertResult>}
 * @throws {GitError} `Conflict` (`'draft-not-clean'`, `data.changes`,
 *   `data.deferred`) before any request when the draft has a local change
 *   or a deferred path; `InvalidArgument` (`'base-required'`, `data.oid`,
 *   `data.parents`) for a merge commit without a base; `NotFound`
 *   (`'commit-unavailable'`) or `ParseError` (`'type-mismatch'`) for C or B;
 *   `Unsupported` (`'symlink'`, `'submodule'`, `'invalid-path'`) for content
 *   the VFS cannot hold, before conflicts; `Conflict` (`'revert-conflict'`,
 *   `data.commit`, `base`, `currentCommit`, `conflicts`, and `changes`, the
 *   clean reversals) when a path cannot be reversed cleanly; `Conflict` (`'draft-changed'`) when a write landed
 *   during the call; any fetch error. A rejection changes nothing.
 */
export async function revertCommit(context, commitOid, baseOid) {
    const { storage, repo, network, now } = context;
    const { objects } = repo;

    // The snapshot is one synchronous block; the apply checks against its rev.
    const snapshot = takeSnapshot(storage);
    const files = listFilesAt(storage.sql, '/');
    const localChanges = await buildLocalChanges(objects, snapshot);

    if (localChanges.length > 0 || snapshot.deferred.length > 0) {
        throw new GitError('Conflict', 'Revert needs a draft with no local changes and no deferred paths', {
            data: {
                reason: 'draft-not-clean',
                changes: localChanges.map(toPathStatus),
                deferred: snapshot.deferred,
            },
        });
    }

    await fetchCommit(repo, { ...network, oid: commitOid });
    const commit = await readCommit(objects, commitOid);

    let base = null;
    if (baseOid !== undefined) {
        base = baseOid;
    } else if (commit.parents.length === 1) {
        base = commit.parents[0];
    } else if (commit.parents.length > 1) {
        throw new GitError('InvalidArgument', `Commit ${ commitOid } has ${ commit.parents.length } parents; pass a base`, {
            data: { reason: 'base-required', oid: commitOid, parents: commit.parents },
        });
    }

    let baseTree = EMPTY_TREE_OID;
    if (base !== null) {
        await fetchCommit(repo, { ...network, oid: base });
        baseTree = (await readCommit(objects, base)).tree;
    }

    const reversal = (await diffTrees(objects, commit.tree, baseTree)).map(fromTreeChange);
    assertStorableChanges(reversal);

    const currentTree = (await readCommit(objects, snapshot.syncedCommit)).tree;
    const { changes, conflicts } = await planRevert(objects, {
        reversal,
        commitTree: commit.tree,
        baseTree,
        currentTree,
    });

    if (conflicts.length > 0) {
        throw new GitError('Conflict', `${ conflicts.length } paths cannot be reverted cleanly`, {
            data: {
                reason: 'revert-conflict',
                commit: commitOid,
                base,
                currentCommit: snapshot.syncedCommit,
                conflicts,
                changes,
            },
        });
    }

    // The draft is clean, so tree(V) is tree(S).
    const resultTree = changes.length === 0
        ? currentTree
        : await writeTreeWithEdits(objects, currentTree, toTreeEdits(changes));

    const removedUntracked = await selectExposedUntracked(objects, {
        files,
        draftTree: currentTree,
        resultTree,
    });

    const { replacedUntracked } = applyDraftChanges(storage, {
        changes: [ ...changes, ...removedUntracked.map((path) => ({ path, newOid: null })) ],
        rev: snapshot.rev,
        now: now(),
    });

    return {
        commit: commitOid,
        base,
        changes: changes.map(toPathStatus),
        replacedUntracked,
        removedUntracked,
    };
}


function isSameVersion(entry, oid, mode) {
    if (entry === null) {
        return oid === null;
    }
    return entry.oid === oid && entry.mode === mode;
}

function toStatus(oldOid, newOid) {
    if (oldOid === null) {
        return 'added';
    }
    return newOid === null ? 'deleted' : 'modified';
}

async function readBlobAt(objects, treeOid, path, treeCache) {
    const found = await findFirstBlob(objects, treeOid, path, treeCache);
    return found !== null && found.path === path ? found : null;
}

function toPathStatus(change) {
    return { path: change.path, status: change.status };
}
