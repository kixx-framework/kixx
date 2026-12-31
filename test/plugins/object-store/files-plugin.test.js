import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import * as plugin from '../../../plugins/object-store/files-plugin.js';
import FileCollection from '../../../plugins/object-store/lib/files/file-collection.js';
import FileContentCollection from '../../../plugins/object-store/lib/files/file-content-collection.js';


// Runs initialize() with a config, and returns what it registered.
function initialize(files, buckets = { files: {}, media: {} }) {
    const collections = {};

    plugin.initialize({
        config: { env: { FILES: files, OBJECT_STORE: { buckets } } },
        getService: (name) => ({ name }),
        registerCollection(name, collection) {
            collections[name] = collection;
        },
    });

    return collections;
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('object-store files-plugin.js', ({ it }) => {
    it('registers both collections, in initialize() (DATA-5)', () => {
        assertEqual('initialize', Object.keys(plugin).join(','));

        const { File, FileContent } = initialize({ bucket: 'files', maxUploadBytes: 100 });

        assertEqual(true, File instanceof FileCollection);
        assertEqual(true, FileContent instanceof FileContentCollection);
    });

    // An index would have to be declared with defineIndexes(), and none is.
    it('declares no index', () => {
        assertEqual(false, Object.hasOwn(FileCollection, 'INDEXES'));
    });

    it('fails the boot when the bucket is not declared, and names the config path', () => {
        for (const bucket of [ 'uploads', '', undefined, 'toString' ]) {
            const error = catchError(() => initialize({ bucket, maxUploadBytes: 100 }));

            assertMatches('FILES.bucket', error?.message);
            assertMatches('OBJECT_STORE.buckets', error.message);
        }
    });

    it('fails the boot when the limit is not a positive integer, and names the config path', () => {
        for (const maxUploadBytes of [ 0, -1, 1.5, '100', undefined ]) {
            assertMatches('FILES.maxUploadBytes', catchError(() => initialize({ bucket: 'files', maxUploadBytes }))?.message);
        }

        assertMatches('FILES', catchError(() => initialize(undefined))?.message);
    });
});
