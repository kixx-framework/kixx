import { describe } from 'kixx-test';
import {
    assert,
    assertEqual,
    assertMatches,
    isString,
} from '../../../lib/vendor/kixx-assert/mod.js';

import { compareContent, storeContent } from '../../../lib/publishing/publish-content.js';


describe('publishing/publish-content', ({ describe }) => {

    describe('compareContent()', ({ it }) => {
        it('reports which entries the server stores and which it lacks, with one status read', async () => {
            const stored = makeResource('StaticAsset', 'same.css', 'same-hash');
            const missing = makeResource('StaticAsset', 'new.css', 'new-hash', 'new body');
            const client = makeClient({ storedIds: [ stored.hash ] });

            const diff = await compareContent({
                client,
                compilation: makeCompilation([ stored, missing ]),
                limits: makeLimits(),
            });

            assertEqual(2, diff.total);
            assertEqual(1, diff.matched);
            assertEqual(1, diff.uploaded);
            assertEqual(
                JSON.stringify([ { type: 'StaticAsset', pathname: 'new.css', hash: 'new-hash', size: 8 } ]),
                JSON.stringify(diff.uploadedResources),
            );
            assert(diff.pending[0] === missing, 'keeps the compiler\'s object for the upload');

            assertEqual(1, client.statusChecks.length);
            assertEqual('same-hash,new-hash', client.statusChecks[0].objectIds.join(','));
            assertEqual(100, client.statusChecks[0].limits.maxObjectStatusIds);
            assertEqual(0, client.uploads.length);
            assertEqual(0, client.releases.length);
        });

        it('counts two entries that share one object as two', async () => {
            const client = makeClient();

            const diff = await compareContent({
                client,
                compilation: makeCompilation([
                    makeResource('StaticAsset', 'a.css', 'shared-hash'),
                    makeResource('StaticAsset', 'b.css', 'shared-hash'),
                    makeResource('StaticAsset', 'c.css', 'other-hash'),
                ]),
                limits: makeLimits(),
            });

            assertEqual(3, diff.total);
            assertEqual(0, diff.matched);
            assertEqual(3, diff.uploaded);
            assertEqual('a.css,b.css,c.css', diff.uploadedResources.map(({ pathname }) => pathname).join(','));
        });

        it('refuses a Release with more entries than the server takes, before any request', async () => {
            const client = makeClient();

            const caught = await catchAsyncError(() => compareContent({
                client,
                compilation: makeCompilation([
                    makeResource('StaticAsset', 'a.css', 'a-hash'),
                    makeResource('StaticAsset', 'b.css', 'b-hash'),
                    makeResource('StaticAsset', 'c.css', 'c-hash'),
                ]),
                limits: makeLimits({ maxManifestEntries: 2 }),
            }));

            assertEqual('UsageError', caught?.name);
            assertEqual('UsageError', caught.code);
            assertEqual(
                'The content compiles to 3 objects, and the server takes at most 2 in one Release.\nNothing was published.',
                caught.message,
            );
            assertEqual(0, client.statusChecks.length);
        });

        it('refuses every oversized object, stored or not, before any request', async () => {
            const resources = [
                makeResource('StaticAsset', 'small.css', 'small-hash', 'ok'),
                makeResource('StaticAsset', 'large-a.css', 'large-a-hash', 'éé'),
                makeResource('StaticAsset', 'large-b.css', 'large-b-hash', 'ééé'),
            ];
            resources[1].sourceFiles = [ 'static-assets/large-a.css' ];
            resources[2].sourceFiles = [ 'public/large-b.css', 'public/large-b.part.css' ];

            const client = makeClient({ storedIds: [ 'large-a-hash' ] });

            const caught = await catchAsyncError(() => compareContent({
                client,
                compilation: makeCompilation(resources),
                limits: makeLimits({ maxObjectBytes: 3 }),
            }));

            assertEqual('UsageError', caught?.name);
            assertEqual([
                'Content objects exceed the server limit of 3 bytes:',
                '- StaticAsset "large-a.css": 4 bytes; sources: static-assets/large-a.css',
                '- StaticAsset "large-b.css": 6 bytes; sources: public/large-b.css, public/large-b.part.css',
                'Nothing was published.',
            ].join('\n'), caught.message);
            assertEqual(0, client.statusChecks.length);
        });

        it('requires the client, the compilation, and every limit', async () => {
            const client = makeClient();
            const args = { client, compilation: makeCompilation([]), limits: makeLimits() };

            for (const name of [ 'client', 'compilation', 'limits' ]) {
                const caught = await catchAsyncError(() => compareContent({ ...args, [name]: undefined }));

                assertEqual('AssertionError', caught?.name, name);
            }

            for (const name of [ 'maxObjectBytes', 'maxObjectStatusIds', 'maxManifestEntries' ]) {
                const caught = await catchAsyncError(() => {
                    return compareContent({ ...args, limits: makeLimits({ [name]: undefined }) });
                });

                assertEqual('AssertionError', caught?.name, name);
                assertMatches(`limits.${ name }`, caught.message);
            }

            assertEqual(0, client.statusChecks.length);
        });

        it('lets the client\'s error through as it is', async () => {
            const failure = new Error('status failed');
            const client = makeClient();

            client.getObjectStatus = async () => {
                throw failure;
            };

            const caught = await catchAsyncError(() => compareContent({
                client,
                compilation: makeCompilation([ makeResource('StaticAsset', 'a.css', 'a-hash') ]),
                limits: makeLimits(),
            }));

            assert(caught === failure, 'the same error');
        });
    });

    describe('storeContent()', ({ it }) => {
        it('creates the Release without an upload when the server stores every object', async () => {
            const objects = makeAllObjectTypes();
            const client = makeClient({ storedIds: objects.map(({ hash }) => hash) });
            const compilation = makeCompilation(objects);
            const provenance = { sourceRevision: 'revision', client: 'kixx-dev', intendedForBuildId: 'build-1' };

            const release = await store(client, compilation, { provenance });

            assertEqual(0, client.uploads.length);
            assertEqual(1, client.releases.length);

            // The manifest is the compiler's, sent as it is.
            assert(client.releases[0].manifest === compilation.release.manifest, 'sends release.manifest');
            assert(client.releases[0].provenance === provenance, 'sends the provenance');
            assertEqual('release-1', release.releaseId);
            assertEqual(objects.length, release.objectCount);
        });

        it('uploads only missing objects, with the bytes the serializer returns', async () => {
            const matched = makeResource('StaticAsset', 'same.css', 'same-hash', 'same');
            const structured = makeResource('PageMetadata', '/', 'metadata-hash', { z: 2, a: 1 });
            const client = makeClient({ storedIds: [ matched.hash ] });
            const serialized = [];

            await store(client, makeCompilation([ matched, structured ]), {
                serializeContentObject(object) {
                    serialized.push(object);
                    return `bytes of ${ object.hash }`;
                },
            });

            assertEqual(1, serialized.length);
            assert(serialized[0] === structured, 'serializes the object itself');
            assertEqual(1, client.uploads.length);
            assertEqual('metadata-hash', client.uploads[0].objectId);
            assertEqual('bytes of metadata-hash', client.uploads[0].payload);
            assertEqual(26_214_400, client.uploads[0].limits.maxObjectBytes);
            assertEqual(1, client.releases.length);
        });

        it('uploads an object two entries share once', async () => {
            const client = makeClient();

            await store(client, makeCompilation([
                makeResource('StaticAsset', 'a.css', 'shared-hash'),
                makeResource('StaticAsset', 'b.css', 'shared-hash'),
                makeResource('StaticAsset', 'c.css', 'other-hash'),
            ]));

            assertEqual('shared-hash,other-hash', client.uploads.map(({ objectId }) => objectId).join(','));
        });

        it('waits for the uploads in flight, creates no Release, and throws the client\'s own error after a failure', async () => {
            const resources = [
                makeResource('StaticAsset', 'one.css', 'one-hash'),
                makeResource('StaticAsset', 'two.css', 'two-hash'),
            ];
            const client = makeClient({ failUploadId: 'one-hash', uploadDelay: 2 });

            const caught = await catchAsyncError(() => store(client, makeCompilation(resources)));

            assert(caught === client.uploadFailure, 'the client\'s error, not a wrapper');
            assertEqual(0, client.releases.length);
            assertEqual(0, client.activeUploads);
        });

        it('limits object upload concurrency to six requests', async () => {
            const resources = Array.from({ length: 17 }, (_value, index) => {
                return makeResource('StaticAsset', `asset-${ index }.css`, `hash-${ index }`);
            });
            const client = makeClient({ uploadDelay: 2 });

            await store(client, makeCompilation(resources));

            assertEqual(17, client.uploads.length);
            assertEqual(6, client.maxActiveUploads);
        });

        it('drops to one upload at a time after the server reports an overload', async () => {
            const resources = Array.from({ length: 20 }, (_value, index) => {
                return makeResource('StaticAsset', `asset-${ index }.css`, `hash-${ index }`);
            });
            const client = makeClient({ uploadDelay: 2, overloadAfterFirstUpload: true });

            await store(client, makeCompilation(resources));

            const uploadedIds = client.uploads.map(({ objectId }) => objectId);
            assertEqual(20, uploadedIds.length);
            assertEqual(20, new Set(uploadedIds).size);
            assertEqual(6, client.maxActiveUploads);

            // Once the uploads in flight at the overload have drained, only one
            // upload is ever active.
            const drainedStarts = client.overloadedStarts.filter(({ preOverloadActive }) => preOverloadActive === 0);
            assert(drainedStarts.length >= 13, `expected at least 13 serial uploads, got ${ drainedStarts.length }`);
            for (const { active } of drainedStarts) {
                assertEqual(1, active);
            }

            assertEqual(1, client.releases.length);
        });

        it('uploads one at a time when the server is already overloaded', async () => {
            const resources = Array.from({ length: 10 }, (_value, index) => {
                return makeResource('StaticAsset', `asset-${ index }.css`, `hash-${ index }`);
            });
            const client = makeClient({ uploadDelay: 1, serverOverloaded: true });

            await store(client, makeCompilation(resources));

            assertEqual(10, client.uploads.length);
            assertEqual(1, client.maxActiveUploads);
        });

        it('stops at an upload failure after the drop', async () => {
            const resources = Array.from({ length: 5 }, (_value, index) => {
                return makeResource('StaticAsset', `asset-${ index }.css`, `hash-${ index }`);
            });
            const client = makeClient({ serverOverloaded: true, failUploadId: 'hash-2' });

            const caught = await catchAsyncError(() => store(client, makeCompilation(resources)));

            assert(caught === client.uploadFailure, 'the client\'s error');
            assertEqual(3, client.uploads.length);
            assertEqual(0, client.releases.length);
        });

        it('requires the compilation\'s Release, the diff, the serializer, and the limits', async () => {
            const client = makeClient();
            const compilation = makeCompilation([ makeResource('StaticAsset', 'a.css', 'a-hash') ]);
            const args = {
                client,
                compilation,
                diff: await compareContent({ client, compilation, limits: makeLimits() }),
                serializeContentObject: (object) => `bytes of ${ object.hash }`,
                limits: makeLimits(),
            };

            for (const name of [ 'client', 'compilation', 'diff', 'serializeContentObject', 'limits' ]) {
                const caught = await catchAsyncError(() => storeContent({ ...args, [name]: undefined }));

                assertEqual('AssertionError', caught?.name, name);
            }

            // A compilation with problems has no Release.
            const caught = await catchAsyncError(() => {
                return storeContent({ ...args, compilation: { ...compilation, release: null } });
            });

            assertEqual('AssertionError', caught?.name);
            assertEqual(0, client.uploads.length);
            assertEqual(0, client.releases.length);
        });
    });
});

// The two calls, as a publish makes them.
async function store(client, compilation, options) {
    const limits = makeLimits();
    const diff = await compareContent({ client, compilation, limits });

    return await storeContent({
        client,
        compilation,
        diff,
        serializeContentObject: (object) => `bytes of ${ object.hash }`,
        limits,
        ...options,
    });
}

// Shaped like what compileProjectContent() resolves. The manifest is opaque
// to the pipeline, so this one is not a real Release manifest.
function makeCompilation(objects) {
    return {
        objects,
        release: { manifest: { entries: objects.map(({ hash }) => hash) } },
        report: {
            problems: [],
            unmatchedFiles: [ 'templates/README.md' ],
        },
    };
}

function makeAllObjectTypes() {
    return [
        makeResource('StaticAsset', 'site.css', 'static-hash', 'body {}'),
        makeResource('GlobalTemplatePartials', '/', 'global-hash', []),
        makeResource('BaseTemplates', '/', 'base-hash', []),
        makeResource('PageMetadata', '/about', 'metadata-hash', {}),
        makeResource('PagePartials', '/about', 'partials-hash', []),
        makeResource('PageIncludes', '/about', 'includes-hash', {}),
        makeResource('PageTemplate', '/about/page.html', 'template-hash', '<main></main>'),
    ];
}

// A content object. The compiler supplies the size, in bytes.
function makeResource(type, pathname, hash, payload = 'payload') {
    return {
        type,
        pathname,
        payload,
        hash,
        size: isString(payload) ? new TextEncoder().encode(payload).byteLength : 1,
        sourceFiles: [],
    };
}

// The `limits` of a discovery document.
function makeLimits(overrides) {
    return {
        maxObjectBytes: 26_214_400,
        maxObjectStatusIds: 100,
        maxManifestEntries: 10_000,
        ...overrides,
    };
}

function makeClient(options) {
    const {
        storedIds = [],
        failUploadId = null,
        uploadDelay = 0,
        serverOverloaded,
        overloadAfterFirstUpload = false,
    } = options ?? {};

    return {
        storedIds: new Set(storedIds),
        statusChecks: [],
        uploads: [],
        releases: [],
        activeUploads: 0,
        maxActiveUploads: 0,
        uploadFailure: new Error(`Upload failed for ${ failUploadId }`),
        // Undefined by default, like a client without the getter.
        serverOverloaded,
        overloadedStarts: [],
        preOverloadActive: 0,
        async getObjectStatus(objectIds, limits) {
            this.statusChecks.push({ objectIds, limits });
            return objectIds
                .filter((objectId) => this.storedIds.has(objectId))
                .map((objectId) => ({ objectId, size: 1 }));
        },
        async uploadObject(objectId, payload, limits) {
            this.uploads.push({ objectId, payload, limits });
            const startedOverloaded = this.serverOverloaded === true;
            this.activeUploads += 1;
            this.maxActiveUploads = Math.max(this.maxActiveUploads, this.activeUploads);

            if (startedOverloaded) {
                this.overloadedStarts.push({
                    active: this.activeUploads,
                    preOverloadActive: this.preOverloadActive,
                });
            } else {
                this.preOverloadActive += 1;
            }

            await delay(uploadDelay);

            // Flip while the other first-wave uploads are still in flight.
            if (overloadAfterFirstUpload) {
                this.serverOverloaded = true;
            }

            this.activeUploads -= 1;
            if (!startedOverloaded) {
                this.preOverloadActive -= 1;
            }

            if (objectId === failUploadId) {
                throw this.uploadFailure;
            }

            return { objectId, size: 1, created: true };
        },
        async createRelease(manifest, provenance) {
            this.releases.push({ manifest, provenance });
            return {
                releaseId: `release-${ this.releases.length }`,
                objectCount: manifest.entries.length,
                totalBytes: 100,
                contractVersion: 2,
            };
        },
    };
}

async function delay(milliseconds) {
    await new Promise((resolve) => {
        setTimeout(resolve, milliseconds);
    });
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
