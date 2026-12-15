/**
 * Recursive tree-to-tree diff and new-object selection.
 * @module git/object/tree-diff
 */

import { EMPTY_TREE_OID } from './object.js';
import { compareTreeEntries, isGitlinkMode, isTreeMode } from './tree.js';
import { readTree } from './read.js';


/**
 * @typedef {Object} TreeChange
 * @property {string} path - `/`-separated path from the root
 * @property {string} status - `'added' | 'modified' | 'deleted'`
 * @property {string|null} oldOid - `null` when added
 * @property {string|null} newOid - `null` when deleted
 * @property {string|null} oldMode - `null` when added
 * @property {string|null} newMode - `null` when deleted
 */

/**
 * Lists the leaf changes between two trees, like `git diff-tree -r`.
 *
 * Only subtrees whose oids differ are read, so unchanged subtrees cost
 * nothing. A path that changes between a blob and a tree is reported as a
 * deleted blob plus added entries under the directory (or the reverse). A
 * mode-only change is `modified`. Gitlinks are leaves and never read.
 * @param {import('../stores/store-types.js').ObjectStore} objects
 * @param {string|null} oldTreeOid - `null` or the empty tree oid for none
 * @param {string|null} newTreeOid - `null` or the empty tree oid for none
 * @returns {Promise<TreeChange[]>} Changes in git's diff-tree order
 * @throws {GitError} `NotFound` when a tree on a changed path is missing,
 *   or a parse error from {@link readTree}
 */
export async function diffTrees(objects, oldTreeOid, newTreeOid) {
    const changes = [];

    await walkTreeDiff(objects, oldTreeOid, newTreeOid, '', {
        onLeaf(change) {
            changes.push(change);
        },
        onNewTree() {},
    });

    return changes;
}

/**
 * Lists the objects `newTreeOid` introduces relative to `oldTreeOid`: every
 * tree on a changed path (including the new root, unless unchanged) and every
 * added or modified blob whose oid changed. Gitlinks are never included. This is the push
 * object selection for one commit.
 *
 * A blob that moved to a new path is included even though the old tree
 * already has it; the receiver deduplicates.
 * @param {import('../stores/store-types.js').ObjectStore} objects
 * @param {string|null} oldTreeOid - `null` or the empty tree oid for none
 * @param {string|null} newTreeOid - `null` or the empty tree oid for none
 * @returns {Promise<{ trees: string[], blobs: string[] }>} Deduplicated oids
 * @throws {GitError} As {@link diffTrees}
 */
export async function collectNewObjects(objects, oldTreeOid, newTreeOid) {
    const trees = new Set();
    const blobs = new Set();

    // walkTreeDiff only reports subtrees, so the root is handled here. An
    // empty new root is still an object the receiver needs.
    if (newTreeOid !== null && newTreeOid !== normalizeTreeOid(oldTreeOid)) {
        trees.add(newTreeOid);
    }

    await walkTreeDiff(objects, oldTreeOid, newTreeOid, '', {
        onLeaf(change) {
            // A mode-only change reuses a blob the old tree already has.
            if (change.newOid !== null && change.newOid !== change.oldOid && !isGitlinkMode(change.newMode)) {
                blobs.add(change.newOid);
            }
        },
        onNewTree(oid) {
            trees.add(oid);
        },
    });

    return { trees: Array.from(trees), blobs: Array.from(blobs) };
}


async function walkTreeDiff(objects, oldTreeOid, newTreeOid, prefix, visitor) {
    if (normalizeTreeOid(oldTreeOid) === normalizeTreeOid(newTreeOid)) {
        return;
    }

    const [ oldEntries, newEntries ] = await Promise.all([
        readSortedTree(objects, oldTreeOid),
        readSortedTree(objects, newTreeOid),
    ]);

    // Merge walk in git tree order. A blob and a tree with the same name
    // compare unequal (the tree sorts as `name/`), which yields git's
    // delete-plus-add reporting for type changes.
    let oldIndex = 0;
    let newIndex = 0;

    while (oldIndex < oldEntries.length || newIndex < newEntries.length) {
        const oldEntry = oldEntries[oldIndex] ?? null;
        const newEntry = newEntries[newIndex] ?? null;

        let order;
        if (oldEntry === null) {
            order = 1;
        } else if (newEntry === null) {
            order = -1;
        } else {
            order = compareTreeEntries(oldEntry, newEntry);
        }

        if (order < 0) {
            await visitEntryPair(objects, prefix, oldEntry, null, visitor);
            oldIndex += 1;
        } else if (order > 0) {
            await visitEntryPair(objects, prefix, null, newEntry, visitor);
            newIndex += 1;
        } else {
            await visitEntryPair(objects, prefix, oldEntry, newEntry, visitor);
            oldIndex += 1;
            newIndex += 1;
        }
    }
}

async function visitEntryPair(objects, prefix, oldEntry, newEntry, visitor) {
    const entry = newEntry ?? oldEntry;
    const path = prefix + entry.name;

    if (oldEntry !== null && newEntry !== null && oldEntry.oid === newEntry.oid && oldEntry.mode === newEntry.mode) {
        return;
    }

    // Both sides agree on tree-ness here (the merge walk guarantees it), so
    // checking the present entry is enough.
    if (isTreeMode(entry.mode)) {
        const newSubtreeOid = newEntry === null ? null : newEntry.oid;
        if (newSubtreeOid !== null) {
            visitor.onNewTree(newSubtreeOid);
        }
        await walkTreeDiff(objects, oldEntry === null ? null : oldEntry.oid, newSubtreeOid, `${ path }/`, visitor);
        return;
    }

    let status = 'modified';
    if (oldEntry === null) {
        status = 'added';
    } else if (newEntry === null) {
        status = 'deleted';
    }

    visitor.onLeaf({
        path,
        status,
        oldOid: oldEntry === null ? null : oldEntry.oid,
        newOid: newEntry === null ? null : newEntry.oid,
        oldMode: oldEntry === null ? null : oldEntry.mode,
        newMode: newEntry === null ? null : newEntry.mode,
    });
}

async function readSortedTree(objects, oid) {
    // Trees from real git are already sorted; sorting a copy guards the merge
    // walk against foreign trees that are not.
    return (await readTree(objects, oid)).slice().sort(compareTreeEntries);
}

function normalizeTreeOid(oid) {
    return oid ?? EMPTY_TREE_OID;
}
