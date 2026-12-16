/**
 * Prune of a workspace's git storage: applies the version retention rule,
 * keeps the objects of the synced commit, the local branch, the
 * remote-tracking branch and the recorded versions, plus every blob the VFS
 * references, and resets the shallow record to the kept history.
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
import { deleteVersion, dropExpiredVersions, readVersions, readWorkspaceMeta } from './schema.js';


/**
 * @typedef {Object} PruneResult
 * @property {number} objects - Objects deleted
 * @property {number} shallowAdded - Shallow boundaries added
 * @property {number} shallowRemoved - Shallow boundaries removed
 * @property {number} versionsDropped - Version rows deleted: outside the
 *   retention rule, or unreadable (commit missing, not a commit, or tree
 *   not fully stored)
 */


/**
 * Prunes a cloned workspace's object store, version rows and shallow
 * record. Run it under the workspace lock.
 *
 * First, in one transaction and before any object is read, it deletes the
 * versions outside the retention rule: a version is kept while it is among
 * the newest `maxVersions` and is the current version or was replaced no
 * more than `versionRetentionMs` ago.
 *
 * The roots are `synced_commit`, `refs/heads/<branch>` and
 * `refs/remotes/origin/<branch>`; each keeps its commit and full tree, not
 * its parents. Each remaining version stored with its full tree is kept the
 * same way; the row of any other is deleted. An object is deleted only when
 * it is not live, no VFS node references it (checked inside the delete
 * transaction, so a VFS write landing during the live-set walk is safe), and
 * it was last written more than `gcGraceMs` ago (which protects a blob
 * `writeFile` has stored but not yet referenced).
 * @param {import('./sync.js').SyncContext} context
 * @returns {Promise<PruneResult>}
 * @throws {GitError} `NotFound` when a root's commit, tree or blob is
 *   missing; `ParseError` or `Unsupported` for a malformed object on a
 *   walk; no object is deleted then
 */
export async function pruneWorkspace(context) {
    const { storage, repo, branch, now, gcGraceMs, versionRetentionMs, maxVersions } = context;
    const { sql } = storage;

    let versionsDropped = storage.transactionSync(() => dropExpiredVersions(sql, {
        cutoff: now() - versionRetentionMs,
        maxVersions,
    }));

    const roots = new Set([ readWorkspaceMeta(sql).syncedCommit ]);
    for (const name of [ `refs/heads/${ branch }`, `refs/remotes/origin/${ branch }` ]) {
        const oid = await repo.refs.read(name);
        if (oid !== null) {
            roots.add(oid);
        }
    }

    const live = await collectLiveObjects(repo.objects, roots);
    const candidates = readVersions(sql).map((version) => version.commit).filter((oid) => !roots.has(oid));
    const { kept, skipped, parents } = await extendLiveObjects(repo.objects, live, candidates);

    // An unreadable version is dropped, so listVersions() lists only
    // readable commits.
    if (skipped.length > 0) {
        storage.transactionSync(() => {
            for (const oid of skipped) {
                deleteVersion(sql, oid);
            }
        });
        versionsDropped += skipped.length;
    }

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
        versionsDropped,
    };
}
