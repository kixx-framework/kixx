import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { recognizeMediaType } from '../../../../plugins/object-store/lib/media/recognize-media-type.js';
import {
    MEDIA_IMAGES,
    REFUSED_FILES,
    getMediaPath,
    isSameBytes,
} from '../../../../test-app/test/test-helpers/media-fixtures.js';


describe('integration suite: media fixtures', ({ it }) => {
    it('has one image of each type media can have, under the type its bytes show', () => {
        assertEqual(
            'image/avif,image/gif,image/jpeg,image/png,image/webp',
            MEDIA_IMAGES.map(({ contentType }) => contentType).sort().join(','),
        );

        for (const { name, contentType, bytes } of MEDIA_IMAGES) {
            assertEqual(contentType, recognizeMediaType(bytes), name);
        }
    });

    it('has refused files that are no image', () => {
        for (const { name, bytes } of REFUSED_FILES) {
            assertEqual(null, recognizeMediaType(bytes), name);
        }
    });

    it('gives the path of a file\'s bytes', async () => {
        assertEqual(
            '/media/ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad.png',
            await getMediaPath({ name: 'abc.png', bytes: new TextEncoder().encode('abc') }),
        );
    });

    it('compares bytes by length and value', () => {
        assertEqual(true, isSameBytes(new Uint8Array([ 1, 2 ]), new Uint8Array([ 1, 2 ])));
        assertEqual(false, isSameBytes(new Uint8Array([ 1, 2 ]), new Uint8Array([ 1, 3 ])));
        assertEqual(false, isSameBytes(new Uint8Array([ 1, 2 ]), new Uint8Array([ 1, 2, 3 ])));
    });
});
