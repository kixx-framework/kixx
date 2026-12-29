import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import { register } from '../../../../../plugins/object-store/adapters/node/plugin.js';
import Logger from '../../../../../kixx/logger/logger.js';


// Registers the plugin with a config, as a boot does, and returns the service.
function registerStore(root, storeConfig) {
    const services = new Map();

    register({
        logger: new Logger({ name: 'Test', level: 'NONE' }),
        config: {
            env: { OBJECT_STORE: storeConfig },
            resolveFilepath: (filepath) => path.join(root, ...filepath.split('/')),
        },
        registerService: (name, service) => services.set(name, service),
    });

    return services.get('ObjectStore');
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function useDirectory(fn) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-object-store-'));

    try {
        await fn(root);
    } finally {
        await fsp.rm(root, { recursive: true, force: true });
    }
}

const DEFAULT_CONFIG = {
    path: 'data/object-store',
    buckets: { files: {}, media: { path: 'data/media' } },
};


describe('object-store Node.js adapter', ({ it }) => {
    it('keeps a bucket with its own path in a store of its own, and creates nothing at boot (DATA-3)', async () => {
        await useDirectory(async (root) => {
            const store = registerStore(root, DEFAULT_CONFIG);

            assertEqual(false, fs.existsSync(path.join(root, 'data')), 'a boot touches no directory');

            await store.put({}, 'files', 'a/b.txt', 'file');
            await store.put({}, 'media', 'c.png', 'media');

            const read = (name) => fs.readFileSync(path.join(root, 'data', name), 'utf8');
            assertEqual('file', read('object-store/files/a/b.txt'));
            assertEqual('media', read('media/media/c.png'));

            assertEqual('.manifest.sqlite,.tmp,files', fs.readdirSync(path.join(root, 'data/object-store')).filter((name) => !/-(shm|wal)$/.test(name)).sort().join(','));
            assertEqual('.manifest.sqlite,.tmp,media', fs.readdirSync(path.join(root, 'data/media')).filter((name) => !/-(shm|wal)$/.test(name)).sort().join(','));

            store.close();
        });
    });

    it('sends every operation to the store of its bucket', async () => {
        await useDirectory(async (root) => {
            const store = registerStore(root, DEFAULT_CONFIG);

            for (const bucket of [ 'files', 'media' ]) {
                await store.put({}, bucket, 'key', bucket, { contentType: 'text/plain' });

                const object = await store.get({}, bucket, 'key');
                assertEqual(bucket, await new Response(object.body).text());

                assertEqual('text/plain', (await store.head({}, bucket, 'key')).contentType);
                assertEqual('key', (await store.list({}, bucket, { prefix: 'k' })).objects.map(({ key }) => key).join(','));

                await store.delete({}, bucket, 'key');
                assertEqual(null, await store.head({}, bucket, 'key'));
            }

            store.close();
        });
    });

    it('uses an absolute path as it is, for the root and for a bucket (DATA-3)', async () => {
        await useDirectory(async (root) => {
            const store = registerStore(path.join(root, 'project'), {
                path: path.join(root, 'objects'),
                buckets: { files: {}, media: { path: path.join(root, 'shared') } },
            });

            await store.put({}, 'files', 'a', 'file');
            await store.put({}, 'media', 'b', 'media');

            assertEqual('objects,shared', fs.readdirSync(root).sort().join(','));
            assertEqual(true, fs.existsSync(path.join(root, 'shared/media/b')));

            store.close();
        });
    });

    it('takes a bucket the app\'s config adds (DATA-2)', async () => {
        await useDirectory(async (root) => {
            const store = registerStore(root, { ...DEFAULT_CONFIG, buckets: { ...DEFAULT_CONFIG.buckets, reports: {} } });

            await store.put({}, 'reports', 'a', 'report');
            assertEqual(true, fs.existsSync(path.join(root, 'data/object-store/reports/a')));

            store.close();
        });
    });

    it('refuses a bucket the config does not declare', async () => {
        await useDirectory(async (root) => {
            const store = registerStore(root, DEFAULT_CONFIG);
            const error = await catchAsyncError(() => store.put({}, 'other', 'a', 'x'));

            assertEqual('AssertionError', error?.name);
            assertMatches('bucket "other" is not configured', error.message);

            store.close();
        });
    });

    it('fails the boot for a bucket block or path it can\'t use, naming the config path', async () => {
        for (const [ block, message ] of [
            [ 'FILES', 'OBJECT_STORE.buckets.files must be an object' ],
            [ { path: '' }, 'OBJECT_STORE.buckets.files.path must be a non-empty string' ],
        ]) {
            const error = await catchAsyncError(() => registerStore('/nowhere', { path: 'data', buckets: { files: block } }));

            assertEqual('AssertionError', error?.name);
            assertMatches(message, error.message);
        }
    });

    it('closes every store, and may be closed twice', async () => {
        await useDirectory(async (root) => {
            const store = registerStore(root, DEFAULT_CONFIG);

            await store.put({}, 'files', 'a', 'x');
            await store.put({}, 'media', 'a', 'x');

            store.close();
            store.close();

            for (const bucket of [ 'files', 'media' ]) {
                const error = await catchAsyncError(() => store.head({}, bucket, 'a'));
                assertMatches('has been closed', error?.message);
            }
        });
    });
});
