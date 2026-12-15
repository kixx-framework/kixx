/**
 * Git pack delta application.
 * @module git/object/delta
 */

import { GitError } from '../errors.js';


/**
 * Applies a git delta to its base object.
 *
 * The delta starts with the base size and result size as little-endian
 * base-128 varints, followed by instructions: copy (high bit set; the low
 * seven bits select which offset and size bytes follow, and a size of 0
 * means 0x10000) or insert (1–127 literal bytes follow). Opcode 0 is
 * reserved.
 *
 * @param {Uint8Array} base - Base object content; not mutated
 * @param {Uint8Array} delta - Delta data; not mutated
 * @returns {Uint8Array} The result, in a new array
 * @throws {GitError} `ParseError` (`reason: 'bad-delta'`) when the base size
 *   differs, an instruction is truncated or out of range, opcode 0 appears, or
 *   the result size does not match
 */
export function applyDelta(base, delta) {
    const cursor = { position: 0 };

    const baseSize = readVarint(delta, cursor);
    if (baseSize !== base.length) {
        throw badDelta(`Delta base size ${ baseSize } does not match base length ${ base.length }`);
    }

    const resultSize = readVarint(delta, cursor);
    const result = new Uint8Array(resultSize);
    let outputLength = 0;

    while (cursor.position < delta.length) {
        const opcode = delta[cursor.position];
        cursor.position += 1;

        if (opcode & 0x80) {
            const offset = readCopyField(delta, cursor, opcode, 0, 4);
            const size = readCopyField(delta, cursor, opcode, 4, 3) || 0x10000;

            if (offset + size > base.length || outputLength + size > resultSize) {
                throw badDelta('Delta copy instruction is out of range');
            }

            result.set(base.subarray(offset, offset + size), outputLength);
            outputLength += size;
        } else if (opcode !== 0) {
            const end = cursor.position + opcode;
            if (end > delta.length || outputLength + opcode > resultSize) {
                throw badDelta('Delta insert instruction is out of range');
            }

            result.set(delta.subarray(cursor.position, end), outputLength);
            outputLength += opcode;
            cursor.position = end;
        } else {
            throw badDelta('Delta uses reserved opcode 0');
        }
    }

    if (outputLength !== resultSize) {
        throw badDelta(`Delta produced ${ outputLength } bytes, expected ${ resultSize }`);
    }

    return result;
}


function readVarint(bytes, cursor) {
    let value = 0;
    let multiplier = 1;

    for (;;) {
        if (cursor.position >= bytes.length) {
            throw badDelta('Delta header is truncated');
        }

        const byte = bytes[cursor.position];
        cursor.position += 1;

        // Multiplication, not shifts: sizes may exceed 32 bits.
        value += (byte & 0x7f) * multiplier;
        multiplier *= 128;

        if (!(byte & 0x80)) {
            return value;
        }
    }
}

// Reads the little-endian bytes selected by `opcode` bits
// [firstBit, firstBit + byteCount) into an unsigned integer.
function readCopyField(bytes, cursor, opcode, firstBit, byteCount) {
    let value = 0;

    for (let i = 0; i < byteCount; i += 1) {
        if (opcode & (1 << (firstBit + i))) {
            if (cursor.position >= bytes.length) {
                throw badDelta('Delta copy instruction is truncated');
            }
            value += bytes[cursor.position] * (2 ** (8 * i));
            cursor.position += 1;
        }
    }

    return value;
}

function badDelta(message) {
    return new GitError('ParseError', message, { data: { reason: 'bad-delta' } });
}
