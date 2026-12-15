/**
 * Typed object readers over an `ObjectStore`.
 * @module git/object/read
 */

import { GitError } from '../errors.js';
import { EMPTY_TREE_OID } from './object.js';
import { parseTree } from './tree.js';
import { parseCommit } from './commit.js';


/**
 * Reads an object and checks its type.
 * @param {import('../stores/store-types.js').ObjectStore} objects
 * @param {string} oid
 * @param {string} type - Expected type
 * @returns {Promise<Uint8Array>} The object content; must not be mutated
 * @throws {GitError} `NotFound` when the object is missing; `ParseError`
 *   (`reason: 'type-mismatch'`) when it has another type
 */
export async function readObjectOfType(objects, oid, type) {
    const object = await objects.read(oid);

    if (object === null) {
        throw new GitError('NotFound', `Object ${ oid } not found`, { data: { oid } });
    }
    if (object.type !== type) {
        throw new GitError('ParseError', `Object ${ oid } is a ${ object.type }, expected a ${ type }`, {
            data: { reason: 'type-mismatch', oid, expected: type, actual: object.type },
        });
    }

    return object.data;
}

/**
 * Reads and parses a tree. `null` and the empty tree oid yield `[]` without
 * a store read, because the empty tree is often absent from the store.
 * @param {import('../stores/store-types.js').ObjectStore} objects
 * @param {string|null} oid
 * @returns {Promise<import('./tree.js').TreeEntry[]>}
 * @throws {GitError} `NotFound`, `ParseError` (`type-mismatch` or
 *   `invalid-tree`), or `Unsupported` (`non-utf8-name`)
 */
export async function readTree(objects, oid) {
    if (oid === null || oid === EMPTY_TREE_OID) {
        return [];
    }

    return parseTree(await readObjectOfType(objects, oid, 'tree'));
}

/**
 * Reads and parses a commit.
 * @param {import('../stores/store-types.js').ObjectStore} objects
 * @param {string} oid
 * @returns {Promise<import('./commit.js').Commit>}
 * @throws {GitError} `NotFound`, or `ParseError` (`type-mismatch` or
 *   `invalid-commit`)
 */
export async function readCommit(objects, oid) {
    return parseCommit(await readObjectOfType(objects, oid, 'commit'));
}
