/**
 * Prune of a workspace's git storage: keeps the objects of the synced
 * commit, the local branch, the remote-tracking branch and any commits the
 * caller retains, plus every blob the VFS references, and resets the shallow
 * record to the kept history.
 * @module workspace/prune
 */

import {
    collectLiveObjects,
    pruneShallowRecord,
    pruneSqliteObjects,
} from '../git/index.js';
// Internal to git/ (not in git/index.js): the workspace is its only caller.
import { extendLiveObjects } from '../git/commands/prune.js';
import { isOidReferenced } from '../vfs/tree.js';
import { readWorkspaceMeta } from './schema.js';


/**
 * @typedef {Object} PruneResult
 * @property {number} objects - Objects deleted
 * @property {number} shallowAdded - Shallow boundaries added
 * @property {number} shallowRemoved - Shallow boundaries removed
 * @property {string[]} retainSkipped - Retained oids that were not kept
 *   because they are missing, not commits, or their tree is not fully
 *   stored; deduplicated, in the order `retainCommits` returned them
 */

const HEX_OID_PATTERN = /^[0-9a-f]{40}$/;


/**
 * Prunes a cloned workspace's object store and shallow record. Run it under
 * the workspace lock.
 *
 * The roots are `synced_commit`, `refs/heads/<branch>` and
 * `refs/remotes/origin/<branch>`; each keeps its commit and full tree, not
 * its parents. When `context.retainCommits` is set it is called once, first,
 * and each returned commit that is stored with its full tree is kept the
 * same way; the others are reported in `retainSkipped`, and duplicates and
 * roots are ignored. An object is deleted only when it is not live, no VFS
 * node references it (checked inside the delete transaction, so a VFS write
 * landing during the live-set walk is safe), and it was last written more
 * than `gcGraceMs` ago (which protects a blob `writeFile` has stored but not
 * yet referenced).
 * @param {import('./sync.js').SyncContext} context
 * @returns {Promise<PruneResult>}
 * @throws {TypeError} When `retainCommits` returns anything but an array of
 *   40-hex lowercase oids; nothing is read or deleted then
 * @throws {*} The error `retainCommits` throws, unchanged; nothing is read
 *   or deleted then
 * @throws {GitError} `NotFound` when a root's commit, tree or blob is
 *   missing; `ParseError` or `Unsupported` for a malformed object on a
 *   walk; nothing is deleted then
 */
export async function pruneWorkspace(context) {
    const { storage, repo, branch, now, gcGraceMs, retainCommits } = context;
    const { sql } = storage;

    // Called and checked before any read, so a throwing callback or a bad
    // list never deletes anything.
    const retained = retainCommits ? readRetainedOids(retainCommits) : [];

    const roots = new Set([ readWorkspaceMeta(sql).syncedCommit ]);
    for (const name of [ `refs/heads/${ branch }`, `refs/remotes/origin/${ branch }` ]) {
        const oid = await repo.refs.read(name);
        if (oid !== null) {
            roots.add(oid);
        }
    }

    const live = await collectLiveObjects(repo.objects, roots);
    const candidates = retained.filter((oid) => !roots.has(oid));
    const { kept, skipped, parents } = await extendLiveObjects(repo.objects, live, candidates);

    // The shallow record moves before any commit is deleted, so a later
    // fetch never claims history the store no longer has. Skipped commits
    // are left out: their history is not stored.
    const shallow = await pruneShallowRecord(repo, [ ...roots, ...kept ], { parents });

    const { deletedObjects } = await pruneSqliteObjects(storage, {
        isLive: (oid) => live.has(oid) || isOidReferenced(sql, oid),
        olderThan: now() - gcGraceMs,
    });

    return {
        objects: deletedObjects,
        shallowAdded: shallow.added.length,
        shallowRemoved: shallow.removed.length,
        retainSkipped: skipped,
    };
}


function readRetainedOids(retainCommits) {
    const value = retainCommits();

    // Copied first so holes in a sparse array fail the check as undefined,
    // and the caller's array is never kept or mutated.
    const oids = Array.isArray(value) ? [ ...value ] : null;
    if (oids === null || !oids.every((oid) => typeof oid === 'string' && HEX_OID_PATTERN.test(oid))) {
        throw new TypeError('options.retainCommits must return an array of 40-hex lowercase commit oids');
    }

    return oids;
}
