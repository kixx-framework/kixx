// A project whose one plugin is object-store. It has no doc-store, so a
// module that imports it fails the boot here.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { createFakeR2Bucket } from '../fakes/r2-bucket.js';
import { JPEG, PNG } from '../plugins/object-store/lib/media/image-fixtures.js';
import { assembleProject } from '../../tools/lib/assemble-project.js';
import {
    BUILD_ID,
    DEPLOY_KEY,
    DEPLOY_KEY_HASH,
    assembleAndLoad,
    bootOnCloudflare,
    bootOnNode,
} from './assembled-project-boot.js';


// The project with an app that keeps the application context, so a test can
// use a service as the app's own code does.
function withCapturedContext(project) {
    const captured = {};

    const app = {
        ...project.app,
        initialize(context) {
            captured.appContext = context;
            return project.app.initialize(context);
        },
    };

    return { captured, project: { ...project, app } };
}

async function storeAndRead(context) {
    const store = context.getService('ObjectStore');

    await store.put(context, 'files', 'notes/hello.txt', 'Hello', { contentType: 'text/plain' });

    const object = await store.get(context, 'files', 'notes/hello.txt');

    return `${ object.contentType }: ${ await new Response(object.body).text() }`;
}

// Stores an image with the project's own uploadMedia(), as its code would, and
// asks the site for it.
async function uploadAndFetch(project, context, fetchPath) {
    const { uploadMedia } = await import(pathToFileURL(path.join(project.directory, 'plugins/object-store/mod.js')).href);
    const { path: pathname } = await uploadMedia(context, PNG);

    const response = await fetchPath(pathname);

    assertEqual(200, response.status);
    assertEqual('image/png', response.headers.get('content-type'));
    assertEqual('public, max-age=31536000, immutable', response.headers.get('cache-control'));
    assertEqual('nosniff', response.headers.get('x-content-type-options'));
    assertEqual(PNG.join(','), new Uint8Array(await response.arrayBuffer()).join(','));

    const notModified = await fetchPath(pathname, { headers: { 'if-none-match': response.headers.get('etag') } });
    assertEqual(304, notModified.status);

    const head = await fetchPath(pathname, { method: 'HEAD' });
    assertEqual(200, head.status);
    assertEqual(String(PNG.byteLength), head.headers.get('content-length'));

    assertEqual(404, (await fetchPath(pathname.replace('.png', '.jpg'))).status);
    assertEqual(404, (await fetchPath('/media/logo.png')).status);
}

// Files needs doc-store. Without it /files answers as any path the project
// doesn't serve. The Worker answers 503 there: it has no published pages.
async function assertNoFiles(status, fetchPath) {
    const describeAnswer = async (pathname) => {
        const response = await fetchPath(pathname);
        const text = await response.text();

        return `${ response.status } ${ response.headers.get('content-type') } ${ text.replaceAll(pathname, '') }`;
    };

    const answer = await describeAnswer('/files/anything');

    assertEqual(await describeAnswer('/nothing'), answer);
    assertEqual(true, answer.startsWith(`${ status } `), answer);
}

// Uploads an image over HTTP with the deploy key, and asks the site for it.
async function postAndFetch(app, fetchPath) {
    const post = (body, headers) => fetchPath('/admin-api/v1/media', { method: 'POST', body, headers });
    const authorization = `Bearer ${ DEPLOY_KEY }`;
    const length = { 'content-length': String(JPEG.byteLength) };

    for (const headers of [ length, { ...length, authorization: 'Bearer kxdk_wrong' } ]) {
        const refused = await post(JPEG, headers);
        assertEqual(401, refused.status);
        assertEqual('DeployKeyRequired', (await refused.json()).errors[0].code);
    }

    // The first answer also shows that no refused request stored the image.
    const created = await post(JPEG, { ...length, authorization, 'content-type': 'text/plain' });
    assertEqual(201, created.status);
    const { data } = await created.json();
    assertEqual('Media', data.type);
    assertEqual(`/media/${ data.id }`, data.attributes.path);

    const again = await post(JPEG, { ...length, authorization });
    assertEqual(200, again.status);
    assertEqual(data.attributes.path, (await again.json()).data.attributes.path);

    const served = await fetchPath(data.attributes.path);
    assertEqual('image/jpeg', served.headers.get('content-type'));
    assertEqual(JPEG.join(','), new Uint8Array(await served.arrayBuffer()).join(','));

    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    const notAllowed = await post(svg, { authorization, 'content-length': String(svg.length) });
    assertEqual(415, notAllowed.status);
    assertEqual('application/vnd.api+json; charset=utf-8', notAllowed.headers.get('content-type'));
    assertEqual('MediaTypeNotAllowed', (await notAllowed.json()).errors[0].code);

    const lines = app.logLines.join('\n');
    assertEqual(true, lines.includes(data.id), 'the upload is logged');
    assertEqual(false, lines.includes(DEPLOY_KEY), 'the deploy key is not');
}


describe('a project with only the object-store plugin', ({ before, after, it }) => {
    let project;

    // Copying the whole project takes longer than the default timeout on a
    // busy machine.
    before(async () => {
        project = await assembleAndLoad((targetDirectory) => {
            return assembleProject({ targetDirectory, name: 'my-site', plugins: [ 'object-store' ] });
        });
    }, { timeout: 20000 });

    after(() => project?.remove());

    it('holds no other plugin, and names both buckets (DATA-2, CF-1)', () => {
        assertEqual('object-store', fs.readdirSync(path.join(project.directory, 'plugins')).join(','));

        const { environments } = project.parseJsonc(project.readFile('cloudflare-config.jsonc'));

        assertEqual(
            JSON.stringify({ files: { bucketName: 'my-site-files' }, media: { bucketName: 'my-site-media' } }),
            JSON.stringify(environments.production.OBJECT_STORE.buckets),
        );
    });

    it('names no module of Files, which needs doc-store (DATA-5)', () => {
        for (const name of [ 'node-registry', 'cloudflare-registry', 'routes' ]) {
            const source = project.readFile(`${ name }.generated.js`);

            assertEqual(true, source.includes('/object-store/'), name);
            assertEqual(false, source.includes('/object-store/files-'), name);
        }
    });

    it('boots on the Node.js adapters, stores an object, and takes and serves media (DATA-2, DATA-3)', async () => {
        const { captured, project: capturing } = withCapturedContext(project);
        const dataDirectory = path.join(project.temporaryDirectory, 'data-directory');
        const app = await bootOnNode(capturing, { env: { DATA_DIRECTORY: dataDirectory, DEPLOY_KEY_HASH } });

        try {
            assertEqual(200, (await fetch(`${ app.origin }/`)).status);
            await assertNoFiles(404, (pathname) => fetch(`${ app.origin }${ pathname }`));
            assertEqual('text/plain: Hello', await storeAndRead(captured.appContext.createRequestContext({})));
            assertEqual(true, fs.existsSync(path.join(dataDirectory, 'data/object-store/files/notes/hello.txt')));

            await uploadAndFetch(project, captured.appContext.createRequestContext({}), (pathname, init) => fetch(`${ app.origin }${ pathname }`, init));
            await postAndFetch(app, (pathname, init) => fetch(`${ app.origin }${ pathname }`, init));
            assertEqual(2, fs.readdirSync(path.join(dataDirectory, 'data/media/media')).length);
        } finally {
            await app.close();
        }
    }, { timeout: 10000 });

    it('boots as a Worker, stores an object, and takes and serves media (DATA-2, DATA-3)', async () => {
        const { captured, project: capturing } = withCapturedContext(project);
        const worker = bootOnCloudflare(capturing, {
            env: { FILES_BUCKET: createFakeR2Bucket(), MEDIA_BUCKET: createFakeR2Bucket(), ENVIRONMENT: 'production', BUILD_ID, DEPLOY_KEY_HASH },
        });

        await worker.fetch(`${ worker.origin }/`);
        await assertNoFiles(503, (pathname) => worker.fetch(`${ worker.origin }${ pathname }`));

        assertEqual('text/plain: Hello', await storeAndRead(captured.appContext.createRequestContext(worker.env)));

        await uploadAndFetch(project, captured.appContext.createRequestContext(worker.env), (pathname, init) => worker.fetch(`${ worker.origin }${ pathname }`, init));
        await postAndFetch(worker, (pathname, init) => worker.fetch(`${ worker.origin }${ pathname }`, init));

        // A Request made here has no Content-Length unless it is given one.
        const noLength = await worker.fetch(`${ worker.origin }/admin-api/v1/media`, {
            method: 'POST',
            body: JPEG,
            headers: { authorization: `Bearer ${ DEPLOY_KEY }` },
        });
        assertEqual(411, noLength.status);
        assertEqual('LengthRequired', (await noLength.json()).errors[0].code);
    }, { timeout: 10000 });
});
