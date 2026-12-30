// Files through its transaction scripts and its public handler, over the real
// collections: doc-store's engine in memory, and the object store in a
// temporary directory.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import DocumentStore from '../../../../../plugins/doc-store/lib/document-store/document-store.js';
import DocumentStoreEngine from '../../../../../plugins/doc-store/adapters/node/lib/document-store-engine.js';
import ObjectStore from '../../../../../plugins/object-store/adapters/node/lib/object-store.js';
import { initialize } from '../../../../../plugins/object-store/files-plugin.js';
import {
    FileActionForm,
    FileMetadataForm,
    UploadFileForm,
    createFile,
    deleteFile,
    getFile,
    listFiles,
    publishFile,
    replaceFile,
    unpublishFile,
    updateFileMetadata,
} from '../../../../../plugins/object-store/files-mod.js';
import { getPublicFile } from '../../../../../plugins/object-store/lib/files/request-handlers/file-content.js';
import ServerResponse from '../../../../../kixx/http-router/server-response.js';
import Logger from '../../../../../kixx/logger/logger.js';


// Runs a test with a context whose collections files-plugin.js registered.
async function useFiles(fn) {
    const logger = new Logger({ name: 'Test', level: 'NONE' });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kixx-files-'));
    const engine = new DocumentStoreEngine({ logger, path: ':memory:' });
    const documentStore = new DocumentStore({ logger });
    const objectStore = new ObjectStore({ logger, path: root, buckets: { files: {} } });
    const collections = new Map();

    documentStore.initialize({ engine });

    const context = {
        logger,
        config: { env: { FILES: { bucket: 'files', maxUploadBytes: 100 }, OBJECT_STORE: { buckets: { files: {} } } } },
        getService: (name) => ({ DocumentStore: documentStore, ObjectStore: objectStore }[name]),
        registerCollection: (name, collection) => collections.set(name, collection),
        getCollection: (name) => collections.get(name),
    };

    initialize(context);

    try {
        await fn(context, objectStore);
    } finally {
        objectStore.close();
        engine.close();
        await fsp.rm(root, { recursive: true, force: true });
    }
}

// An upload as a request brings it: a stream, with its declared length.
function makeUpload(filename, text) {
    return new UploadFileForm({
        filename,
        contentLength: text.length,
        body: new Blob([ text ]).stream(),
        maxUploadBytes: 100,
    });
}

async function fetchFile(context, fileId, headers) {
    const response = await getPublicFile(context, {
        headers: new Headers(headers),
        isHeadRequest: () => false,
        pathnameParams: { fileId },
    }, new ServerResponse('id'));

    return {
        status: response.status,
        headers: response.headers,
        text: response.body === null ? null : await new Response(response.body).text(),
    };
}

async function listStoredKeys(context, objectStore) {
    const { objects } = await objectStore.list(context, 'files');
    return objects.map(({ key }) => key).join(',');
}


describe('Files', ({ it }) => {
    it('takes a file through all eight scripts, and serves it only while it is published (DATA-5)', async () => {
        await useFiles(async (context, objectStore) => {
            const { id } = await createFile(context, makeUpload('report.txt', 'first'));
            const action = new FileActionForm({ fileId: id });

            const created = await getFile(context, id);
            assertEqual(false, created.isPublished);
            assertEqual(null, created.title);
            assertEqual('report.txt', created.content.filename);
            assertEqual(5, created.content.length);
            assertEqual(created.content.key, await listStoredKeys(context, objectStore));
            assertEqual(id, (await listFiles(context)).items.map((file) => file.id).join(','));
            assertEqual(404, (await fetchFile(context, id)).status);

            await updateFileMetadata(context, id, new FileMetadataForm({ title: ' Report ', description: '' }));
            const updated = await getFile(context, id);
            assertEqual('Report', updated.title);
            assertEqual(null, updated.description);

            await publishFile(context, action);
            const first = await fetchFile(context, id);
            assertEqual(200, first.status);
            assertEqual('first', first.text);
            assertEqual('text/plain; charset=utf-8', first.headers.get('content-type'));
            assertEqual('5', first.headers.get('content-length'));
            assertEqual('public, no-cache', first.headers.get('cache-control'));
            assertEqual('nosniff', first.headers.get('x-content-type-options'));
            assertEqual(`"${ created.content.generation }"`, first.headers.get('etag'));

            const notModified = await fetchFile(context, id, { 'if-none-match': first.headers.get('etag') });
            assertEqual(304, notModified.status);
            assertEqual(null, notModified.text);

            await replaceFile(context, id, makeUpload('report.txt', 'second'));
            const second = await fetchFile(context, id, { 'if-none-match': first.headers.get('etag') });
            assertEqual(200, second.status, 'the old etag no longer matches');
            assertEqual('second', second.text);

            const replaced = await getFile(context, id);
            assertEqual('Report', replaced.title);
            assertEqual(replaced.content.key, await listStoredKeys(context, objectStore), 'the old content is gone');

            await unpublishFile(context, action);
            assertEqual(404, (await fetchFile(context, id)).status);

            await deleteFile(context, action);
            assertEqual(null, await getFile(context, id));
            assertEqual('', await listStoredKeys(context, objectStore));
        });
    });

    // The router decodes the id, so a client can send any character.
    it('answers 404 to an id that is not a UUID, without asking a store (DATA-5)', async () => {
        await useFiles(async (context) => {
            for (const fileId of [ '\u0001', 'a\nb', 'x'.repeat(5000), 'report.txt' ]) {
                const response = await fetchFile(context, fileId);

                assertEqual(404, response.status);
                assertEqual('no-store', response.headers.get('cache-control'));
            }
        });
    });

    it('refuses to delete a published file', async () => {
        await useFiles(async (context) => {
            const { id } = await createFile(context, makeUpload('report.txt', 'first'));
            const action = new FileActionForm({ fileId: id });
            await publishFile(context, action);

            let error;
            try {
                await deleteFile(context, action);
            } catch (cause) {
                error = cause;
            }

            assertEqual('PublishedFileDeleteConflict', error?.code);
            assertEqual('first', (await fetchFile(context, id)).text);
        });
    });

    it('lists files newest first, 25 to a page', async () => {
        await useFiles(async (context) => {
            const sortKeys = [];

            for (let i = 0; i < 27; i += 1) {
                const { id, originalUploadedAt } = await createFile(context, makeUpload(`${ i }.txt`, 'text'));
                sortKeys.push(`${ originalUploadedAt }:${ id }`);
            }

            const first = await listFiles(context);
            const second = await listFiles(context, first.cursor);
            const listed = [ ...first.items, ...second.items ].map((file) => `${ file.originalUploadedAt }:${ file.id }`);

            assertEqual(25, first.items.length);
            assertEqual(sortKeys.sort().reverse().join('\n'), listed.join('\n'));
        });
    });
});
