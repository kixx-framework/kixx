import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import {
    concatBytes,
    toHex,
    fromHex,
    encodeUtf8,
    decodeUtf8,
    readU32BE,
    writeU32BE,
    indexOfByte,
    equalBytes,
    compareBytes,
} from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';


function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('git/bytes/bytes', ({ describe }) => {

    describe('concatBytes()', ({ it }) => {
        it('joins arrays in order', () => {
            const result = concatBytes([ new Uint8Array([ 1, 2 ]), new Uint8Array([]), new Uint8Array([ 3 ]) ]);
            assertEqual('010203', toHex(result));
        });

        it('returns an empty array for no input', () => {
            assertEqual(0, concatBytes([]).length);
        });

        it('copies rather than aliasing a single input', () => {
            const input = new Uint8Array([ 7 ]);
            const result = concatBytes([ input ]);
            input[0] = 8;
            assertEqual(7, result[0]);
        });
    });

    describe('toHex() and fromHex()', ({ it }) => {
        it('encodes lowercase hex', () => {
            assertEqual('00ff10ab', toHex(new Uint8Array([ 0, 255, 16, 171 ])));
        });

        it('encodes an empty array as an empty string', () => {
            assertEqual('', toHex(new Uint8Array(0)));
        });

        it('decodes either case', () => {
            assertEqual('00ff10ab', toHex(fromHex('00FF10aB')));
        });

        it('decodes an empty string to an empty array', () => {
            assertEqual(0, fromHex('').length);
        });

        it('round-trips every byte value', () => {
            const bytes = new Uint8Array(256).map((_value, index) => index);
            assert(equalBytes(bytes, fromHex(toHex(bytes))));
        });

        it('throws ParseError on odd length', () => {
            const caught = catchError(() => fromHex('abc'));
            assert(caught, 'expected an error to be thrown');
            assertEqual('GitError', caught.name);
            assertEqual('ParseError', caught.code);
            assertEqual('invalid-hex', caught.data.reason);
        });

        it('throws ParseError on a non-hex character', () => {
            for (const hex of [ 'zz', '0g', ' 1', '1/' ]) {
                const caught = catchError(() => fromHex(hex));
                assert(caught, `expected an error for ${ hex }`);
                assertEqual('ParseError', caught.code);
                assertEqual('invalid-hex', caught.data.reason);
            }
        });
    });

    describe('encodeUtf8() and decodeUtf8()', ({ it }) => {
        it('round-trips multi-byte and astral characters', () => {
            const text = 'héllo 日本 \u{1F600}';
            const bytes = encodeUtf8(text);
            assertEqual('68c3a96c6c6f20e697a5e69cac20f09f9880', toHex(bytes));
            assertEqual(text, decodeUtf8(bytes));
        });

        it('substitutes invalid UTF-8 by default', () => {
            assertEqual('�', decodeUtf8(new Uint8Array([ 0xff ])));
        });

        it('throws on invalid UTF-8 when isFatal is set', () => {
            const caught = catchError(() => decodeUtf8(new Uint8Array([ 0xff ]), { isFatal: true }));
            assert(caught, 'expected an error to be thrown');
            assertEqual('TypeError', caught.name);
        });
    });

    describe('readU32BE() and writeU32BE()', ({ it }) => {
        it('reads big-endian values', () => {
            assertEqual(0x01020304, readU32BE(new Uint8Array([ 1, 2, 3, 4 ]), 0));
            assertEqual(0xffffffff, readU32BE(new Uint8Array([ 0, 255, 255, 255, 255 ]), 1));
        });

        it('writes big-endian values', () => {
            const bytes = new Uint8Array(6);
            writeU32BE(bytes, 1, 0xdeadbeef);
            assertEqual('00deadbeef00', toHex(bytes));
        });

        it('honors the byteOffset of a subarray', () => {
            const parent = new Uint8Array([ 9, 9, 9, 0, 0, 0, 42, 9 ]);
            const view = parent.subarray(3);
            assertEqual(42, readU32BE(view, 0));

            writeU32BE(view, 1, 0x01020304);
            assertEqual('0909090001020304', toHex(parent));
        });

        it('throws RangeError when fewer than 4 bytes remain', () => {
            const caught = catchError(() => readU32BE(new Uint8Array(5).subarray(2), 0));
            assert(caught, 'expected an error to be thrown');
            assertEqual('RangeError', caught.name);
        });
    });

    describe('indexOfByte()', ({ it }) => {
        it('finds the first matching byte', () => {
            assertEqual(1, indexOfByte(new Uint8Array([ 1, 0, 0 ]), 0));
        });

        it('starts searching at fromIndex', () => {
            assertEqual(2, indexOfByte(new Uint8Array([ 1, 0, 0 ]), 0, 2));
        });

        it('returns -1 when absent', () => {
            assertEqual(-1, indexOfByte(new Uint8Array([ 1, 2 ]), 0));
            assertEqual(-1, indexOfByte(new Uint8Array(0), 0));
        });
    });

    describe('equalBytes()', ({ it }) => {
        it('compares length and content', () => {
            assert(equalBytes(new Uint8Array(0), new Uint8Array(0)));
            assert(equalBytes(new Uint8Array([ 1, 2 ]), new Uint8Array([ 1, 2 ])));
            assertEqual(false, equalBytes(new Uint8Array([ 1, 2 ]), new Uint8Array([ 1, 3 ])));
            assertEqual(false, equalBytes(new Uint8Array([ 1 ]), new Uint8Array([ 1, 0 ])));
        });
    });

    describe('compareBytes()', ({ it }) => {
        it('orders by unsigned byte value', () => {
            assert(compareBytes(new Uint8Array([ 0x7f ]), new Uint8Array([ 0x80 ])) < 0);
            assert(compareBytes(new Uint8Array([ 0xff ]), new Uint8Array([ 0x01 ])) > 0);
        });

        it('sorts a proper prefix first', () => {
            assert(compareBytes(new Uint8Array([ 1 ]), new Uint8Array([ 1, 0 ])) < 0);
            assert(compareBytes(new Uint8Array(0), new Uint8Array([ 0 ])) < 0);
        });

        it('returns 0 for equal arrays', () => {
            assertEqual(0, compareBytes(new Uint8Array([ 1, 2 ]), new Uint8Array([ 1, 2 ])));
        });
    });
});
