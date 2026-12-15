/**
 * A synchronous zlib (RFC 1950) / DEFLATE (RFC 1951) decoder that reports
 * exactly how many input bytes one stream occupies. Pack entries are
 * concatenated zlib streams with no length prefix, so the pack reader needs
 * that count to find the next entry; native decompression APIs do not
 * expose it.
 *
 * The decoder follows Mark Adler's puff.c: canonical Huffman codes held as
 * count/symbol tables and decoded one bit at a time. It is small and maps
 * directly onto the RFC.
 * @module git/bytes/inflate
 */

import { GitError } from '../errors.js';


const MAX_BITS = 15;
const MAX_LENGTH_CODES = 286;
const MAX_DISTANCE_CODES = 30;
const FIXED_LENGTH_CODES = 288;
const FIXED_DISTANCE_CODES = 32;

const ADLER_MODULUS = 65521;
// Largest n such that 255n(n+1)/2 + (n+1)(BASE-1) fits in 32 bits, so the
// adler32 sums can skip the modulus for that many bytes.
const ADLER_CHUNK_SIZE = 5552;

const INITIAL_OUTPUT_SIZE = 1024;

// Length symbols 257..285: base lengths and extra bits (RFC 1951 3.2.5).
const LENGTH_BASE = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
    35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
    3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];

// Distance symbols 0..29: base distances and extra bits.
const DISTANCE_BASE = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
    257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
    8193, 12289, 16385, 24577,
];
const DISTANCE_EXTRA = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
    7, 7, 8, 8, 9, 9, 10, 10, 11, 11,
    12, 12, 13, 13,
];

// Order in which code-length code lengths are transmitted.
const CODE_LENGTH_ORDER = [ 16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15 ];

const FIXED_LENGTH_CODE = buildFixedLengthCode();
const FIXED_DISTANCE_CODE = buildFixedDistanceCode();


// Thrown internally when the input ends mid-stream; caught in inflate() and
// turned into a null result, so it never escapes this module.
class TruncatedInputError extends Error {
    constructor() {
        super('zlib stream is truncated');
        this.name = 'TruncatedInputError';
    }
}


/**
 * Decodes one zlib stream from the start of `input`.
 *
 * Bytes after the stream's adler32 trailer are ignored and excluded from
 * `bytesRead`; in a pack they belong to the next entry.
 *
 * @param {Uint8Array} input - Bytes beginning at a zlib header. Not mutated.
 * @returns {{ data: Uint8Array, bytesRead: number }|null} The decoded bytes
 *   (a new array that does not alias `input`) and the stream's length
 *   including the 2-byte header and 4-byte adler32; or `null` when `input`
 *   ends before the stream is complete, so the caller can retry with more
 *   bytes.
 * @throws {GitError} `ParseError` for a corrupt stream, with `data.reason` one
 *   of `bad-header`, `preset-dictionary`, `invalid-block-type`,
 *   `stored-length-mismatch`, `invalid-code-lengths`, `invalid-symbol`,
 *   `distance-too-far` or `adler32-mismatch`
 */
export function inflate(input) {
    try {
        return inflateStream(input);
    } catch (error) {
        if (error instanceof TruncatedInputError) {
            return null;
        }
        throw error;
    }
}


function inflateStream(input) {
    if (input.length < 2) {
        throw new TruncatedInputError();
    }

    readZlibHeader(input[0], input[1]);

    const state = {
        input,
        position: 2,
        bitBuffer: 0,
        bitCount: 0,
        output: new Uint8Array(INITIAL_OUTPUT_SIZE),
        outputLength: 0,
    };

    let isFinalBlock = false;
    while (!isFinalBlock) {
        isFinalBlock = readBits(state, 1) === 1;
        const blockType = readBits(state, 2);

        if (blockType === 0) {
            inflateStoredBlock(state);
        } else if (blockType === 1) {
            inflateCodes(state, FIXED_LENGTH_CODE, FIXED_DISTANCE_CODE);
        } else if (blockType === 2) {
            const { lengthCode, distanceCode } = readDynamicCodes(state);
            inflateCodes(state, lengthCode, distanceCode);
        } else {
            throw parseError('invalid-block-type', 'Invalid DEFLATE block type 3');
        }
    }

    // Any bits left in the buffer are padding in the final partial byte, and
    // `position` already points past that byte, so the trailer starts there.
    const trailerStart = state.position;
    if (trailerStart + 4 > input.length) {
        throw new TruncatedInputError();
    }

    // Copy so a stored object does not pin a larger, reused output buffer.
    const data = state.output.slice(0, state.outputLength);

    const expected = ((input[trailerStart] << 24) | (input[trailerStart + 1] << 16) |
        (input[trailerStart + 2] << 8) | input[trailerStart + 3]) >>> 0;

    if (computeAdler32(data) !== expected) {
        throw parseError('adler32-mismatch', 'zlib adler32 checksum mismatch');
    }

    return { data, bytesRead: trailerStart + 4 };
}

function readZlibHeader(cmf, flg) {
    const compressionMethod = cmf & 0x0f;
    const compressionInfo = cmf >> 4;

    if (compressionMethod !== 8 || compressionInfo > 7 || ((cmf << 8) | flg) % 31 !== 0) {
        throw parseError('bad-header', 'Invalid zlib header');
    }
    if (flg & 0x20) {
        throw parseError('preset-dictionary', 'zlib preset dictionaries are not supported');
    }
}

function readBits(state, count) {
    let { bitBuffer, bitCount } = state;

    while (bitCount < count) {
        if (state.position >= state.input.length) {
            throw new TruncatedInputError();
        }
        bitBuffer |= state.input[state.position] << bitCount;
        state.position += 1;
        bitCount += 8;
    }

    state.bitBuffer = bitBuffer >>> count;
    state.bitCount = bitCount - count;

    return bitBuffer & ((1 << count) - 1);
}

function inflateStoredBlock(state) {
    // Stored blocks start on a byte boundary; the leftover bits are padding.
    state.bitBuffer = 0;
    state.bitCount = 0;

    const { input } = state;
    const start = state.position;

    if (start + 4 > input.length) {
        throw new TruncatedInputError();
    }

    const length = input[start] | (input[start + 1] << 8);
    const lengthComplement = input[start + 2] | (input[start + 3] << 8);

    if (length !== (~lengthComplement & 0xffff)) {
        throw parseError('stored-length-mismatch', 'Stored block LEN and NLEN disagree');
    }

    const dataStart = start + 4;
    if (dataStart + length > input.length) {
        throw new TruncatedInputError();
    }

    ensureOutputCapacity(state, length);
    state.output.set(input.subarray(dataStart, dataStart + length), state.outputLength);
    state.outputLength += length;
    state.position = dataStart + length;
}

function inflateCodes(state, lengthCode, distanceCode) {
    for (;;) {
        const symbol = decodeSymbol(state, lengthCode);

        if (symbol < 256) {
            ensureOutputCapacity(state, 1);
            state.output[state.outputLength] = symbol;
            state.outputLength += 1;
        } else if (symbol === 256) {
            return;
        } else {
            const lengthIndex = symbol - 257;
            // Fixed Huffman codes define symbols 286 and 287, but they never
            // occur in valid data.
            if (lengthIndex >= LENGTH_BASE.length) {
                throw parseError('invalid-symbol', `Invalid DEFLATE length symbol ${ symbol }`);
            }
            const length = LENGTH_BASE[lengthIndex] + readBits(state, LENGTH_EXTRA[lengthIndex]);

            const distanceSymbol = decodeSymbol(state, distanceCode);
            if (distanceSymbol >= MAX_DISTANCE_CODES) {
                throw parseError('invalid-symbol', `Invalid DEFLATE distance symbol ${ distanceSymbol }`);
            }
            const distance = DISTANCE_BASE[distanceSymbol] + readBits(state, DISTANCE_EXTRA[distanceSymbol]);

            if (distance > state.outputLength) {
                throw parseError('distance-too-far', 'DEFLATE distance is beyond the start of the output');
            }

            ensureOutputCapacity(state, length);

            // Byte by byte, because the source may overlap the bytes being
            // written (distance < length repeats a short run).
            const { output } = state;
            let to = state.outputLength;
            let from = to - distance;
            for (let i = 0; i < length; i += 1) {
                output[to] = output[from];
                to += 1;
                from += 1;
            }
            state.outputLength = to;
        }
    }
}

function decodeSymbol(state, huffman) {
    const { counts, symbols } = huffman;
    let code = 0;
    let first = 0;
    let index = 0;

    // Canonical codes of each length are consecutive integers, so walking
    // lengths in order needs only the per-length counts (puff.c's decode()).
    for (let length = 1; length <= MAX_BITS; length += 1) {
        code |= readBits(state, 1);
        const count = counts[length];

        if (code - count < first) {
            return symbols[index + (code - first)];
        }

        index += count;
        first = (first + count) << 1;
        code <<= 1;
    }

    // Only reachable through an incomplete code, which RFC 1951 permits only
    // when the missing codes are never used.
    throw parseError('invalid-code-lengths', 'DEFLATE data uses an undefined Huffman code');
}

function readDynamicCodes(state) {
    const lengthCount = readBits(state, 5) + 257;
    const distanceCount = readBits(state, 5) + 1;
    const codeLengthCount = readBits(state, 4) + 4;

    if (lengthCount > MAX_LENGTH_CODES || distanceCount > MAX_DISTANCE_CODES) {
        throw parseError('invalid-code-lengths', 'Too many DEFLATE length or distance codes');
    }

    const codeLengthLengths = new Uint8Array(19);
    for (let i = 0; i < codeLengthCount; i += 1) {
        codeLengthLengths[CODE_LENGTH_ORDER[i]] = readBits(state, 3);
    }

    const codeLengthCode = buildHuffman(codeLengthLengths, 19);
    if (codeLengthCode.left !== 0) {
        throw parseError('invalid-code-lengths', 'Incomplete or over-subscribed code-length code');
    }

    // Literal/length and distance code lengths are one run-length coded
    // sequence, so a repeat may cross from one table into the other.
    const total = lengthCount + distanceCount;
    const lengths = new Uint8Array(total);
    let index = 0;

    while (index < total) {
        const symbol = decodeSymbol(state, codeLengthCode);

        if (symbol < 16) {
            lengths[index] = symbol;
            index += 1;
        } else {
            let value = 0;
            let repeat;

            if (symbol === 16) {
                if (index === 0) {
                    throw parseError('invalid-code-lengths', 'DEFLATE repeat with no previous length');
                }
                value = lengths[index - 1];
                repeat = 3 + readBits(state, 2);
            } else if (symbol === 17) {
                repeat = 3 + readBits(state, 3);
            } else {
                repeat = 11 + readBits(state, 7);
            }

            if (index + repeat > total) {
                throw parseError('invalid-code-lengths', 'DEFLATE code lengths overflow the table');
            }

            lengths.fill(value, index, index + repeat);
            index += repeat;
        }
    }

    if (lengths[256] === 0) {
        throw parseError('invalid-code-lengths', 'DEFLATE block has no end-of-block code');
    }

    const lengthCode = buildHuffman(lengths.subarray(0, lengthCount), lengthCount);
    if (!isAcceptableCode(lengthCode, lengthCount)) {
        throw parseError('invalid-code-lengths', 'Invalid DEFLATE literal/length code');
    }

    const distanceCode = buildHuffman(lengths.subarray(lengthCount), distanceCount);
    if (!isAcceptableCode(distanceCode, distanceCount)) {
        throw parseError('invalid-code-lengths', 'Invalid DEFLATE distance code');
    }

    return { lengthCode, distanceCode };
}

function isAcceptableCode(huffman, symbolCount) {
    if (huffman.left < 0) {
        return false;
    }
    // An incomplete code is allowed only when it has exactly one symbol, as
    // RFC 1951 permits for a single distance code; zlib applies the same rule.
    return huffman.left === 0 || symbolCount - huffman.counts[0] === 1;
}

function buildHuffman(lengths, symbolCount) {
    const counts = new Uint16Array(MAX_BITS + 1);
    const symbols = new Uint16Array(symbolCount);

    for (let symbol = 0; symbol < symbolCount; symbol += 1) {
        counts[lengths[symbol]] += 1;
    }

    // No codes at all is complete but unusable; decoding from it fails.
    if (counts[0] === symbolCount) {
        return { counts, symbols, left: 0 };
    }

    // `left` counts unused codes: negative means over-subscribed, positive
    // means incomplete.
    let left = 1;
    for (let length = 1; length <= MAX_BITS; length += 1) {
        left = (left << 1) - counts[length];
        if (left < 0) {
            return { counts, symbols, left };
        }
    }

    const offsets = new Uint16Array(MAX_BITS + 1);
    for (let length = 1; length < MAX_BITS; length += 1) {
        offsets[length + 1] = offsets[length] + counts[length];
    }

    for (let symbol = 0; symbol < symbolCount; symbol += 1) {
        const length = lengths[symbol];
        if (length !== 0) {
            symbols[offsets[length]] = symbol;
            offsets[length] += 1;
        }
    }

    return { counts, symbols, left };
}

function buildFixedLengthCode() {
    const lengths = new Uint8Array(FIXED_LENGTH_CODES);
    lengths.fill(8, 0, 144);
    lengths.fill(9, 144, 256);
    lengths.fill(7, 256, 280);
    lengths.fill(8, 280, 288);
    return buildHuffman(lengths, FIXED_LENGTH_CODES);
}

function buildFixedDistanceCode() {
    // All 32 five-bit codes, so symbols 30 and 31 decode and are rejected as
    // invalid symbols rather than as an undefined code.
    const lengths = new Uint8Array(FIXED_DISTANCE_CODES).fill(5);
    return buildHuffman(lengths, FIXED_DISTANCE_CODES);
}

function ensureOutputCapacity(state, extra) {
    const required = state.outputLength + extra;
    if (required <= state.output.length) {
        return;
    }

    let size = state.output.length * 2;
    while (size < required) {
        size *= 2;
    }

    const grown = new Uint8Array(size);
    grown.set(state.output.subarray(0, state.outputLength));
    state.output = grown;
}

function computeAdler32(bytes) {
    let a = 1;
    let b = 0;
    let index = 0;

    while (index < bytes.length) {
        const end = Math.min(index + ADLER_CHUNK_SIZE, bytes.length);
        for (; index < end; index += 1) {
            a += bytes[index];
            b += a;
        }
        a %= ADLER_MODULUS;
        b %= ADLER_MODULUS;
    }

    return ((b << 16) | a) >>> 0;
}

function parseError(reason, message) {
    return new GitError('ParseError', message, { data: { reason } });
}
