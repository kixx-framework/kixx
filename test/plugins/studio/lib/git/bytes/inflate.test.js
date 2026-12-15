import zlib from 'node:zlib';
import { once } from 'node:events';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { inflate } from '../../../../../../plugins/studio/lib/git/bytes/inflate.js';
import { concatBytes, encodeUtf8, equalBytes } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';


// Seeded mulberry32, so failures reproduce.
function createRandom(seed) {
    let state = seed >>> 0;

    return function nextRandom() {
        state = (state + 0x6d2b79f5) | 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function randomBytes(random, length) {
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
        bytes[i] = Math.floor(random() * 256);
    }
    return bytes;
}

// Text-like data with plenty of repeats, so the compressor emits matches.
function randomText(random, length) {
    const words = [ 'git', 'tree', 'blob', 'commit', 'object', 'pack', 'delta', 'the', 'a', 'of', '\n', '{', '}' ];
    let text = '';
    while (text.length < length) {
        text += words[Math.floor(random() * words.length)] + ' ';
    }
    return encodeUtf8(text.slice(0, length));
}

function toUint8Array(buffer) {
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function deflateWithNode(bytes, options) {
    return toUint8Array(zlib.deflateSync(bytes, options));
}

// The oracle's consumed-byte count for a stream followed by trailing bytes.
function oracleBytesRead(bytes) {
    return zlib.inflateSync(bytes, { info: true }).engine.bytesWritten;
}

async function deflateWithFlushes(chunks) {
    const deflater = zlib.createDeflate();
    const output = [];
    deflater.on('data', (chunk) => output.push(toUint8Array(chunk)));

    for (const { bytes, flush } of chunks) {
        deflater.write(bytes);
        await new Promise((resolve) => {
            deflater.flush(flush, resolve);
        });
    }

    deflater.end();
    await once(deflater, 'end');

    return concatBytes(output);
}

function assertInflatesTo(expected, stream, message) {
    const result = inflate(stream);
    assert(result, `${ message ?? 'stream' }: expected a result, got null`);
    assert(equalBytes(expected, result.data), `${ message ?? 'stream' }: output differs`);
    assertEqual(stream.length, result.bytesRead, `${ message ?? 'stream' }: bytesRead`);
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function assertParseError(reason, stream) {
    const caught = catchError(() => inflate(stream));
    assert(caught, `expected a ParseError (${ reason })`);
    assertEqual('GitError', caught.name);
    assertEqual('ParseError', caught.code);
    assertEqual(reason, caught.data.reason);
}

// Writes DEFLATE bit fields LSB-first, and Huffman codes MSB-first, as RFC
// 1951 section 3.1.1 requires.
function createBitWriter() {
    const bytes = [];
    let current = 0;
    let count = 0;

    function writeBits(value, length) {
        for (let i = 0; i < length; i += 1) {
            current |= ((value >> i) & 1) << count;
            count += 1;
            if (count === 8) {
                bytes.push(current);
                current = 0;
                count = 0;
            }
        }
    }

    function writeCode(code, length) {
        for (let i = length - 1; i >= 0; i -= 1) {
            writeBits((code >> i) & 1, 1);
        }
    }

    function finish() {
        if (count > 0) {
            bytes.push(current);
        }
        return new Uint8Array(bytes);
    }

    return { writeBits, writeCode, finish };
}

// Wraps raw DEFLATE bits with a valid zlib header and an adler32 trailer.
function wrapZlib(deflateBytes, adler32 = 1) {
    const trailer = new Uint8Array([ adler32 >>> 24, (adler32 >>> 16) & 255, (adler32 >>> 8) & 255, adler32 & 255 ]);
    return concatBytes([ new Uint8Array([ 0x78, 0x01 ]), deflateBytes, trailer ]);
}

// Fixed Huffman code for a literal/length symbol (RFC 1951 3.2.6).
function writeFixedLengthSymbol(writer, symbol) {
    if (symbol < 144) {
        writer.writeCode(0x30 + symbol, 8);
    } else if (symbol < 256) {
        writer.writeCode(0x190 + symbol - 144, 9);
    } else if (symbol < 280) {
        writer.writeCode(symbol - 256, 7);
    } else {
        writer.writeCode(0xc0 + symbol - 280, 8);
    }
}


describe('git/bytes/inflate', ({ describe }) => {
    const random = createRandom(42);
    const text = randomText(random, 100000);
    const binary = randomBytes(random, 70000);

    describe('decodes node:zlib streams', ({ it }) => {
        it('decodes empty input', () => {
            assertInflatesTo(new Uint8Array(0), deflateWithNode(new Uint8Array(0)));
        });

        it('decodes stored blocks at level 0, including several blocks', () => {
            const large = randomBytes(createRandom(7), 200000);
            assertInflatesTo(text, deflateWithNode(text, { level: 0 }), 'text');
            assertInflatesTo(large, deflateWithNode(large, { level: 0 }), '200 KB');
        });

        it('decodes fixed Huffman blocks', () => {
            assertInflatesTo(text, deflateWithNode(text, { strategy: zlib.constants.Z_FIXED }));
        });

        it('decodes dynamic Huffman blocks at the default level and level 9', () => {
            assertInflatesTo(text, deflateWithNode(text), 'default');
            assertInflatesTo(text, deflateWithNode(text, { level: 9 }), 'level 9');
        });

        it('decodes Z_HUFFMAN_ONLY and Z_RLE streams', () => {
            assertInflatesTo(text, deflateWithNode(text, { strategy: zlib.constants.Z_HUFFMAN_ONLY }), 'huffman only');
            assertInflatesTo(text, deflateWithNode(text, { strategy: zlib.constants.Z_RLE }), 'rle');
        });

        it('decodes incompressible random data', () => {
            assertInflatesTo(binary, deflateWithNode(binary));
            assertInflatesTo(binary, deflateWithNode(binary, { level: 9 }));
        });

        it('decodes repetitive data with length 258 and distances up to 32768', () => {
            const block = randomBytes(createRandom(8), 32768);
            const repetitive = concatBytes([ new Uint8Array(5000).fill(97), block, block, block ]);
            assertInflatesTo(repetitive, deflateWithNode(repetitive, { level: 9 }));
        });

        it('decodes streams with sync and full flush points', async () => {
            const parts = [ text.subarray(0, 1000), text.subarray(1000, 1000), text.subarray(1000, 5000), binary.subarray(0, 3000) ];
            const stream = await deflateWithFlushes([
                { bytes: parts[0], flush: zlib.constants.Z_SYNC_FLUSH },
                { bytes: parts[1], flush: zlib.constants.Z_SYNC_FLUSH },
                { bytes: parts[2], flush: zlib.constants.Z_FULL_FLUSH },
                { bytes: parts[3], flush: zlib.constants.Z_SYNC_FLUSH },
            ]);

            assertInflatesTo(concatBytes(parts), stream);
        });
    });

    describe('reports bytes read', ({ it }) => {
        it('matches the oracle when trailing bytes follow the stream', () => {
            const trailingRandom = createRandom(9);
            const inputs = [ new Uint8Array(0), text.subarray(0, 10), text, binary.subarray(0, 500) ];
            const strategies = [ {}, { level: 0 }, { strategy: zlib.constants.Z_FIXED } ];

            for (const input of inputs) {
                for (const options of strategies) {
                    const stream = deflateWithNode(input, options);
                    const trailing = randomBytes(trailingRandom, 1 + Math.floor(trailingRandom() * 40));
                    const combined = concatBytes([ stream, trailing ]);

                    const result = inflate(combined);
                    assert(equalBytes(input, result.data));
                    assertEqual(stream.length, result.bytesRead);
                    assertEqual(oracleBytesRead(combined), result.bytesRead);
                }
            }
        });

        it('returns a copy that does not alias the input', () => {
            const stream = deflateWithNode(text.subarray(0, 100), { level: 0 });
            const result = inflate(stream);
            assert(result.data.buffer !== stream.buffer);
        });
    });

    describe('truncated input', ({ it }) => {
        it('returns null for every proper prefix of small streams', () => {
            const sample = text.subarray(0, 300);
            const streams = [
                deflateWithNode(new Uint8Array(0)),
                deflateWithNode(sample, { level: 0 }),
                deflateWithNode(sample, { strategy: zlib.constants.Z_FIXED }),
                deflateWithNode(sample, { level: 9 }),
                deflateWithNode(binary.subarray(0, 300)),
            ];

            for (const stream of streams) {
                for (let length = 0; length < stream.length; length += 1) {
                    assertEqual(null, inflate(stream.subarray(0, length)), `prefix length ${ length } of ${ stream.length }`);
                }
                assert(inflate(stream));
            }
        });
    });

    describe('corrupt input', ({ it }) => {
        it('rejects a bad header check', () => {
            const stream = deflateWithNode(text.subarray(0, 50));
            stream[1] ^= 0x01;
            assertParseError('bad-header', stream);
        });

        it('rejects a compression method other than 8', () => {
            // CMF 0x77 is CM 7; 0x77 0x01 is not a multiple of 31, so pick a
            // valid check value to isolate the method check.
            let flg = 0;
            while (((0x77 << 8) | flg) % 31 !== 0) {
                flg += 1;
            }
            assertParseError('bad-header', new Uint8Array([ 0x77, flg, 0, 0, 0, 0, 0 ]));
        });

        it('rejects a preset dictionary', () => {
            let flg = 0x20;
            while (((0x78 << 8) | flg) % 31 !== 0) {
                flg += 1;
            }
            assertParseError('preset-dictionary', new Uint8Array([ 0x78, flg, 0, 0, 0, 0, 0, 0 ]));
        });

        it('rejects block type 3', () => {
            const writer = createBitWriter();
            writer.writeBits(1, 1);
            writer.writeBits(3, 2);
            assertParseError('invalid-block-type', wrapZlib(writer.finish()));
        });

        it('rejects a stored block whose LEN and NLEN disagree', () => {
            const stored = new Uint8Array([ 0x01, 0x01, 0x00, 0x00, 0x00, 0x41 ]);
            assertParseError('stored-length-mismatch', wrapZlib(stored));
        });

        it('rejects a flipped adler32 byte', () => {
            const stream = deflateWithNode(text.subarray(0, 50));
            stream[stream.length - 1] ^= 0x01;
            assertParseError('adler32-mismatch', stream);
        });

        it('rejects a distance beyond the start of the output', () => {
            const writer = createBitWriter();
            writer.writeBits(1, 1);
            writer.writeBits(1, 2);
            writeFixedLengthSymbol(writer, 257);
            writer.writeCode(0, 5);
            writeFixedLengthSymbol(writer, 256);
            assertParseError('distance-too-far', wrapZlib(writer.finish()));
        });

        it('rejects fixed length symbol 286', () => {
            const writer = createBitWriter();
            writer.writeBits(1, 1);
            writer.writeBits(1, 2);
            writeFixedLengthSymbol(writer, 286);
            writeFixedLengthSymbol(writer, 256);
            assertParseError('invalid-symbol', wrapZlib(writer.finish()));
        });

        it('rejects fixed distance symbol 30', () => {
            const writer = createBitWriter();
            writer.writeBits(1, 1);
            writer.writeBits(1, 2);
            writeFixedLengthSymbol(writer, 97);
            writeFixedLengthSymbol(writer, 257);
            writer.writeCode(30, 5);
            writeFixedLengthSymbol(writer, 256);
            assertParseError('invalid-symbol', wrapZlib(writer.finish()));
        });

        it('rejects an over-subscribed code-length code', () => {
            const writer = createBitWriter();
            writer.writeBits(1, 1);
            writer.writeBits(2, 2);
            writer.writeBits(0, 5);
            writer.writeBits(0, 5);
            writer.writeBits(0, 4);
            for (let i = 0; i < 4; i += 1) {
                writer.writeBits(1, 3);
            }
            writer.writeBits(0, 32);
            assertParseError('invalid-code-lengths', wrapZlib(writer.finish()));
        });

        it('rejects more than 286 literal/length codes', () => {
            const writer = createBitWriter();
            writer.writeBits(1, 1);
            writer.writeBits(2, 2);
            writer.writeBits(30, 5);
            writer.writeBits(0, 5);
            writer.writeBits(0, 4);
            writer.writeBits(0, 32);
            assertParseError('invalid-code-lengths', wrapZlib(writer.finish()));
        });
    });

    describe('seeded property test', ({ it }) => {
        it('round-trips several hundred random inputs through node:zlib', () => {
            const propertyRandom = createRandom(1234);
            const levels = [ 0, 1, 6, 9 ];

            for (let round = 0; round < 300; round += 1) {
                // Mostly small inputs, with an occasional large one, keeps
                // the suite fast while still covering sizes up to ~200 KB.
                const isLarge = propertyRandom() < 0.05;
                const length = Math.floor(propertyRandom() * (isLarge ? 200000 : 4000));
                const input = propertyRandom() < 0.5 ? randomText(propertyRandom, length) : randomBytes(propertyRandom, length);
                const level = levels[Math.floor(propertyRandom() * levels.length)];

                const result = inflate(deflateWithNode(input, { level }));
                assert(equalBytes(input, result.data), `round ${ round } (length ${ length }, level ${ level })`);
            }
        }, { timeout: 20000 });
    });
});
