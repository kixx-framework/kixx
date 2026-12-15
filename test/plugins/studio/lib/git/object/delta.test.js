import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { applyDelta } from '../../../../../../plugins/studio/lib/git/object/delta.js';
import { concatBytes, encodeUtf8, toHex } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';


function encodeVarint(value) {
    const bytes = [];
    let remaining = value;

    do {
        let byte = remaining % 128;
        remaining = Math.floor(remaining / 128);
        if (remaining > 0) {
            byte |= 0x80;
        }
        bytes.push(byte);
    } while (remaining > 0);

    return new Uint8Array(bytes);
}

function makeDelta(baseSize, resultSize, instructions) {
    return concatBytes([ encodeVarint(baseSize), encodeVarint(resultSize), ...instructions ]);
}

function insert(bytes) {
    return concatBytes([ new Uint8Array([ bytes.length ]), bytes ]);
}

// Builds a copy instruction that sets exactly the flag bits in `offsetMask`
// (bits 0-3) and `sizeMask` (bits 4-6), with the given byte values.
function copyWithMask(offsetMask, offsetBytes, sizeMask, sizeBytes) {
    const operands = [];

    for (let i = 0; i < 4; i += 1) {
        if (offsetMask & (1 << i)) {
            operands.push(offsetBytes[i]);
        }
    }
    for (let i = 0; i < 3; i += 1) {
        if (sizeMask & (1 << i)) {
            operands.push(sizeBytes[i]);
        }
    }

    return new Uint8Array([ 0x80 | offsetMask | (sizeMask << 4), ...operands ]);
}

function makeBase(length) {
    const base = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
        base[i] = ((i * 131) + (i >> 8)) & 0xff;
    }
    return base;
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function assertBadDelta(base, delta) {
    const caught = catchError(() => applyDelta(base, delta));
    assert(caught, 'expected a ParseError');
    assertEqual('GitError', caught.name);
    assertEqual('ParseError', caught.code);
    assertEqual('bad-delta', caught.data.reason);
}


describe('git/object/delta applyDelta()', ({ it }) => {
    const base = makeBase(0x10010);

    it('applies every copy flag-bit combination', () => {
        for (let offsetMask = 0; offsetMask < 16; offsetMask += 1) {
            for (let sizeMask = 0; sizeMask < 8; sizeMask += 1) {
                // Only the lowest selected byte of each field is non-zero, so
                // every combination stays inside the base.
                const offset = offsetMask & 1 ? 5 : 0;
                const size = sizeMask & 1 ? 3 : 0x10000;
                const copy = copyWithMask(offsetMask, [ 5, 0, 0, 0 ], sizeMask, [ 3, 0, 0 ]);

                const result = applyDelta(base, makeDelta(base.length, size, [ copy ]));
                const expected = base.subarray(offset, offset + size);

                assertEqual(size, result.length, `offset mask ${ offsetMask }, size mask ${ sizeMask }`);
                assertEqual(toHex(expected), toHex(result), `offset mask ${ offsetMask }, size mask ${ sizeMask }`);
            }
        }
    });

    it('reads multi-byte little-endian offsets and sizes', () => {
        const copy = copyWithMask(0b0011, [ 0x02, 0x01, 0, 0 ], 0b011, [ 0x01, 0x02, 0 ]);
        const result = applyDelta(base, makeDelta(base.length, 0x0201, [ copy ]));

        assertEqual(toHex(base.subarray(0x0102, 0x0102 + 0x0201)), toHex(result));
    });

    it('treats size 0 as 0x10000', () => {
        const copy = copyWithMask(0, [], 0, []);
        const result = applyDelta(base, makeDelta(base.length, 0x10000, [ copy ]));

        assertEqual(0x10000, result.length);
        assertEqual(toHex(base.subarray(0, 0x10000)), toHex(result));
    });

    it('applies inserts mixed with copies', () => {
        const small = encodeUtf8('hello world');
        const delta = makeDelta(small.length, 17, [
            insert(encodeUtf8('say ')),
            copyWithMask(0b0001, [ 0 ], 0b001, [ 5 ]),
            insert(encodeUtf8(', ')),
            copyWithMask(0b0001, [ 6 ], 0b001, [ 5 ]),
            insert(encodeUtf8('!')),
        ]);

        assertEqual('say hello, world!', new TextDecoder().decode(applyDelta(small, delta)));
    });

    it('applies the largest insert (127 bytes)', () => {
        const literal = new Uint8Array(127).fill(0x41);
        const result = applyDelta(new Uint8Array(0), makeDelta(0, 127, [ insert(literal) ]));
        assertEqual(toHex(literal), toHex(result));
    });

    it('rejects a wrong base size', () => {
        assertBadDelta(base, makeDelta(base.length - 1, 1, [ insert(new Uint8Array([ 1 ])) ]));
    });

    it('rejects an out-of-range copy', () => {
        const small = makeBase(10);
        assertBadDelta(small, makeDelta(10, 4, [ copyWithMask(0b0001, [ 8 ], 0b001, [ 4 ]) ]));
    });

    it('rejects output beyond the declared result size', () => {
        assertBadDelta(new Uint8Array(0), makeDelta(0, 1, [ insert(new Uint8Array([ 1, 2 ])) ]));
    });

    it('rejects output shorter than the declared result size', () => {
        assertBadDelta(new Uint8Array(0), makeDelta(0, 3, [ insert(new Uint8Array([ 1, 2 ])) ]));
    });

    it('rejects opcode 0', () => {
        assertBadDelta(new Uint8Array(0), makeDelta(0, 0, [ new Uint8Array([ 0 ]) ]));
    });

    it('rejects truncated instructions and headers', () => {
        assertBadDelta(new Uint8Array(0), makeDelta(0, 3, [ new Uint8Array([ 3, 1 ]) ]));
        assertBadDelta(makeBase(10), makeDelta(10, 1, [ new Uint8Array([ 0x91 ]) ]));
        assertBadDelta(new Uint8Array(0), new Uint8Array([ 0x80 ]));
    });
});
