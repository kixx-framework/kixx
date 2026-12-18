import { describe } from 'kixx-test';
import {
    assert,
    assertEqual,
    assertMatches,
} from 'kixx-assert';

import DocumentStoreEngine from '../../../../../../plugins/doc-store/adapters/cloudflare/lib/document-store-engine.js';
import Logger from '../../../../../../kixx/logger/logger.js';
import { createFakeD1Database } from '../../../../../fakes/d1-database.js';
import documentStoreEngineConformance from '../../../lib/document-store/document-store-engine-conformance.js';


function makeLogger() {
    return new Logger({ name: 'Test', level: 'NONE' });
}

// Counts prepare() calls on the fake, so a test can show the engine made none.
function makeCountingBinding(d1) {
    const binding = {
        prepareCount: 0,
        prepare(sql) {
            binding.prepareCount += 1;
            return d1.prepare(sql);
        },
        batch(statements) {
            return d1.batch(statements);
        },
    };
    return binding;
}

function makeContext(binding, bindingName = 'DOCUMENT_STORE') {
    return {
        logger: makeLogger(),
        env: { [bindingName]: binding },
        config: { env: { DOCUMENT_STORE: { bindingName } } },
    };
}

function makeFixture(options) {
    const { indexDefinitions = [] } = options ?? {};
    const d1 = createFakeD1Database();
    const binding = makeCountingBinding(d1);
    const engine = new DocumentStoreEngine({ logger: makeLogger() });

    if (indexDefinitions !== null) {
        engine.setIndexDefinitions(indexDefinitions);
    }

    return {
        engine,
        d1,
        binding,
        context: makeContext(binding),
        close() {
            engine.close();
            d1.close();
        },
    };
}

// Conformance factory: the suite reaches the fake only through these hooks.
async function makeConformanceEngine(options) {
    const { engine, d1, context, close } = makeFixture(options);

    return {
        engine,
        context,
        logger: makeLogger(),
        async setCreatedAt(type, id, createdAt) {
            await d1.prepare('UPDATE documents SET created_at = ? WHERE type = ? AND id = ?')
                .bind(createdAt, type, id)
                .run();
        },
        async listIndexNames() {
            const { results } = await d1.prepare('PRAGMA index_list(documents)').all();
            return results.map(({ name }) => name);
        },
        close,
    };
}

async function catchRejection(promise) {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    return null;
}

describe('Cloudflare DocumentStoreEngine', ({ describe }) => {

    describe('D1 binding', ({ it }) => {
        it('reads the binding named by DOCUMENT_STORE.bindingName on each call', async () => {
            const d1 = createFakeD1Database();
            const engine = new DocumentStoreEngine({ logger: makeLogger() });
            engine.setIndexDefinitions([]);
            try {
                const context = makeContext(d1, 'MY_DOCUMENTS');

                await engine.put(context, { type: 'Note', id: 'n1', title: 'Hello' });
                const record = await engine.get(context, 'Note', 'n1');

                assertEqual('Hello', record.doc.title);
            } finally {
                engine.close();
                d1.close();
            }
        });

        it('rejects a call when the binding name is missing or not bound', async () => {
            const engine = new DocumentStoreEngine({ logger: makeLogger() });
            engine.setIndexDefinitions([]);

            const missingName = await catchRejection(engine.get({ logger: makeLogger(), env: {}, config: { env: {} } }, 'Note', 'n1'));
            assertEqual('AssertionError', missingName?.name);
            assertMatches('DOCUMENT_STORE.bindingName', missingName.message);

            const unbound = await catchRejection(engine.get(makeContext(undefined), 'Note', 'n1'));
            assertEqual('AssertionError', unbound?.name);
            assertMatches('is not bound', unbound.message);
        });
    });

    describe('scan()', ({ it }) => {
        it('rejects an unknown orderBy before any D1 call', async () => {
            const { engine, context, binding, close } = makeFixture();
            try {
                const error = await catchRejection(engine.scan(context, 'Note', { orderBy: 'updatedAt' }));

                assert(error, 'expected a rejection');
                assertEqual('AssertionError', error.name);
                assertMatches('options.orderBy must be "sortKey" or "createdAt"', error.message);
                assertEqual(0, binding.prepareCount);
            } finally {
                close();
            }
        });
    });

    documentStoreEngineConformance(describe, makeConformanceEngine);
});
