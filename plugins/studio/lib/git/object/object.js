/**
 * Git object types, object wrapping, and object ids.
 * @module git/object/object
 */

import { GitError } from '../errors.js';
import { concatBytes, encodeUtf8, toHex } from '../bytes/bytes.js';
import { sha1 } from '../bytes/sha1.js';


/**
 * The object types the core stores. Tags are stored opaquely and never parsed.
 * @type {ReadonlyArray<string>}
 */
export const OBJECT_TYPES = Object.freeze([ 'blob', 'tree', 'commit', 'tag' ]);

/**
 * The oid of the tree with no entries.
 * @type {string}
 */
export const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';


/**
 * Builds the bytes git hashes for an object: `<type> <length>\0<data>`.
 * @param {string} type - One of {@link OBJECT_TYPES}
 * @param {Uint8Array} data - Object content; not mutated
 * @returns {Uint8Array} A new array
 * @throws {GitError} `InvalidArgument` for an unknown type
 */
export function wrapObject(type, data) {
    if (!OBJECT_TYPES.includes(type)) {
        throw new GitError('InvalidArgument', `Unknown object type: ${ type }`, { data: { type } });
    }

    return concatBytes([ encodeUtf8(`${ type } ${ data.length }\0`), data ]);
}

/**
 * Computes an object's id, as `git hash-object -t <type>` would.
 * @param {string} type - One of {@link OBJECT_TYPES}
 * @param {Uint8Array} data - Object content; not mutated
 * @returns {Promise<string>} 40-character lowercase hex oid
 * @throws {GitError} `InvalidArgument` for an unknown type
 */
export async function hashObject(type, data) {
    return toHex(await sha1(wrapObject(type, data)));
}
