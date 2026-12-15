/**
 * zlib compression through the native `CompressionStream`.
 * @module git/bytes/deflate
 */

import { concatBytes } from './bytes.js';


/**
 * Compresses bytes into one zlib-wrapped DEFLATE stream (RFC 1950), the
 * format git uses for pack entries and loose objects.
 * @param {Uint8Array} bytes - Input; not mutated
 * @returns {Promise<Uint8Array>} The complete zlib stream, including the adler32 trailer
 */
export async function deflate(bytes) {
    // CompressionStream('deflate') is zlib-wrapped; 'deflate-raw' would omit
    // the header and adler32 that git requires.
    const stream = new CompressionStream('deflate');
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    // Write and read concurrently: awaiting the write first could stall on
    // backpressure once the readable side's queue fills. Promise.all also
    // keeps a failed write from becoming an unhandled rejection.
    const [ , chunks ] = await Promise.all([
        writer.write(bytes).then(() => writer.close()),
        readAllChunks(reader),
    ]);

    return concatBytes(chunks);
}


async function readAllChunks(reader) {
    const chunks = [];

    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            return chunks;
        }
        chunks.push(value);
    }
}
