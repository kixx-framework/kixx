import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import { createFakeDurableObjectNamespace } from '../../fakes/durable-object.js';
import { createFakeKVNamespace } from '../../fakes/workers-kv.js';
import { createFakeD1Database } from '../../fakes/d1-database.js';
import ContentAddressableIndexStoreCore from '../../../kixx/adapters/cloudflare/content-store/lib/content-addressable-index-store-core.js';
import KeyValueStore from '../../../kixx/adapters/cloudflare/key-value-store/lib/key-value-store.js';
import DocStoreDatabase from '../../../plugins/doc-store/adapters/cloudflare/lib/doc-store-database.js';
import { initialize } from '../../../test-app/integration-probe/adapters/cloudflare/plugin.js';
import { PROBE_DOC_STORE_INDEXES } from '../../../test-app/integration-probe/lib/doc-store-indexes.js';
import Logger from '../../../kixx/logger/logger.js';
import { PROBE_SUITES } from '../../../test-app/probe/probe-suites.js';
import { createPortFactories } from '../../../test-app/integration-probe/adapters/cloudflare/lib/port-factories.js';


// What core's manifest gives a Worker's content store by default.
const CONTENT_STORE_CONFIG = {
    blobReadCacheTtlSeconds: 86400,
    indexCacheTtlSeconds: 10,
    kvNamespace: { bindingName: 'CA_STORE_KV_STORE' },
    durableObject: { bindingName: 'CA_STORE_DURABLE_OBJECT' },
};


// A request context over fakes of the four bindings, with a clock the
// injected wait moves: Workers KV, and the fake, take one write per second
// to a key.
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

    const services = { KeyValueStore: keyValueStore, DocStoreDatabase: new DocStoreDatabase() };

    const context = {
        // As boot leaves the app's logger: it takes no new child, so a
        // factory can't hand it to a store it builds during a request.
        logger: new Logger({ name: 'Test', level: 'NONE' }).finalize(),
        config: { env: { CONTENT_STORE: CONTENT_STORE_CONFIG, DOCUMENT_STORE: { bindingName: 'DOCUMENT_STORE' } } },
        env: {
            DOCUMENT_STORE: documentStoreBinding,
            KEY_VALUE_STORE: keyValueNamespace,
            CA_STORE_KV_STORE: contentNamespace,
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
        },
        createId: () => `id-${ ids += 1 }`,
    });

    return { context, portFactories, waits, keyValueNamespace, contentNamespace, durableObjectNames, d1, d1Calls };
}


// The four port suites, run through the factories the test app's probe
// hands them on Cloudflare, over fakes. They first run on Cloudflare at M1.
describe('integration-probe: Cloudflare port factories', ({ describe, it }) => {
    const target = makeTarget();

    it('has a factory builder for each port suite, and no other', () => {
        assertEqual(
            'content-store,doc-store-database,doc-store-engine,key-value-store,logger-writer,server-request',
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

    for (const name of [ 'key-value-store', 'content-store', 'doc-store-engine', 'doc-store-database', 'logger-writer', 'server-request' ]) {
        describe(name, ({ describe }) => {
            PROBE_SUITES[name](describe, target.portFactories[name](target.context));
        });
    }

    // A block's own tests run before its child blocks, so what the suites
    // did is checked in a block after them.
    describe('after the suites', ({ it }) => {
        it('waits out the one write a second Workers KV allows a key', () => {
            assert(target.waits.length > 0, 'expected the key/value suite to wait after a write');
            assertEqual('1100', [ ...new Set(target.waits) ].join(','));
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
