/**
 * pkt-line framing (gitprotocol-common): encoding and an incremental reader
 * over a streamed response body.
 * @module git/protocol/pkt-line
 */

import { GitError } from '../errors.js';
import { concatBytes, decodeUtf8, encodeUtf8 } from '../bytes/bytes.js';


/**
 * The largest payload a single pkt-line can carry (65520 minus the 4-byte
 * length prefix).
 * @type {number}
 */
export const MAX_PKT_PAYLOAD = 65516;

/**
 * The flush packet, `0000`. Shared; callers must not mutate it.
 * @type {Uint8Array}
 */
export const FLUSH_PKT = encodeUtf8('0000');

const MAX_PKT_LENGTH = MAX_PKT_PAYLOAD + 4;
const HEX_LENGTH_PATTERN = /^[0-9a-f]{4}$/;


/**
 * @typedef {Object} PktLine
 * @property {string} type - `'data'`, `'flush'`, or `'end'` (the stream ended
 *   cleanly between packets)
 * @property {Uint8Array} [payload] - Present for `'data'`; a fresh copy the
 *   caller may keep
 */

/**
 * @typedef {Object} PktLineReader
 * @property {function(): Promise<PktLine>} read - Reads the next packet
 */

/**
 * Frames a payload as a pkt-line. Strings are UTF-8 encoded as given; add
 * the trailing `\n` yourself where the protocol expects one.
 * @param {string|Uint8Array} payload
 * @returns {Uint8Array}
 * @throws {GitError} `InvalidArgument` when the payload exceeds
 *   {@link MAX_PKT_PAYLOAD} bytes
 */
export function encodePktLine(payload) {
    const bytes = typeof payload === 'string' ? encodeUtf8(payload) : payload;

    if (bytes.length > MAX_PKT_PAYLOAD) {
        throw new GitError('InvalidArgument', `pkt-line payload of ${ bytes.length } bytes is too long`, {
            data: { length: bytes.length },
        });
    }

    const prefix = encodeUtf8((bytes.length + 4).toString(16).padStart(4, '0'));
    return concatBytes([ prefix, bytes ]);
}

/**
 * Decodes a text pkt-line payload as UTF-8 and strips one trailing `\n`.
 * @param {Uint8Array} payload
 * @returns {string}
 */
export function decodePktLineText(payload) {
    const text = decodeUtf8(payload);
    return text.endsWith('\n') ? text.slice(0, -1) : text;
}

/**
 * Creates an incremental pkt-line reader. Packets may be split across any
 * chunk boundaries, including inside the length prefix. Only unconsumed
 * bytes are retained.
 *
 * The reader is shared state: a caller may read plain pkt-lines and then
 * hand the same reader to the side-band demultiplexer.
 * @param {ReadableStream<Uint8Array>|AsyncIterable<Uint8Array>} source
 * @returns {PktLineReader}
 * @throws {GitError} From `read()`: `ProtocolError` with
 *   `reason: 'bad-pkt-length'` for a malformed or out-of-range length prefix,
 *   or `reason: 'truncated-pkt'` when the stream ends mid-packet
 */
export function createPktLineReader(source) {
    const nextChunk = createChunkPuller(source);
    let pending = new Uint8Array(0);
    let offset = 0;
    let isSourceDone = false;

    // Ensures at least `count` unconsumed bytes, returning false when the
    // source ends first.
    async function fill(count) {
        let available = pending.length - offset;
        if (available >= count) {
            return true;
        }

        // Collect chunks and concatenate once, so a packet split into many
        // small chunks is not copied once per chunk. Consumed bytes are
        // dropped here, so a long stream never accumulates.
        const parts = [ pending.subarray(offset) ];
        while (available < count && !isSourceDone) {
            const chunk = await nextChunk();
            if (chunk === null) {
                isSourceDone = true;
            } else {
                parts.push(chunk);
                available += chunk.length;
            }
        }

        pending = concatBytes(parts);
        offset = 0;
        return available >= count;
    }

    async function read() {
        if (!await fill(4)) {
            if (pending.length - offset === 0) {
                return { type: 'end' };
            }
            throw truncated();
        }

        const lengthText = decodeUtf8(pending.subarray(offset, offset + 4));
        if (!HEX_LENGTH_PATTERN.test(lengthText.toLowerCase())) {
            throw badLength(lengthText);
        }

        const length = Number.parseInt(lengthText, 16);
        if (length === 0) {
            offset += 4;
            return { type: 'flush' };
        }
        // 0001-0003 are protocol v2 delimiters or invalid; v1 has none.
        if (length < 4 || length > MAX_PKT_LENGTH) {
            throw badLength(lengthText);
        }

        if (!await fill(length)) {
            throw truncated();
        }

        // Copy, so the payload never aliases the reader's buffer or a
        // source chunk.
        const payload = pending.slice(offset + 4, offset + length);
        offset += length;
        return { type: 'data', payload };
    }

    return { read };
}


function createChunkPuller(source) {
    if (typeof source.getReader === 'function') {
        const reader = source.getReader();
        return async () => {
            const { done, value } = await reader.read();
            return done ? null : value;
        };
    }

    const iterator = source[Symbol.asyncIterator]();
    return async () => {
        const { done, value } = await iterator.next();
        return done ? null : value;
    };
}

function badLength(lengthText) {
    return new GitError('ProtocolError', `Malformed pkt-line length: ${ JSON.stringify(lengthText) }`, {
        data: { reason: 'bad-pkt-length' },
    });
}

function truncated() {
    return new GitError('ProtocolError', 'Stream ended in the middle of a pkt-line', {
        data: { reason: 'truncated-pkt' },
    });
}
