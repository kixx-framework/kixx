/**
 * Streaming packfile (version 2) unpacker.
 * @module git/pack/pack-reader
 */

import { GitError } from '../errors.js';
import { concatBytes, equalBytes, readU32BE, toHex } from '../bytes/bytes.js';
import { createSha1 } from '../bytes/sha1.js';
import { inflate } from '../bytes/inflate.js';
import { applyDelta } from '../object/delta.js';


const PACK_MAGIC = new Uint8Array([ 0x50, 0x41, 0x43, 0x4b ]);
const PACK_HEADER_LENGTH = 12;
const TRAILER_LENGTH = 20;
const OID_LENGTH = 20;

const TYPE_NAMES = new Map([ [ 1, 'commit' ], [ 2, 'tree' ], [ 3, 'blob' ], [ 4, 'tag' ] ]);
const OFS_DELTA = 6;
const REF_DELTA = 7;


/**
 * Unpacks a version-2 packfile from a stream of chunks straight into an
 * object store, without buffering the whole pack. Every object (including
 * resolved deltas) is hashed and written in pack order; the pack's SHA-1
 * trailer is verified incrementally.
 *
 * Refs are never touched. Objects written before a failure are harmless
 * garbage; callers must update refs only after this resolves.
 * @param {import('../stores/store-types.js').ObjectStore} objects
 * @param {AsyncIterable<Uint8Array>} source - Pack bytes (side-band channel 1)
 * @returns {Promise<{ objectCount: number, checksum: string }>} The entry
 *   count and the hex pack trailer
 * @throws {GitError} `ParseError` with `data.reason`: `bad-pack-header`,
 *   `truncated`, `pack-checksum`, `trailing-data`, `size-mismatch`,
 *   `invalid-entry-type`, `missing-delta-base`, `bad-delta`, or an inflate
 *   reason
 */
export async function unpackPack(objects, source) {
    const input = createPackInput(source);

    if (!await input.ensure(PACK_HEADER_LENGTH)) {
        throw parseError('truncated', 'Pack ended before its header');
    }

    const header = input.peek(PACK_HEADER_LENGTH);
    const version = readU32BE(header, 4);
    if (!equalBytes(header.subarray(0, 4), PACK_MAGIC) || version !== 2) {
        throw parseError('bad-pack-header', 'Not a version 2 pack');
    }
    const objectCount = readU32BE(header, 8);
    input.consume(PACK_HEADER_LENGTH);

    // Pack offset to { oid, type } for OFS_DELTA bases; small, and freed
    // when the call returns.
    const entriesByOffset = new Map();

    for (let index = 0; index < objectCount; index += 1) {
        const entryOffset = input.offset;
        const { packType, size } = await readEntryHeader(input);

        let baseOid = null;
        if (packType === OFS_DELTA) {
            const distance = await readOffsetDistance(input);
            const base = entriesByOffset.get(entryOffset - distance);
            if (base === undefined) {
                throw parseError('missing-delta-base', `OFS_DELTA at ${ entryOffset } has no base entry`);
            }
            baseOid = base.oid;
        } else if (packType === REF_DELTA) {
            if (!await input.ensure(OID_LENGTH)) {
                throw truncatedError();
            }
            baseOid = toHex(input.peek(OID_LENGTH));
            input.consume(OID_LENGTH);
        } else if (!TYPE_NAMES.has(packType)) {
            throw parseError('invalid-entry-type', `Pack entry at ${ entryOffset } has type ${ packType }`);
        }

        const data = await inflateEntry(input);
        if (data.length !== size) {
            throw parseError('size-mismatch', `Pack entry at ${ entryOffset } inflated to ${ data.length } bytes, header says ${ size }`);
        }

        let type = TYPE_NAMES.get(packType);
        let content = data;
        if (baseOid !== null) {
            // Bases are always already in the store (written in pack order),
            // so delta chains resolve without recursion.
            const base = await objects.read(baseOid);
            if (base === null) {
                throw parseError('missing-delta-base', `Delta base ${ baseOid } not found`);
            }
            type = base.type;
            content = applyDelta(base.data, data);
        }

        const oid = await objects.write(type, content);
        entriesByOffset.set(entryOffset, { oid, type });
    }

    const expectedChecksum = input.digest();
    if (!await input.ensure(TRAILER_LENGTH)) {
        throw truncatedError();
    }
    const trailer = input.peek(TRAILER_LENGTH);
    if (!equalBytes(trailer, expectedChecksum)) {
        throw parseError('pack-checksum', 'Pack trailer does not match its contents');
    }
    const checksum = toHex(trailer);
    input.skip(TRAILER_LENGTH);

    if (await input.hasMore()) {
        throw parseError('trailing-data', 'Bytes follow the pack trailer');
    }

    return { objectCount, checksum };
}


// Holds only unconsumed bytes (from the current entry onward) and feeds every
// consumed byte to the pack hasher.
function createPackInput(source) {
    const iterator = source[Symbol.asyncIterator]();
    const hasher = createSha1();
    let window = new Uint8Array(0);
    let position = 0;
    let offset = 0;
    let isSourceDone = false;

    return {
        get offset() {
            return offset;
        },

        get available() {
            return window.length - position;
        },

        get isSourceDone() {
            return isSourceDone;
        },

        // Pulls chunks until at least `count` bytes are available, and
        // concatenates once so many small chunks are not copied repeatedly.
        async ensure(count) {
            let available = window.length - position;
            if (available >= count) {
                return true;
            }

            const parts = [ window.subarray(position) ];
            while (available < count && !isSourceDone) {
                const { done, value } = await iterator.next();
                if (done) {
                    isSourceDone = true;
                } else {
                    parts.push(value);
                    available += value.length;
                }
            }

            window = concatBytes(parts);
            position = 0;
            return available >= count;
        },

        peek(count) {
            return window.subarray(position, position + count);
        },

        rest() {
            return window.subarray(position);
        },

        consume(count) {
            hasher.update(window.subarray(position, position + count));
            position += count;
            offset += count;
        },

        // Advances past bytes that are not part of the hashed content (the
        // trailer).
        skip(count) {
            position += count;
            offset += count;
        },

        digest() {
            return hasher.digest();
        },

        async hasMore() {
            if (window.length - position > 0) {
                return true;
            }
            while (!isSourceDone) {
                const { done, value } = await iterator.next();
                if (done) {
                    isSourceDone = true;
                } else if (value.length > 0) {
                    return true;
                }
            }
            return false;
        },
    };
}

async function readByte(input) {
    if (!await input.ensure(1)) {
        throw truncatedError();
    }
    const byte = input.peek(1)[0];
    input.consume(1);
    return byte;
}

async function readEntryHeader(input) {
    let byte = await readByte(input);
    const packType = (byte >> 4) & 0x07;
    let size = byte & 0x0f;
    let multiplier = 16;

    // Multiplication instead of shifts: sizes can exceed 32 bits.
    while (byte & 0x80) {
        byte = await readByte(input);
        size += (byte & 0x7f) * multiplier;
        multiplier *= 128;
    }

    return { packType, size };
}

async function readOffsetDistance(input) {
    let byte = await readByte(input);
    let distance = byte & 0x7f;

    // git's offset encoding adds 1 per continuation byte so that every
    // distance has exactly one encoding.
    while (byte & 0x80) {
        byte = await readByte(input);
        distance = ((distance + 1) * 128) + (byte & 0x7f);
    }

    return distance;
}

async function inflateEntry(input) {
    for (;;) {
        const result = inflate(input.rest());
        if (result !== null) {
            input.consume(result.bytesRead);
            return result.data;
        }

        if (input.isSourceDone) {
            throw truncatedError();
        }

        // Retry only after the available bytes at least double, so a large
        // object arriving in small chunks costs about 2x its compressed size
        // in inflate work instead of quadratic.
        await input.ensure(Math.max(input.available * 2, input.available + 1));
    }
}

function truncatedError() {
    return parseError('truncated', 'Pack ended early');
}

function parseError(reason, message) {
    return new GitError('ParseError', message, { data: { reason } });
}
