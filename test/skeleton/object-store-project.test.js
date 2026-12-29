// A project whose one plugin is object-store. It has no doc-store, so a
// module that imports it fails the boot here.
import fs from 'node:fs';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { createFakeR2Bucket } from '../fakes/r2-bucket.js';
import { assembleProject } from '../../tools/lib/assemble-project.js';
import {
    BUILD_ID,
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

    it('boots on the Node.js adapters, and stores and reads an object (DATA-2)', async () => {
        const { captured, project: capturing } = withCapturedContext(project);
        const dataDirectory = path.join(project.temporaryDirectory, 'data-directory');
        const app = await bootOnNode(capturing, { env: { DATA_DIRECTORY: dataDirectory } });

        try {
            assertEqual(200, (await fetch(`${ app.origin }/`)).status);
            assertEqual('text/plain: Hello', await storeAndRead(captured.appContext.createRequestContext({})));
            assertEqual(true, fs.existsSync(path.join(dataDirectory, 'data/object-store/files/notes/hello.txt')));
        } finally {
            await app.close();
        }
    }, { timeout: 10000 });

    it('boots as a Worker, and stores and reads an object (DATA-2)', async () => {
        const { captured, project: capturing } = withCapturedContext(project);
        const worker = bootOnCloudflare(capturing, {
            env: { FILES_BUCKET: createFakeR2Bucket(), MEDIA_BUCKET: createFakeR2Bucket(), ENVIRONMENT: 'production', BUILD_ID, DEPLOY_KEY_HASH },
        });

        await worker.fetch(`${ worker.origin }/`);

        assertEqual('text/plain: Hello', await storeAndRead(captured.appContext.createRequestContext(worker.env)));
    }, { timeout: 10000 });
});
