import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import { createFakeDurableObjectNamespace, fireFakeAlarm } from '../../fakes/durable-object.js';
import { createFakeKVNamespace } from '../../fakes/workers-kv.js';
import { createFakeD1Database } from '../../fakes/d1-database.js';
import { FakeFixedLengthStream, createFakeR2Bucket } from '../../fakes/r2-bucket.js';
import ContentAddressableIndexStoreCore from '../../../kixx/adapters/cloudflare/content-store/lib/content-addressable-index-store-core.js';
import KeyValueStore from '../../../kixx/adapters/cloudflare/key-value-store/lib/key-value-store.js';
import DocStoreDatabase from '../../../plugins/doc-store/adapters/cloudflare/lib/doc-store-database.js';
import JobQueue from '../../../plugins/job-queue/adapters/cloudflare/lib/job-queue.js';
import { JobQueueHost } from '../../../plugins/job-queue/adapters/cloudflare/lib/job-queue-host.js';
import JobQueueStoreCore from '../../../plugins/job-queue/adapters/cloudflare/lib/job-queue-store-core.js';
import ObjectStore from '../../../plugins/object-store/adapters/cloudflare/lib/object-store.js';
import { initialize } from '../../../test-app/integration-probe/adapters/cloudflare/plugin.js';
import { PROBE_DOC_STORE_INDEXES } from '../../../test-app/integration-probe/lib/doc-store-indexes.js';
import Logger from '../../../kixx/logger/logger.js';
import { PROBE_SUITES } from '../../../test-app/probe/probe-suites.js';
import { createPortFactories } from '../../../test-app/integration-probe/adapters/cloudflare/lib/port-factories.js';
import { createTickingClock } from '../../plugins/job-queue/helpers/conformance-queues.js';
import { loadProbeJobRegistry } from './probe-job-registry.js';


// What core's manifest gives a Worker's content store by default.
const CONTENT_STORE_CONFIG = {
    blobReadCacheTtlSeconds: 86400,
    indexCacheTtlSeconds: 10,
    kvNamespace: { bindingName: 'CA_STORE_KV_STORE' },
    durableObject: { bindingName: 'CA_STORE_DURABLE_OBJECT' },
};

// Loaded once: the jobs keep no state.
const JOB_REGISTRY = await loadProbeJobRegistry();

// What object-store's manifest gives a Worker by default.
const OBJECT_STORE_CONFIG = {
    buckets: { files: { bindingName: 'FILES_BUCKET' }, media: { bindingName: 'MEDIA_BUCKET' } },
};


// The app's queue over a fake namespace. `runDueJobs()` fires the alarm for as
// long as one is due.
function makeJobQueue(registry) {
    const now = createTickingClock();
    const host = new JobQueueHost();
    const objects = [];

    host.logger = new Logger({ name: 'Test', level: 'NONE' });
    host.config = {
        enabled: true,
        concurrency: 4,
        softDeadlineSeconds: 20,
        retention: { completedMaxAgeDays: 7, failedMaxAgeDays: 30 },
    };
    host.createContext = (env, job) => ({ env, job });

    const queue = new JobQueue({ host, bindingName: 'JOB_QUEUE_DURABLE_OBJECT', now });

    queue.setRegistry(registry);

    const namespace = createFakeDurableObjectNamespace((state) => {
        const object = new JobQueueStoreCore({ ctx: state, env: {}, host, now });

        objects.push({ state, object });
        return object;
    });

    async function runDueJobs() {
        for (const { state, object } of objects) {
            while (await fireFakeAlarm({ state, object, now: () => now().getTime() })) {
                // Another may be due at once.
            }
        }
    }

    return { queue, namespace, runDueJobs };
}

// A request context over fakes of the bindings, with a clock the
// injected wait moves: Workers KV and R2, and their fakes, take one write
// per second to a key.
function makeTarget() {
    const clock = { now: Date.now() };
    const waits = [];
    let ids = 0;

    const keyValueNamespace = createFakeKVNamespace({ now: () => clock.now });
    const contentNamespace = createFakeKVNamespace({ now: () => clock.now });
    const durableObjectNames = [];

    const durableObjectNamespace = createFakeDurableObjectNamespace((state) => {
        return new ContentAddressableIndexStoreCore({ ctx: state, env: {} });
    });

    const keyValueStore = new KeyValueStore();

    // One D1 database for every test, as the app's real one is. `prepares`
    // counts what was sent to it.
    const d1 = createFakeD1Database();
    const d1Calls = { prepares: 0 };
    const documentStoreBinding = {
        prepare(sql) {
            d1Calls.prepares += 1;
            return d1.prepare(sql);
        },
        batch: (statements) => d1.batch(statements),
    };

    const filesBucket = recordCalls(createFakeR2Bucket({ now: () => clock.now }));
    const mediaBucket = recordCalls(createFakeR2Bucket({ now: () => clock.now }));

    const jobs = makeJobQueue(JOB_REGISTRY);

    const services = {
        JobQueue: jobs.queue,
        KeyValueStore: keyValueStore,
        DocStoreDatabase: new DocStoreDatabase(),
        ObjectStore: new ObjectStore({
            logger: new Logger({ name: 'Test', level: 'NONE' }),
            FixedLengthStream: FakeFixedLengthStream,
        }),
    };

    const context = {
        // As boot leaves the app's logger: it takes no new child, so a
        // factory can't hand it to a store it builds during a request.
        logger: new Logger({ name: 'Test', level: 'NONE' }).finalize(),
        config: { env: { CONTENT_STORE: CONTENT_STORE_CONFIG, DOCUMENT_STORE: { bindingName: 'DOCUMENT_STORE' }, OBJECT_STORE: OBJECT_STORE_CONFIG } },
        env: {
            DOCUMENT_STORE: documentStoreBinding,
            KEY_VALUE_STORE: keyValueNamespace,
            CA_STORE_KV_STORE: contentNamespace,
            JOB_QUEUE_DURABLE_OBJECT: jobs.namespace,
            FILES_BUCKET: filesBucket.bucket,
            MEDIA_BUCKET: mediaBucket.bucket,
            CA_STORE_DURABLE_OBJECT: {
                getByName(name) {
                    durableObjectNames.push(name);
                    return durableObjectNamespace.getByName(name);
                },
            },
        },
        getService(name) {
            assert(Object.hasOwn(services, name), `unexpected service ${ name }`);
            return services[name];
        },
    };

    const portFactories = createPortFactories({
        async wait(milliseconds) {
            waits.push(milliseconds);
            clock.now += milliseconds;
            await jobs.runDueJobs();
        },
        createId: () => `id-${ ids += 1 }`,
    });

    return { context, portFactories, waits, keyValueNamespace, contentNamespace, durableObjectNames, d1, d1Calls, filesBucket, mediaBucket };
}

// An R2 bucket binding, and the names of the methods called on it.
function recordCalls(binding) {
    const calls = [];

    const bucket = Object.fromEntries(Object.entries(binding).map(([ name, method ]) => {
        return [ name, (...args) => {
            calls.push(name);
            return method(...args);
        } ];
    }));

    return { bucket, calls };
}


// The eight port suites, run through the factories the test app's probe
// hands them on Cloudflare, over fakes. They first run on Cloudflare at M1.
describe('integration-probe: Cloudflare port factories', ({ describe, it }) => {
    const target = makeTarget();

    it('has a factory builder for each port suite, and no other', () => {
        assertEqual(
            'content-store,doc-store-database,doc-store-engine,job-queue,key-value-store,logger-writer,object-store,server-request',
            Object.keys(target.portFactories).sort().join(','),
        );
    });

    it('touches no binding when a builder is called', () => {
        const fresh = makeTarget();

        for (const build of Object.values(fresh.portFactories)) {
            assertEqual('function', typeof build(fresh.context));
        }

        assertEqual(0, fresh.keyValueNamespace.calls.length);
        assertEqual(0, fresh.contentNamespace.calls.length);
        assertEqual(0, fresh.durableObjectNames.length);
        assertEqual(0, fresh.waits.length);
        assertEqual(0, fresh.d1Calls.prepares);
        assertEqual(0, fresh.filesBucket.calls.length);
    });

    it('refuses an engine an index the probe\'s set lacks, and names it', async () => {
        const fresh = makeTarget();
        const makeEngine = fresh.portFactories['doc-store-engine'](fresh.context);

        let error = null;

        try {
            await makeEngine({ indexDefinitions: [ { name: 'not_in_the_set', jsonPath: '$.x' } ] });
        } catch (caught) {
            error = caught;
        }

        assertEqual('AssertionError', error?.name);
        assertMatches('"not_in_the_set"', error.message);
        assertMatches('PROBE_DOC_STORE_INDEXES', error.message);
    });

    it('declares the probe\'s index set on the app\'s document store', () => {
        const declared = [];
        const context = {
            getService(name) {
                assertEqual('DocumentStore', name);
                return { defineIndexes: (indexes) => declared.push(indexes) };
            },
        };

        initialize(context);

        assertEqual(1, declared.length);
        assertEqual(JSON.stringify(PROBE_DOC_STORE_INDEXES), JSON.stringify(declared[0]));
    });

    for (const name of [ 'key-value-store', 'content-store', 'doc-store-engine', 'doc-store-database', 'job-queue', 'logger-writer', 'object-store', 'server-request' ]) {
        describe(name, ({ describe }) => {
            PROBE_SUITES[name](describe, target.portFactories[name](target.context));
        });
    }

    // A block's own tests run before its child blocks, so what the suites
    // did is checked in a block after them.
    describe('after the suites', ({ it }) => {
        it('waits out the one write a second Workers KV and R2 allow a key, and less between two looks at a job', () => {
            assert(target.waits.length > 0, 'expected the suites to wait after a write');
            assertEqual('200,1100', [ ...new Set(target.waits) ].sort((a, b) => a - b).join(','));
        });

        // SEC-5.
        it('runs the object store suite in the files bucket, and never in the media bucket', () => {
            assert(target.filesBucket.calls.includes('put'), 'expected the suite to write to the files bucket');
            assertEqual('', target.mediaBucket.calls.join(','));
        });

        it('gives each content store test a Durable Object of its own', () => {
            const names = new Set(target.durableObjectNames);

            assert(names.size > 1, 'expected one Durable Object per content store test');

            for (const name of names) {
                assert(/#probe-id-\d+$/.test(name), `unexpected Durable Object name ${ name }`);
            }
        });

        it('leaves the shared documents table with the column of every index in the probe\'s set', async () => {
            const { results } = await target.d1.prepare('PRAGMA table_xinfo(documents)').all();
            const keyColumns = results.map(({ name }) => name).filter((name) => name.startsWith('key_')).sort();

            assertEqual('key_conformance_email,key_conformance_rank', keyColumns.join(','));
        });

        it('leaves no table of the database suite behind', async () => {
            const { results } = await target.d1.prepare('SELECT name FROM sqlite_master WHERE type = \'table\' AND name LIKE \'conformance_%\'').all();

            assertEqual(0, results.length);
        });
    });
});
