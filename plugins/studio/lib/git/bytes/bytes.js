/**
 * Byte helpers over `Uint8Array`. These replace the Node byte-buffer helpers
 * the git core needs, using Web APIs only.
 * @module git/bytes/bytes
 */

import { GitError } from '../errors.js';


const HEX_DIGITS = '0123456789abcdef';

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8');
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });


/**
 * Concatenates byte arrays into one new array.
 * @param {Uint8Array[]} arrays - Arrays to join, in order
 * @returns {Uint8Array} A new array; never aliases an input
 */
export function concatBytes(arrays) {
    let length = 0;
    for (const array of arrays) {
        length += array.length;
    }

    const result = new Uint8Array(length);
    let offset = 0;
    for (const array of arrays) {
        result.set(array, offset);
        offset += array.length;
    }

    return result;
}

/**
 * Encodes bytes as lowercase hexadecimal.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function toHex(bytes) {
    let hex = '';
    for (const byte of bytes) {
        hex += HEX_DIGITS[byte >> 4] + HEX_DIGITS[byte & 0x0f];
    }
    return hex;
}

/**
 * Decodes a hexadecimal string (either case) to bytes.
 * @param {string} hex
 * @returns {Uint8Array}
 * @throws {GitError} `ParseError` (`reason: 'invalid-hex'`) on odd length or a non-hex character
 */
export function fromHex(hex) {
    if (hex.length % 2 !== 0) {
        throw new GitError('ParseError', 'Hex string has odd length', {
            data: { reason: 'invalid-hex' },
        });
    }

    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i += 1) {
        const high = hexValue(hex.charCodeAt(i * 2));
        const low = hexValue(hex.charCodeAt((i * 2) + 1));

        if (high < 0 || low < 0) {
            throw new GitError('ParseError', 'Hex string contains a non-hex character', {
                data: { reason: 'invalid-hex' },
            });
        }

        bytes[i] = (high << 4) | low;
    }

    return bytes;
}

/**
 * Encodes a string as UTF-8.
 * @param {string} string
 * @returns {Uint8Array}
 */
export function encodeUtf8(string) {
    return UTF8_ENCODER.encode(string);
}

/**
 * Decodes UTF-8 bytes to a string.
 * @param {Uint8Array} bytes
 * @param {Object} [options]
 * @param {boolean} [options.isFatal=false] - Throw on invalid UTF-8 instead of substituting U+FFFD
 * @returns {string}
 * @throws {TypeError} When `isFatal` is true and the bytes are not valid UTF-8
 */
export function decodeUtf8(bytes, options) {
    const { isFatal = false } = options ?? {};
    return (isFatal ? UTF8_FATAL_DECODER : UTF8_DECODER).decode(bytes);
}

/**
 * Reads an unsigned 32-bit big-endian integer.
 * @param {Uint8Array} bytes - May be a subarray; its `byteOffset` is honored
 * @param {number} offset - Index relative to `bytes`
 * @returns {number}
 * @throws {RangeError} When fewer than 4 bytes remain at `offset`
 */
export function readU32BE(bytes, offset) {
    return toDataView(bytes).getUint32(offset, false);
}

/**
 * Writes an unsigned 32-bit big-endian integer in place.
 * @param {Uint8Array} bytes - Mutated; may be a subarray
 * @param {number} offset - Index relative to `bytes`
 * @param {number} value - Integer in the range 0 to 2^32 - 1
 * @returns {void}
 * @throws {RangeError} When fewer than 4 bytes remain at `offset`
 */
export function writeU32BE(bytes, offset, value) {
    toDataView(bytes).setUint32(offset, value, false);
}

/**
 * Finds the first index of a byte value.
 * @param {Uint8Array} bytes
 * @param {number} byte - Value 0–255
 * @param {number} [fromIndex=0]
 * @returns {number} The index, or -1 when absent
 */
export function indexOfByte(bytes, byte, fromIndex) {
    return bytes.indexOf(byte, fromIndex ?? 0);
}

/**
 * Tests two byte arrays for identical length and content.
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean}
 */
export function equalBytes(a, b) {
    if (a.length !== b.length) {
        return false;
    }

    for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) {
            return false;
        }
    }

    return true;
}

/**
 * Compares byte arrays lexicographically as unsigned bytes. A proper prefix
 * sorts before the longer array.
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {number} Negative, zero, or positive, like `Array.prototype.sort` expects
 */
export function compareBytes(a, b) {
    const length = Math.min(a.length, b.length);

    for (let i = 0; i < length; i += 1) {
        if (a[i] !== b[i]) {
            return a[i] - b[i];
        }
    }

    return a.length - b.length;
}


function hexValue(charCode) {
    // 0-9
    if (charCode >= 48 && charCode <= 57) {
        return charCode - 48;
    }
    // a-f
    if (charCode >= 97 && charCode <= 102) {
        return charCode - 87;
    }
    // A-F
    if (charCode >= 65 && charCode <= 70) {
        return charCode - 55;
    }
    return -1;
}

function toDataView(bytes) {
    // A subarray shares its parent's buffer, so the view must start at the
    // subarray's byteOffset or reads land on the wrong bytes.
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
