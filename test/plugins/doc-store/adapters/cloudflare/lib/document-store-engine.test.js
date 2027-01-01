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

    // Each can hold an email address, or any other value a plugin indexes.
    describe('log entries', ({ it }) => {
        it('hold no compared value and no cursor of a query or a scan', async () => {
            const entries = [];
            const logger = new Logger({
                name: 'Test',
                level: 'DEBUG',
                writer: { write: (...args) => entries.push(args) },
            });
            const d1 = createFakeD1Database();
            const engine = new DocumentStoreEngine({ logger });
            engine.setIndexDefinitions([ { name: 'by_email', jsonPath: '$.email' } ]);
            const context = { ...makeContext(d1), logger };

            try {
                for (const range of [
                    { equalTo: 'private-value' },
                    { greaterThan: 'private-value', lessThan: 'private-value-2' },
                    { greaterThanOrEqualTo: 'private-value', lessThanOrEqualTo: 'private-value-2' },
                ]) {
                    const options = { descending: true, limit: 7, cursor: { key: 'private-value', id: 'n1' }, ...range };

                    // eslint-disable-next-line no-await-in-loop
                    await engine.query(context, 'Note', { index: 'by_email', ...options });
                    // eslint-disable-next-line no-await-in-loop
                    await engine.scan(context, 'Note', { orderBy: 'sortKey', ...options });
                }
            } finally {
                d1.close();
            }

            const logged = JSON.stringify(entries);

            assertMatches('trace document-store-engine-query', logged);
            assertMatches('trace document-store-engine-scan', logged);
            assertMatches('"index":"by_email","descending":true,"limit":7', logged);
            assertMatches('"orderBy":"sortKey","descending":true,"limit":7', logged);
            assertEqual(-1, logged.indexOf('private-value'));
        });
    });

    documentStoreEngineConformance(describe, makeConformanceEngine);
});
