import { createHash } from 'node:crypto';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { sha1, createSha1 } from '../../../../../../plugins/studio/lib/git/bytes/sha1.js';
import { toHex, encodeUtf8 } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';


// node:crypto is the test-only oracle.
function oracleHex(bytes) {
    return createHash('sha1').update(bytes).digest('hex');
}

function incrementalHex(bytes, splits) {
    const hasher = createSha1();
    let offset = 0;

    for (const split of splits) {
        hasher.update(bytes.subarray(offset, split));
        offset = split;
    }

    hasher.update(bytes.subarray(offset));
    return toHex(hasher.digest());
}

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

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


const FIPS_VECTORS = [
    {
        label: 'empty input',
        bytes: new Uint8Array(0),
        hex: 'da39a3ee5e6b4b0d3255bfef95601890afd80709',
    },
    {
        label: '"abc"',
        bytes: encodeUtf8('abc'),
        hex: 'a9993e364706816aba3e25717850c26c9cd0d89d',
    },
    {
        label: 'the 56-byte vector',
        bytes: encodeUtf8('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
        hex: '84983e441c3bd26ebaae4aa1f95129e5e54670f1',
    },
    {
        label: '1,000,000 x "a"',
        bytes: new Uint8Array(1000000).fill(0x61),
        hex: '34aa973cd4c4daa4f61eeb2bdbad27316534016f',
    },
];


describe('git/bytes/sha1', ({ describe }) => {

    describe('FIPS vectors', ({ it }) => {
        for (const { label, bytes, hex } of FIPS_VECTORS) {
            it(`sha1() matches for ${ label }`, async () => {
                assertEqual(hex, oracleHex(bytes));
                assertEqual(hex, toHex(await sha1(bytes)));
            });

            it(`createSha1() matches for ${ label }`, () => {
                assertEqual(hex, incrementalHex(bytes, []));
            });
        }
    });

    describe('seeded random inputs', ({ it }) => {
        it('match the oracle for every length from 0 to 300 bytes', async () => {
            const random = createRandom(1);

            for (let length = 0; length <= 300; length += 1) {
                const bytes = randomBytes(random, length);
                const expected = oracleHex(bytes);

                assertEqual(expected, toHex(await sha1(bytes)), `sha1 length ${ length }`);
                assertEqual(expected, incrementalHex(bytes, []), `createSha1 length ${ length }`);
            }
        });

        it('match the oracle for several hundred KB', async () => {
            const random = createRandom(2);
            const bytes = randomBytes(random, (400 * 1024) + 17);
            const expected = oracleHex(bytes);

            assertEqual(expected, toHex(await sha1(bytes)));
            assertEqual(expected, incrementalHex(bytes, []));
        });

        it('hashes a subarray, not its whole parent buffer', async () => {
            const parent = randomBytes(createRandom(3), 100);
            const view = parent.subarray(10, 70);
            const expected = oracleHex(view);

            assertEqual(expected, toHex(await sha1(view)));
            assertEqual(expected, incrementalHex(view, []));
        });
    });

    describe('createSha1() chunking', ({ it }) => {
        const bytes = randomBytes(createRandom(4), 300);
        const expected = oracleHex(bytes);

        it('is identical when fed one byte at a time', () => {
            const splits = Array.from({ length: bytes.length }, (_value, index) => index);
            assertEqual(expected, incrementalHex(bytes, splits));
        });

        it('is identical when split at block-boundary-adjacent offsets', () => {
            for (const split of [ 55, 56, 63, 64, 65 ]) {
                assertEqual(expected, incrementalHex(bytes, [ split ]), `split at ${ split }`);
            }
        });

        it('is identical for seeded random split points', () => {
            const random = createRandom(5);

            for (let round = 0; round < 50; round += 1) {
                const splits = [];
                let position = 0;
                while (position < bytes.length) {
                    position += Math.floor(random() * 80);
                    splits.push(Math.min(position, bytes.length));
                }
                assertEqual(expected, incrementalHex(bytes, splits), `round ${ round }`);
            }
        });

        it('pads correctly for every message length around the 56-byte boundary', () => {
            for (let length = 50; length <= 130; length += 1) {
                const slice = bytes.subarray(0, length);
                assertEqual(oracleHex(slice), incrementalHex(slice, [ Math.floor(length / 2) ]));
            }
        });
    });

    describe('createSha1() lifecycle', ({ it }) => {
        it('throws when updated after digest()', () => {
            const hasher = createSha1();
            hasher.digest();

            const caught = catchError(() => hasher.update(new Uint8Array(1)));
            assert(caught, 'expected an error to be thrown');
            assertEqual('Error', caught.name);
        });

        it('throws when digest() is called twice', () => {
            const hasher = createSha1();
            hasher.digest();

            const caught = catchError(() => hasher.digest());
            assert(caught, 'expected an error to be thrown');
        });
    });
});
