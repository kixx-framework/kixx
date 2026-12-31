import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import { initialize } from '../../../../../plugins/object-store/plugin.js';
import { getMediaLimits } from '../../../../../plugins/object-store/lib/media/media-config.js';


function makeContext(media, objectStore = { buckets: { media: {} } }) {
    return { config: { env: { MEDIA: media, OBJECT_STORE: objectStore } } };
}

function boot(context) {
    try {
        initialize(context);
    } catch (error) {
        return error;
    }
    return null;
}


describe('object-store media config', ({ it }) => {
    it('boots with any of the five types', () => {
        assertEqual(null, boot(makeContext({
            maxUploadBytes: 1,
            allowedTypes: [ 'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif' ],
        })));
        assertEqual(null, boot(makeContext({ maxUploadBytes: 1, allowedTypes: [ 'image/png' ] })));
    });

    it('fails the boot for a limit that is not a positive integer, naming its config path', () => {
        for (const maxUploadBytes of [ 0, -1, 1.5, '10', Infinity, null, undefined ]) {
            const error = boot(makeContext({ maxUploadBytes, allowedTypes: [ 'image/png' ] }));

            assertMatches('MEDIA.maxUploadBytes', error?.message);
        }
    });

    it('fails the boot for a type it can\'t recognize, SVG included, an empty list, or a repeated type (A8)', () => {
        for (const allowedTypes of [
            [ 'image/png', 'image/svg+xml' ],
            [ 'image/heic' ],
            [ 'image/jpg' ],
            [],
            [ 'image/png', 'image/png' ],
            'image/png',
            undefined,
        ]) {
            const error = boot(makeContext({ maxUploadBytes: 1, allowedTypes }));

            assertMatches('MEDIA.allowedTypes', error?.message);
            assertMatches('image/jpeg, image/png, image/webp, image/gif, image/avif', error.message);
        }
    });

    it('fails the boot without MEDIA or a media bucket', () => {
        assertMatches('MEDIA must be an object', boot(makeContext(undefined))?.message);

        const media = { maxUploadBytes: 1, allowedTypes: [ 'image/png' ] };

        assertMatches('OBJECT_STORE.buckets.media', boot(makeContext(media, { buckets: { files: {} } }))?.message);
        assertMatches('OBJECT_STORE.buckets.media', boot(makeContext(media, null))?.message);
    });

    it('gives a caller the limits, and no way to change them', () => {
        const context = makeContext({ maxUploadBytes: 5, allowedTypes: [ 'image/png' ] });

        getMediaLimits(context).allowedTypes.push('image/svg+xml');

        assertEqual(JSON.stringify({ maxUploadBytes: 5, allowedTypes: [ 'image/png' ] }), JSON.stringify(getMediaLimits(context)));
    });
});
