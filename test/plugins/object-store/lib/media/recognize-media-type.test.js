import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { recognizeMediaType } from '../../../../../plugins/object-store/lib/media/recognize-media-type.js';
import {
    AVIF,
    GIF_87A,
    HEIC,
    JPEG,
    PNG,
    WEBP,
    patchBytes,
} from './image-fixtures.js';


const encode = (text) => new TextEncoder().encode(text);

// The bytes of an AVIF file: its major brand is at 8, and its two compatible
// brands at 16 and 20.
const asBrands = (major, first, second) => patchBytes(patchBytes(AVIF, 8, major), 16, first + second);

const RECOGNIZED = [
    [ 'a JPEG', JPEG, 'image/jpeg' ],
    [ 'a PNG', PNG, 'image/png' ],
    [ 'a GIF87a', GIF_87A, 'image/gif' ],
    [ 'a GIF89a', patchBytes(GIF_87A, 0, 'GIF89a'), 'image/gif' ],
    [ 'a WebP', WEBP, 'image/webp' ],
    [ 'an AVIF', AVIF, 'image/avif' ],
    [ 'an AVIF sequence', asBrands('avis', 'msf1', 'mif1'), 'image/avif' ],
    [ 'an AVIF by a compatible brand', asBrands('mif1', 'miaf', 'avif'), 'image/avif' ],
    [ 'an AVIF sequence by a compatible brand', asBrands('msf1', 'avis', 'mif1'), 'image/avif' ],
];

const REFUSED = [
    [ 'an SVG', encode('<svg xmlns="http://www.w3.org/2000/svg"/>') ],
    [ 'an SVG with an XML declaration', encode('<?xml version="1.0"?><svg/>') ],
    [ 'a HEIC', HEIC ],
    [ 'a PDF', encode('%PDF-1.7\n') ],
    [ 'text', encode('Hello, this is a plain text file.') ],
    [ 'an empty body', new Uint8Array() ],
    [ 'a RIFF file that is not a WebP', patchBytes(WEBP, 8, 'WAVE') ],
    [ 'a brand after the end of the file type box', patchBytes(asBrands('mif1', 'miaf', 'mif1'), 24, 'avif') ],
];


describe('recognizeMediaType()', ({ it }) => {
    for (const [ name, bytes, contentType ] of RECOGNIZED) {
        it(`recognizes ${ name } (SEC-4)`, () => {
            assertEqual(contentType, recognizeMediaType(bytes));
        });
    }

    for (const [ name, bytes ] of REFUSED) {
        it(`returns null for ${ name } (SEC-4, A8)`, () => {
            assertEqual(null, recognizeMediaType(bytes));
        });
    }

    it('returns null for every image cut short inside its signature', () => {
        for (const [ bytes, signatureLength ] of [ [ JPEG, 3 ], [ PNG, 8 ], [ GIF_87A, 6 ], [ WEBP, 12 ], [ AVIF, 24 ] ]) {
            for (let length = 0; length < signatureLength; length += 1) {
                assertEqual(null, recognizeMediaType(bytes.subarray(0, length)));
            }
        }
    });

    it('reads a view at its own offset', () => {
        const buffer = new Uint8Array(AVIF.byteLength + 7);
        buffer.set(AVIF, 7);

        assertEqual('image/avif', recognizeMediaType(buffer.subarray(7)));
    });
});
