/**
 * Restore and discard: set the draft (the VFS's tracked and unignored files)
 * to the tree of a stored commit, all or nothing. The synced commit, refs,
 * versions and checkpoints never change, so the next sync commits the
 * difference between the synced commit (S) and the restored tree as one
 * linear commit.
 * @module workspace/restore
 */

import { diffTrees, fetchCommit, readCommit, writeTreeWithEdits } from '../git/index.js';
import { applyDraftChanges, emptyDraft } from './apply.js';
import { listFilesAt } from '../vfs/tree.js';
import { buildLocalChanges, fromTreeChange, selectExposedUntracked, takeSnapshot, toTreeEdits } from './local-changes.js';
import { compareUtf8 } from './paths.js';
import { assertStorableChanges } from './sync.js';


/**
 * @typedef {Object} RestoreResult
 * @property {string|null} commit - The commit the draft now equals; `null`
 *   after a discard on a never-synced workspace
 * @property {Array<{path: string, status: string}>} changes - The draft's
 *   files that changed, sorted by the UTF-8 bytes of the path; `status` is
 *   `'added' | 'modified' | 'deleted'`
 * @property {string[]} replacedUntracked - Untracked VFS entries replaced
 *   because they blocked a file of the target
 * @property {string[]} removedUntracked - Untracked files removed because
 *   the target's `.gitignore` files no longer ignore them (OP15), sorted by
 *   the UTF-8 bytes of the path
 */


/**
 * Sets the draft to a commit's tree. The snapshot (rev r1) comes first, so
 * a write that lands during the fetch or the diff rejects `'draft-changed'`
 * instead of being overwritten. The commit is fetched by oid only when it is
 * not stored with its full tree, so a checkpoint, a recorded version or S
 * needs no request. Untracked files the target still ignores stay unless
 * they block a target file; those it no longer ignores are removed in the
 * same transaction (OP15). Run it under the workspace lock, once cloned.
 * @param {import('./sync.js').SyncContext} context - With the per-call
 *   backoff `network`
 * @param {string} commitOid
 * @param {Object} [options]
 * @param {boolean} [options.clearDeferred=false] - Also empties
 *   `ws_deferred`; discard sets it
 * @returns {Promise<RestoreResult>}
 * @throws {GitError} `NotFound` (`'commit-unavailable'`) for a commit the
 *   remote will not serve; `ParseError` (`'type-mismatch'`) for an object of
 *   another type; `Unsupported` (`'symlink'`, `'submodule'`,
 *   `'invalid-path'`) for content the VFS cannot hold; `Conflict`
 *   (`'draft-changed'`) when a write landed during the call; any fetch error
 */
export async function restoreDraft(context, commitOid, options) {
    const { storage, repo, network, now } = context;
    const { objects } = repo;
    const clearDeferred = options?.clearDeferred ?? false;

    // The snapshot is one synchronous block; the apply checks against its rev.
    const snapshot = takeSnapshot(storage);
    const files = listFilesAt(storage.sql, '/');

    await fetchCommit(repo, { ...network, oid: commitOid });

    const localChanges = await buildLocalChanges(objects, snapshot);
    const syncedTree = (await readCommit(objects, snapshot.syncedCommit)).tree;
    const targetTree = (await readCommit(objects, commitOid)).tree;

    // tree(V), built as syncWorkspace builds it.
    const vfsTree = localChanges.length === 0
        ? syncedTree
        : await writeTreeWithEdits(objects, syncedTree, toTreeEdits(localChanges));

    const changes = (await diffTrees(objects, vfsTree, targetTree))
        .map(fromTreeChange)
        .sort((a, b) => compareUtf8(a.path, b.path));

    assertStorableChanges(changes);

    const removedUntracked = await selectExposedUntracked(objects, {
        files,
        draftTree: vfsTree,
        resultTree: targetTree,
    });

    const { replacedUntracked } = applyDraftChanges(storage, {
        changes: [ ...changes, ...removedUntracked.map((path) => ({ path, newOid: null })) ],
        rev: snapshot.rev,
        now: now(),
        clearDeferred,
    });

    return {
        commit: commitOid,
        changes: changes.map(({ path, status }) => ({ path, status })),
        replacedUntracked,
        removedUntracked,
    };
}

/**
 * Empties the VFS of a never-synced workspace: every entry of the root,
 * ignored files and empty directories included, so the next sync clones.
 * @param {import('./sync.js').SyncContext} context
 * @returns {RestoreResult} `commit` `null`; every removed file as
 *   `'deleted'`
 */
export function discardUnsyncedDraft(context) {
    const { storage, now } = context;
    const removed = emptyDraft(storage, now());

    return {
        commit: null,
        changes: removed.map((path) => ({ path, status: 'deleted' })),
        replacedUntracked: [],
        removedUntracked: [],
    };
}
