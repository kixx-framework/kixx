/**
 * SHA-1 hashing. `sha1()` uses `crypto.subtle` and is the hasher for object
 * ids. `createSha1()` is a synchronous, incremental pure-JS hasher for pack
 * checksums, because `crypto.subtle` cannot hash a stream incrementally and
 * the unpacker must verify a pack trailer without buffering the pack.
 * @module git/bytes/sha1
 */

const BLOCK_SIZE = 64;


/**
 * Computes the SHA-1 digest of bytes with `crypto.subtle`.
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array>} The 20-byte digest
 */
export async function sha1(bytes) {
    const digest = await crypto.subtle.digest('SHA-1', bytes);
    return new Uint8Array(digest);
}

/**
 * @typedef {Object} Sha1Hasher
 * @property {function(Uint8Array): void} update - Feeds more input. Chunks may split the input at any byte boundary. Throws `Error` after `digest()`.
 * @property {function(): Uint8Array} digest - Finishes the hash and returns the 20-byte digest. One-shot: a second call throws `Error`.
 */

/**
 * Creates a synchronous, incremental FIPS 180-4 SHA-1 hasher.
 * @returns {Sha1Hasher}
 */
export function createSha1() {
    const state = new Uint32Array([ 0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0 ]);
    const words = new Uint32Array(80);
    const pending = new Uint8Array(BLOCK_SIZE);
    let pendingLength = 0;
    let totalLength = 0;
    let isFinished = false;

    function update(bytes) {
        if (isFinished) {
            throw new Error('SHA-1 hasher cannot be updated after digest()');
        }

        totalLength += bytes.length;
        let offset = 0;

        // Top up a partial block left over from the previous call first.
        if (pendingLength > 0) {
            const count = Math.min(BLOCK_SIZE - pendingLength, bytes.length);
            pending.set(bytes.subarray(0, count), pendingLength);
            pendingLength += count;
            offset = count;

            if (pendingLength < BLOCK_SIZE) {
                return;
            }

            compressBlock(state, words, pending, 0);
            pendingLength = 0;
        }

        // Hash whole blocks straight from the input without copying.
        while (offset + BLOCK_SIZE <= bytes.length) {
            compressBlock(state, words, bytes, offset);
            offset += BLOCK_SIZE;
        }

        if (offset < bytes.length) {
            pending.set(bytes.subarray(offset), 0);
            pendingLength = bytes.length - offset;
        }
    }

    function digest() {
        if (isFinished) {
            throw new Error('SHA-1 digest() can only be called once');
        }

        // The message length in bits is a 64-bit big-endian integer. JS numbers
        // cannot shift past 32 bits, so split it into high and low words.
        const highBits = Math.floor(totalLength / 0x20000000);
        const lowBits = (totalLength % 0x20000000) * 8;

        // Padding is 0x80, zeros up to 56 mod 64, then the 8-byte length.
        const paddingLength = pendingLength < 56 ? 64 - pendingLength : 128 - pendingLength;
        const padding = new Uint8Array(paddingLength);
        padding[0] = 0x80;

        const view = new DataView(padding.buffer);
        view.setUint32(paddingLength - 8, highBits, false);
        view.setUint32(paddingLength - 4, lowBits, false);

        update(padding);
        isFinished = true;

        const result = new Uint8Array(20);
        const resultView = new DataView(result.buffer);
        for (let i = 0; i < 5; i += 1) {
            resultView.setUint32(i * 4, state[i], false);
        }

        return result;
    }

    return { update, digest };
}


function compressBlock(state, words, bytes, offset) {
    for (let i = 0; i < 16; i += 1) {
        const j = offset + (i * 4);
        words[i] = (bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3];
    }

    for (let i = 16; i < 80; i += 1) {
        const value = words[i - 3] ^ words[i - 8] ^ words[i - 14] ^ words[i - 16];
        words[i] = (value << 1) | (value >>> 31);
    }

    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];

    for (let i = 0; i < 80; i += 1) {
        let f;
        let k;

        if (i < 20) {
            f = (b & c) | (~b & d);
            k = 0x5a827999;
        } else if (i < 40) {
            f = b ^ c ^ d;
            k = 0x6ed9eba1;
        } else if (i < 60) {
            f = (b & c) | (b & d) | (c & d);
            k = 0x8f1bbcdc;
        } else {
            f = b ^ c ^ d;
            k = 0xca62c1d6;
        }

        // `| 0` keeps the sum in 32-bit range; the Uint32Array store below
        // reinterprets it as unsigned.
        const temp = (((a << 5) | (a >>> 27)) + f + e + k + words[i]) | 0;
        e = d;
        d = c;
        c = (b << 30) | (b >>> 2);
        b = a;
        a = temp;
    }

    state[0] += a;
    state[1] += b;
    state[2] += c;
    state[3] += d;
    state[4] += e;
}
