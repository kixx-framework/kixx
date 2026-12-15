/**
 * Packfile (version 2) writer for push: whole objects, no deltas.
 * @module git/pack/pack-writer
 */

import { GitError } from '../errors.js';
import { concatBytes, encodeUtf8, writeU32BE } from '../bytes/bytes.js';
import { createSha1 } from '../bytes/sha1.js';
import { deflate } from '../bytes/deflate.js';


const TRAILER_LENGTH = 20;
const PACK_TYPES = new Map([ [ 'commit', 1 ], [ 'tree', 2 ], [ 'blob', 3 ], [ 'tag', 4 ] ]);


/**
 * Builds a version-2 pack holding the given objects as whole (undeltified)
 * entries in the given order, followed by the SHA-1 trailer.
 *
 * The whole pack is built in memory: its size is roughly the sum of the
 * compressed objects, and peak memory is about twice that (the compressed
 * entries plus the assembled pack).
 * @param {import('../stores/store-types.js').ObjectStore} objects
 * @param {string[]} oids - Objects to include; callers deduplicate
 * @returns {Promise<Uint8Array>} The complete pack
 * @throws {GitError} `NotFound` (`data.oid`) when an object is missing
 */
export async function writePack(objects, oids) {
    const header = new Uint8Array(12);
    header.set(encodeUtf8('PACK'), 0);
    writeU32BE(header, 4, 2);
    writeU32BE(header, 8, oids.length);

    const parts = [ header ];

    for (const oid of oids) {
        const object = await objects.read(oid);
        if (object === null) {
            throw new GitError('NotFound', `Object ${ oid } not found`, { data: { oid } });
        }

        parts.push(encodeEntryHeader(PACK_TYPES.get(object.type), object.data.length));
        parts.push(await deflate(object.data));
    }

    // Reserve the trailer up front so the pack is copied only once.
    parts.push(new Uint8Array(TRAILER_LENGTH));
    const pack = concatBytes(parts);
    const bodyLength = pack.length - TRAILER_LENGTH;

    const hasher = createSha1();
    hasher.update(pack.subarray(0, bodyLength));
    pack.set(hasher.digest(), bodyLength);

    return pack;
}


// Type in bits 4-6 of the first byte, size as a little-endian base-128
// varint: 4 bits in the first byte, then 7 per continuation byte.
function encodeEntryHeader(packType, size) {
    const bytes = [];
    let remaining = Math.floor(size / 16);
    let byte = (packType << 4) | (size & 0x0f);

    while (remaining > 0) {
        bytes.push(byte | 0x80);
        byte = remaining & 0x7f;
        remaining = Math.floor(remaining / 128);
    }
    bytes.push(byte);

    return new Uint8Array(bytes);
}
