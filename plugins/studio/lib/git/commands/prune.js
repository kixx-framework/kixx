/**
 * Store maintenance: the live object set of a set of commits (extended with
 * optional commits that are kept only when fully stored), and the shallow
 * record that matches the commits a caller keeps. Deleting objects is
 * store-specific (see `pruneSqliteObjects`).
 * @module git/commands/prune
 */

import { GitError, isGitError } from '../errors.js';
import { readCommit, readTree } from '../object/read.js';
import { isGitlinkMode, isTreeMode } from '../object/tree.js';
import { addShallowOid, readShallowOids, removeShallowOid } from '../refs.js';


/**
 * Collects each commit plus every tree and blob of its tree. Parents are not
 * followed, and gitlink targets are skipped (they live in other
 * repositories).
 * @param {import('../stores/store-types.js').ObjectStore} objects
 * @param {Iterable<string>} commitOids - The commits to keep
 * @returns {Promise<Set<string>>} The oids of every live object
 * @throws {GitError} `NotFound` (`data.oid`) when a commit, tree or blob on
 *   the walk is missing; `ParseError` for a malformed commit or tree
 */
export async function collectLiveObjects(objects, commitOids) {
    const live = new Set();

    for (const commitOid of commitOids) {
        if (live.has(commitOid)) {
            continue;
        }

        const commit = await readCommit(objects, commitOid);
        live.add(commitOid);

        await addTreeObjects(objects, commit.tree, live);
    }

    return live;
}

/**
 * Adds optional commits to a live set: each commit that is stored with its
 * whole tree joins `live` with every tree and blob of that tree (parents are
 * not followed, gitlinks are skipped). A commit that is missing, is not a
 * commit, or whose tree is not fully stored is skipped and adds nothing.
 * Each distinct tree is read at most once across the call, including the
 * subtrees that commits sharing a partially stored tree have in common.
 * @param {import('../stores/store-types.js').ObjectStore} objects
 * @param {Set<string>} live - A live set from `collectLiveObjects` (or an
 *   earlier call), in which every tree was walked completely. Mutated: the
 *   objects of kept commits are added
 * @param {Iterable<string>} commitOids - The optional commits; duplicates are
 *   ignored
 * @returns {Promise<{ kept: string[], skipped: string[], parents: Map<string, string[]> }>}
 *   Each distinct oid in exactly one of `kept` and `skipped`, both in
 *   first-seen order; `parents` maps each kept commit to its parent oids,
 *   for `pruneShallowRecord`
 * @throws {GitError} `ParseError` for a malformed commit or tree (other than
 *   an oid that is not a commit), or `Unsupported` for a tree entry name that
 *   is not UTF-8; `live` may then hold the commits kept before the error
 */
export async function extendLiveObjects(objects, live, commitOids) {
    const kept = [];
    const skipped = [];
    const parents = new Map();
    const seen = new Set();

    // complete: tree oid -> child oids, for fully stored trees not yet live.
    // incomplete: trees with a missing object below them.
    const walk = { objects, live, complete: new Map(), incomplete: new Set(), blobs: new Set() };

    for (const commitOid of commitOids) {
        if (seen.has(commitOid)) {
            continue;
        }
        seen.add(commitOid);

        let commit;
        try {
            commit = await readCommit(objects, commitOid);
        } catch (error) {
            if (isGitError(error, 'NotFound') || isTypeMismatchError(error)) {
                skipped.push(commitOid);
                continue;
            }
            throw error;
        }

        // A partially stored tree adds nothing to live; its complete subtrees
        // stay cached for later commits that share them.
        if (!await isTreeComplete(walk, commit.tree)) {
            skipped.push(commitOid);
            continue;
        }

        live.add(commitOid);
        addCompleteTree(walk, commit.tree);
        kept.push(commitOid);
        parents.set(commitOid, commit.parents);
    }

    return { kept, skipped, parents };
}

/**
 * Sets the shallow record to exactly the kept commits whose parents are not
 * all kept: the boundaries of the history that remains after a prune. New
 * boundaries are added before old ones are removed, so an interrupted call
 * leaves a superset, which is still a valid shallow record.
 * @param {import('../stores/store-types.js').Repo} repo
 * @param {Iterable<string>} keptCommits - Commit oids the caller keeps
 * @param {Object} [options]
 * @param {Map<string, string[]>} [options.parents] - Parent oids of kept
 *   commits the caller already read (such as `extendLiveObjects`' `parents`);
 *   those commits are not read again
 * @returns {Promise<{ added: string[], removed: string[] }>} The boundary oids
 *   added and removed, sorted
 * @throws {TypeError} When `options.parents` is not a `Map`
 * @throws {GitError} `NotFound` when a kept commit is missing
 */
export async function pruneShallowRecord(repo, keptCommits, options) {
    const { objects, refs } = repo;
    const { parents: knownParents } = options ?? {};

    if (knownParents !== undefined && !(knownParents instanceof Map)) {
        throw new TypeError('options.parents must be a Map');
    }

    const kept = new Set(keptCommits);
    const boundaries = new Set();

    for (const oid of kept) {
        const parents = knownParents?.get(oid) ?? (await readCommit(objects, oid)).parents;
        if (!parents.every((parent) => kept.has(parent))) {
            boundaries.add(oid);
        }
    }

    const current = new Set(await readShallowOids(refs));
    const added = [ ...boundaries ].filter((oid) => !current.has(oid)).sort();
    const removed = [ ...current ].filter((oid) => !boundaries.has(oid)).sort();

    for (const oid of added) {
        await addShallowOid(refs, oid);
    }
    for (const oid of removed) {
        await removeShallowOid(refs, oid);
    }

    return { added, removed };
}

// Adds every tree and blob below treeOid to live, skipping objects already
// there. A tree in live was walked completely, because a missing object
// anywhere below it throws `NotFound` before the walk ends.
async function addTreeObjects(objects, treeOid, live) {
    const pendingTrees = [ treeOid ];

    while (pendingTrees.length > 0) {
        const oid = pendingTrees.pop();

        if (live.has(oid)) {
            continue;
        }

        const entries = await readTree(objects, oid);
        live.add(oid);

        for (const entry of entries) {
            if (isTreeMode(entry.mode)) {
                pendingTrees.push(entry.oid);
            } else if (!isGitlinkMode(entry.mode) && !live.has(entry.oid)) {
                if (!await objects.has(entry.oid)) {
                    throw new GitError('NotFound', `Object ${ entry.oid } not found`, { data: { oid: entry.oid } });
                }
                live.add(entry.oid);
            }
        }
    }
}

// Whether every tree and blob below treeOid is stored (gitlinks aside). Reads
// each tree at most once per walk: a complete tree is cached with its child
// oids, an incomplete one is remembered, and either answer is reused.
async function isTreeComplete(walk, treeOid) {
    const { objects, live, complete, incomplete, blobs } = walk;

    if (live.has(treeOid) || complete.has(treeOid)) {
        return true;
    }
    if (incomplete.has(treeOid)) {
        return false;
    }

    let entries;
    try {
        entries = await readTree(objects, treeOid);
    } catch (error) {
        if (isGitError(error, 'NotFound')) {
            incomplete.add(treeOid);
            return false;
        }
        throw error;
    }

    const children = [];
    for (const entry of entries) {
        if (isGitlinkMode(entry.mode)) {
            continue;
        }

        let isStored;
        if (isTreeMode(entry.mode)) {
            isStored = await isTreeComplete(walk, entry.oid);
        } else {
            isStored = live.has(entry.oid) || blobs.has(entry.oid) || await objects.has(entry.oid);
            if (isStored) {
                blobs.add(entry.oid);
            }
        }

        if (!isStored) {
            incomplete.add(treeOid);
            return false;
        }
        children.push(entry.oid);
    }

    complete.set(treeOid, children);
    return true;
}

// Moves a tree that isTreeComplete accepted, and everything below it, into
// live. Every child tree is already live or cached as complete.
function addCompleteTree(walk, treeOid) {
    const { live, complete } = walk;
    const pending = [ treeOid ];

    while (pending.length > 0) {
        const oid = pending.pop();
        if (live.has(oid)) {
            continue;
        }
        live.add(oid);

        const children = complete.get(oid);
        if (children) {
            complete.delete(oid);
            pending.push(...children);
        }
    }
}

function isTypeMismatchError(error) {
    return isGitError(error, 'ParseError') && error.data?.reason === 'type-mismatch';
}
