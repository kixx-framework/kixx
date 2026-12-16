/**
 * Checkpoints of a workspace's draft: commits stored only in this
 * workspace, never pushed and never named by a ref. A checkpoint's tree is
 * the draft's tree as the next sync would commit it (tree(V) in
 * `workspace/sync.js`), and its only parent is the last synced commit (S).
 * A sync that moves the synced commit deletes every checkpoint; prune keeps
 * each recorded checkpoint with its full tree.
 * @module workspace/checkpoint
 */

import { readCommit, writeCommit, writeTreeWithEdits } from '../git/index.js';
import { buildLocalChanges, takeSnapshot, toTreeEdits } from './local-changes.js';
import { recordCheckpoint } from './schema.js';
import { toSignature } from './sync.js';


const CHECKPOINT_MESSAGE = 'Checkpoint';


/**
 * Stores the draft as a checkpoint commit and records it. The commit's tree
 * holds the draft's tracked and unignored files at one VFS rev (writes after
 * it are left out), its parent is S, its author and committer are the
 * workspace identity, and its message is `Checkpoint`. A draft with no local
 * changes gets S's tree. Recording a commit already recorded moves it to the
 * newest position; the oldest beyond `maxCheckpoints` are deleted. Reads and
 * writes no ref. Run it under the workspace lock, once cloned.
 * @param {import('./sync.js').SyncContext} context
 * @returns {Promise<import('./schema.js').WorkspaceCheckpoint>}
 * @throws {GitError} `NotFound` when an object the draft or S needs is
 *   missing
 */
export async function createCheckpoint(context) {
    const { storage, repo, identity, now, maxCheckpoints } = context;
    const { objects } = repo;

    // The snapshot is one synchronous block, so the tree describes one rev.
    const snapshot = takeSnapshot(storage);
    const syncedCommit = snapshot.syncedCommit;
    const changes = await buildLocalChanges(objects, snapshot);
    const syncedTree = (await readCommit(objects, syncedCommit)).tree;

    // tree(V), built as syncWorkspace builds it. Its blobs are the VFS's,
    // already stored; the checkpoint's row keeps them through prune.
    const tree = changes.length === 0
        ? syncedTree
        : await writeTreeWithEdits(objects, syncedTree, toTreeEdits(changes));

    const createdAt = now();
    const commit = await writeCommit(objects, {
        tree,
        parents: [ syncedCommit ],
        author: toSignature(identity, createdAt),
        message: CHECKPOINT_MESSAGE,
    });

    storage.transactionSync(() => recordCheckpoint(storage.sql, commit, createdAt, maxCheckpoints));

    return { commit, createdAt };
}
