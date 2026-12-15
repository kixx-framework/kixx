import zlib from 'node:zlib';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { deflate } from '../../../../../../plugins/studio/lib/git/bytes/deflate.js';
import { inflate } from '../../../../../../plugins/studio/lib/git/bytes/inflate.js';
import { encodeUtf8, equalBytes } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';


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


describe('git/bytes/deflate', ({ it }) => {
    const random = createRandom(99);
    const inputs = [
        { label: 'empty input', bytes: new Uint8Array(0) },
        { label: 'text', bytes: encodeUtf8('hello world\n'.repeat(5000)) },
        { label: 'random bytes', bytes: randomBytes(random, 300000) },
    ];

    for (const { label, bytes } of inputs) {
        it(`round-trips ${ label } through our inflater`, async () => {
            const stream = await deflate(bytes);
            const result = inflate(stream);

            assert(equalBytes(bytes, result.data));
            assertEqual(stream.length, result.bytesRead);
        });

        it(`produces a zlib stream node:zlib accepts for ${ label }`, async () => {
            const stream = await deflate(bytes);
            assert(equalBytes(bytes, zlib.inflateSync(stream)));
        });
    }

    it('starts with a zlib header', async () => {
        const stream = await deflate(encodeUtf8('abc'));
        assertEqual(0x78, stream[0]);
    });
});
