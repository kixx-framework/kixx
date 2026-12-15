/**
 * In-memory `ObjectStore` and `RefStore` implementations backed by `Map`.
 * @module git/stores/memory-stores
 */

import { compareBytes, encodeUtf8 } from '../bytes/bytes.js';
import { hashObject } from '../object/object.js';


/**
 * Creates an empty in-memory object store. Bytes are stored and returned
 * without copying; see the immutability rule on {@link ObjectStore}.
 * @returns {import('./store-types.js').ObjectStore}
 */
export function createMemoryObjectStore() {
    const objects = new Map();

    return {
        async has(oid) {
            return objects.has(oid);
        },

        async read(oid) {
            return objects.get(oid) ?? null;
        },

        async write(type, data) {
            if (!(data instanceof Uint8Array)) {
                throw new TypeError('Object data must be a Uint8Array');
            }

            const oid = await hashObject(type, data);
            if (!objects.has(oid)) {
                objects.set(oid, { type, data });
            }
            return oid;
        },
    };
}

/**
 * Creates an empty in-memory ref store. Each compare-and-swap runs
 * synchronously within one turn, so interleaved async callers cannot both
 * win a race.
 * @returns {import('./store-types.js').RefStore}
 */
export function createMemoryRefStore() {
    const refs = new Map();

    return {
        async read(name) {
            return refs.get(name) ?? null;
        },

        async list(prefix) {
            const entries = [];
            for (const [ name, value ] of refs) {
                if (name.startsWith(prefix)) {
                    entries.push({ name, value });
                }
            }

            // Byte order, so a SQLite BINARY collation adapter sorts the same.
            return entries.sort((a, b) => compareBytes(encodeUtf8(a.name), encodeUtf8(b.name)));
        },

        async update(name, value, expected) {
            if (expected === undefined) {
                throw new TypeError('update() requires expected: null or the current value');
            }

            // WARNING: no await between the compare and the set; that is what
            // makes this a compare-and-swap.
            const current = refs.get(name) ?? null;
            if (current !== expected) {
                return false;
            }

            refs.set(name, value);
            return true;
        },

        async delete(name, expected) {
            if (!refs.has(name)) {
                return false;
            }
            if (expected !== undefined && refs.get(name) !== expected) {
                return false;
            }

            refs.delete(name);
            return true;
        },
    };
}
