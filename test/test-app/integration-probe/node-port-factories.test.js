import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy } from 'kixx-assert';

import KeyValueStore from '../../../kixx/adapters/node/key-value-store/lib/key-value-store.js';
import Logger from '../../../kixx/logger/logger.js';
import DocumentStoreEngine from '../../../plugins/doc-store/adapters/node/lib/document-store-engine.js';
import { register as registerObjectStore } from '../../../plugins/object-store/adapters/node/plugin.js';
import DocStoreDatabase from '../../../plugins/doc-store/adapters/node/lib/doc-store-database.js';
import JobQueue from '../../../plugins/job-queue/adapters/node/lib/job-queue.js';
import { PROBE_SUITES } from '../../../test-app/probe/probe-suites.js';
import { createPortFactories } from '../../../test-app/integration-probe/adapters/node/lib/port-factories.js';
import { createTickingClock } from '../../plugins/job-queue/helpers/conformance-queues.js';
import { loadProbeJobRegistry } from './probe-job-registry.js';


// What object-store's manifest gives a Node.js server by default.
const OBJECT_STORE_CONFIG = {
    path: 'data/object-store',
    buckets: { files: {}, media: { path: 'data/media' } },
};


// The eight port suites, run through the factories the test app's probe
// hands them on Node.js and Deno, over real SQLite in a temporary directory.
describe('integration-probe: Node.js port factories', ({ before, after, describe, it }) => {
    let dataDirectory;
    let keyValueStore;
    let appEngine;
    let context;
    let objectStore;
    let jobQueue;
    let ids = 0;

    const resolveFilepath = (relativePath) => path.join(dataDirectory, ...relativePath.split('/'));

    // The builders are called here as the probe calls them on a run request.
    // `context` is read when a factory runs, inside a test: it isn't set yet.
    const portFactories = createPortFactories({
        resolveFilepath,
        // Nothing starts the queue's loop here, so a pass stands in for it.
        wait: () => jobQueue.processDueJobs(),
        createId: () => `id-${ ids += 1 }`,
    });

    const lateContext = {
        get logger() {
            return context.logger;
        },
        getService: (name) => context.getService(name),
    };

    before(async () => {
        dataDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-integration-probe-'));

        const logger = new Logger({ name: 'Test', level: 'NONE' });

        keyValueStore = new KeyValueStore({ logger, path: path.join(dataDirectory, 'key-value-store.sqlite') });

        // As doc-store's Node.js adapter builds the app's two services.
        appEngine = new DocumentStoreEngine({ logger, path: path.join(dataDirectory, 'document-store.sqlite') });

        jobQueue = new JobQueue({
            logger,
            path: ':memory:',
            enabled: true,
            pollIntervalSeconds: 1,
            concurrency: 4,
            drainTimeoutSeconds: 8,
            retention: { completedMaxAgeDays: 7, failedMaxAgeDays: 30 },
            createContext: (job) => ({ job }),
            now: createTickingClock(),
        });
        jobQueue.setRegistry(await loadProbeJobRegistry());

        // As a server's first pass does, it reads the schedules.
        await jobQueue.processDueJobs();

        const services = {
            KeyValueStore: keyValueStore,
            DocStoreDatabase: new DocStoreDatabase({ engine: appEngine }),
            JobQueue: jobQueue,
        };

        // As object-store's Node.js adapter registers the app's service.
        registerObjectStore({
            logger,
            config: { env: { OBJECT_STORE: OBJECT_STORE_CONFIG }, resolveFilepath },
            registerService(name, service) {
                services[name] = service;
                objectStore = service;
            },
        });

        // As boot leaves the app's logger: it takes no new child, so a
        // factory can't hand it to a store it builds during a request.
        logger.finalize();

        context = {
            logger,
            getService(name) {
                assert(Object.hasOwn(services, name), `unexpected service ${ name }`);
                return services[name];
            },
        };
    });

    after(async () => {
        keyValueStore.close();
        appEngine.close();
        jobQueue.close();
        objectStore.close();
        await fsp.rm(dataDirectory, { recursive: true, force: true });
    });

    it('has a factory builder for each port suite, and no other', () => {
        assertEqual(
            'content-store,doc-store-database,doc-store-engine,job-queue,key-value-store,logger-writer,object-store,server-request',
            Object.keys(portFactories).sort().join(','),
        );
    });

    // A block's own tests run before its child blocks: no store exists yet.
    it('touches no storage when a builder is called', () => {
        for (const build of Object.values(portFactories)) {
            assertEqual('function', typeof build(lateContext));
        }

        assertEqual('', fs.readdirSync(dataDirectory).join(','));
    });

    for (const name of [ 'key-value-store', 'content-store', 'doc-store-engine', 'doc-store-database', 'job-queue', 'logger-writer', 'object-store', 'server-request' ]) {
        describe(name, ({ describe }) => {
            PROBE_SUITES[name](describe, portFactories[name](lateContext));
        });
    }

    // A block's own tests run before its child blocks, so what the suites
    // left behind is checked in a block after them.
    describe('after the suites', ({ it }) => {
        it('has built each content store in its own directory under the data directory', () => {
            const directory = path.join(dataDirectory, 'integration-probe', 'content-store');
            const names = fs.readdirSync(directory);

            assert(names.length > 1, 'expected one directory per content store test');
            assertFalsy(names.some((name) => !name.startsWith('id-')));
        });

        it('has built each document store engine over a database file of its own', () => {
            const names = fs.readdirSync(path.join(dataDirectory, 'integration-probe', 'doc-store'));

            assert(names.length > 1, 'expected one database file per engine test');
            assertFalsy(names.some((name) => !/^id-\d+\.sqlite/.test(name)));
        });

        // The media bucket is never written to (SEC-5).
        it('leaves the object store suite\'s objects in the files bucket, and touches no other', () => {
            const directory = path.join(dataDirectory, 'data', 'object-store', 'files', 'conformance');

            assert(fs.readdirSync(directory).length > 1, 'expected one directory per object store test');
            assertFalsy(fs.existsSync(path.join(dataDirectory, 'data', 'media')));
        });

        it('leaves no table of the database suite in the app\'s database', () => {
            const tables = appEngine.getConnection()
                .prepare('SELECT name FROM sqlite_master WHERE type = \'table\' AND name LIKE \'conformance%\'')
                .all();

            assertEqual(0, tables.length);
        });
    });
});
