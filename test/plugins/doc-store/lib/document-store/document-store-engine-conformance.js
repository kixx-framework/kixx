import { assert, assertEqual } from '../../../../../kixx/assertions/mod.js';
import DocumentStore from '../../../../../plugins/doc-store/lib/document-store/document-store.js';
import { bytesToBase64Url, base64UrlToBytes } from '../../../../../kixx/utils/base64url.js';


/**
 * @typedef {import('../../../../../plugins/doc-store/lib/document-store/document-store-engine-interface.js').DocumentStoreEngineInterface} DocumentStoreEngineInterface
 */

/**
 * @typedef {Object} EngineSubject
 * @property {DocumentStoreEngineInterface} engine - The engine under test
 * @property {Object} context - The context to pass as each call's first argument
 * @property {Object} logger - A quiet logger for a DocumentStore facade built over the engine
 * @property {function(string, string, string): Promise<void>} setCreatedAt - Pins a
 *   document's `created_at` (type, id, ISO timestamp), which the engine assigns itself
 * @property {function(): Promise<string[]>} listIndexNames - Names of the indexes on the documents table
 * @property {function(): void} close - Releases the engine and its database
 */

/**
 * @callback MakeEngine
 * @param {Object} [options]
 * @param {Object[]|null} [options.indexDefinitions=[]] - Passed to `engine.setIndexDefinitions()`.
 *   `null` leaves the engine unconfigured, so a DocumentStore facade can configure it.
 * @returns {Promise<EngineSubject>}
 */

/**
 * The shared document store engine contract suite, run against every engine
 * adapter, and through the engine the DocumentStore facade's paging.
 *
 * It covers only what the port promises on every platform. What an engine
 * hands to its database, schema upgrades, and the wording of its error
 * messages belong in the engine's own test file. Every test uses a document
 * type of its own, so the suite also works over storage that outlives it.
 *
 * Before you change it, read the rules for suites that also run on a real
 * platform in `test/README.md`, under "Shared Conformance Suites".
 *
 * @param {Function} describe - Nested `describe` handle from the enclosing block
 * @param {MakeEngine} makeEngine - Builds the engine under test. Called once per test.
 */
export default function documentStoreEngineConformance(describe, makeEngine) {

    const T1 = '2026-01-01T00:00:00.001Z';
    const T2 = '2026-01-01T00:00:00.002Z';
    const T3 = '2026-01-01T00:00:00.003Z';
    const T4 = '2026-01-01T00:00:00.004Z';

    describe('contract: documents', ({ it }) => {
        it('round-trips a document through put and get, and resolves null for a missing one', async () => {
            const subject = await makeEngine();
            const type = makeType();
            try {
                const stored = await subject.engine.put(subject.context, { type, id: 'n1', sortKey: 'rank:1', title: 'Hello' });
                const loaded = await subject.engine.get(subject.context, type, 'n1');

                assertEqual(1, stored.version);
                assertEqual(type, loaded.type);
                assertEqual('n1', loaded.id);
                assertEqual('rank:1', loaded.sortKey);
                assertEqual(1, loaded.version);
                assertEqual(stored.createdAt, loaded.createdAt);
                assertEqual('Hello', loaded.doc.title);
                assertEqual(false, Object.hasOwn(loaded.doc, 'type'), 'type is not stored in doc');
                assertEqual(null, await subject.engine.get(subject.context, type, 'missing'));
            } finally {
                subject.close();
            }
        });

        it('rejects create for an existing document, and update with a stale version', async () => {
            const subject = await makeEngine();
            const type = makeType();
            try {
                await subject.engine.create(subject.context, { type, id: 'n1', title: 'One' });

                const exists = await catchRejection(subject.engine.create(subject.context, { type, id: 'n1', title: 'Two' }));
                assertEqual('DocumentAlreadyExistsError', exists?.name);

                const updated = await subject.engine.update(subject.context, { type, id: 'n1', title: 'Three' }, 1);
                assertEqual(2, updated.version);
                assertEqual('Three', updated.doc.title);

                const stale = await catchRejection(subject.engine.update(subject.context, { type, id: 'n1', title: 'Four' }, 1));
                assertEqual('VersionConflictError', stale?.name);
            } finally {
                subject.close();
            }
        });

        it('deletes a document and reports whether one was deleted', async () => {
            const subject = await makeEngine();
            const type = makeType();
            try {
                await subject.engine.put(subject.context, { type, id: 'n1' });

                assertEqual(true, await subject.engine.delete(subject.context, type, 'n1'));
                assertEqual(null, await subject.engine.get(subject.context, type, 'n1'));
                assertEqual(false, await subject.engine.delete(subject.context, type, 'n1'));
            } finally {
                subject.close();
            }
        });

        it('rejects a write that breaks a unique index', async () => {
            const subject = await makeEngine({ indexDefinitions: [ { name: 'conformance_email', jsonPath: '$.email', unique: true } ] });
            const type = makeType();
            try {
                await subject.engine.put(subject.context, { type, id: 'u1', email: 'a@example.com' });

                const error = await catchRejection(subject.engine.put(subject.context, { type, id: 'u2', email: 'a@example.com' }));
                assertEqual('DocumentUniqueIndexViolationError', error?.name);
            } finally {
                subject.close();
            }
        });
    });

    describe('contract: default indexes', ({ it }) => {
        it('creates idx_type_sort_key and idx_type_created_at on first use', async () => {
            const subject = await makeEngine();
            try {
                await subject.engine.put(subject.context, { type: makeType(), id: 'a' });

                const names = await subject.listIndexNames();
                assert(names.includes('idx_type_sort_key'), 'idx_type_sort_key exists');
                assert(names.includes('idx_type_created_at'), 'idx_type_created_at exists');
            } finally {
                subject.close();
            }
        });
    });

    describe('contract: orderBy createdAt', ({ it }) => {
        it('orders by created_at, not sort_key, in both directions', async () => {
            const subject = await makeEngine();
            const type = makeType();
            try {
                await seed(subject, type, [
                    { id: 'a', sortKey: 's3', createdAt: T1 },
                    { id: 'b', sortKey: 's2', createdAt: T2 },
                    { id: 'c', sortKey: 's1', createdAt: T3 },
                ]);

                const ascending = await subject.engine.scan(subject.context, type, { orderBy: 'createdAt' });
                assertEqual('a,b,c', ascending.records.map(({ id }) => id).join(','));
                assertEqual('s3,s2,s1', ascending.records.map(({ sortKey }) => sortKey).join(','));
                assertEqual([ T1, T2, T3 ].join(','), ascending.records.map(({ createdAt }) => createdAt).join(','));
                assertEqual(null, ascending.cursor);

                assertEqual('c,b,a', (await scanIds(subject, type, { orderBy: 'createdAt', descending: true })).join(','));

                // sort_key order is the reverse, which proves the column switch.
                assertEqual('c,b,a', (await scanIds(subject, type, { orderBy: 'sortKey' })).join(','));
            } finally {
                subject.close();
            }
        });

        it('applies equalTo and range bounds to created_at', async () => {
            const subject = await makeEngine();
            const type = makeType();
            try {
                await seed(subject, type, [
                    { id: 'r1', sortKey: 'z', createdAt: T1 },
                    { id: 'r2', sortKey: 'y', createdAt: T2 },
                    { id: 'r3', sortKey: 'x', createdAt: T3 },
                    { id: 'r4', sortKey: 'w', createdAt: T4 },
                ]);

                const cases = [
                    [ { equalTo: T2 }, 'r2' ],
                    [ { greaterThan: T2 }, 'r3,r4' ],
                    [ { greaterThanOrEqualTo: T2 }, 'r2,r3,r4' ],
                    [ { lessThan: T3 }, 'r1,r2' ],
                    [ { lessThanOrEqualTo: T3 }, 'r1,r2,r3' ],
                    [ { greaterThanOrEqualTo: T2, lessThan: T4 }, 'r2,r3' ],
                    [ { greaterThan: T1, lessThanOrEqualTo: T3 }, 'r2,r3' ],
                ];

                for (const [ range, expected ] of cases) {
                    const ids = await scanIds(subject, type, Object.assign({ orderBy: 'createdAt' }, range));
                    assertEqual(expected, ids.join(','), JSON.stringify(range));
                }
            } finally {
                subject.close();
            }
        });

        it('pages through tied created_at values by (created_at, id)', async () => {
            const subject = await makeEngine();
            const type = makeType();
            try {
                await seed(subject, type, [
                    { id: 'p4', sortKey: 'a', createdAt: T2 },
                    { id: 'p1', sortKey: 'e', createdAt: T1 },
                    { id: 'p5', sortKey: 'b', createdAt: T3 },
                    { id: 'p2', sortKey: 'd', createdAt: T2 },
                    { id: 'p3', sortKey: 'c', createdAt: T2 },
                ]);

                assertEqual('p1,p2,p3,p4,p5', (await scanAllIds(subject, type, { orderBy: 'createdAt', limit: 2 })).join(','));
                assertEqual('p5,p4,p3,p2,p1', (await scanAllIds(subject, type, { orderBy: 'createdAt', descending: true, limit: 2 })).join(','));
            } finally {
                subject.close();
            }
        });
    });

    describe('contract: default ordering', ({ it }) => {
        it('orders by sort_key when orderBy is omitted, NULL sort keys first', async () => {
            const subject = await makeEngine();
            const type = makeType();
            try {
                // created_at runs opposite to sort_key so a wrong column would show.
                await seed(subject, type, [
                    { id: 'b', sortKey: 'k2', createdAt: T1 },
                    { id: 'n2', createdAt: T2 },
                    { id: 'a', sortKey: 'k1', createdAt: T3 },
                    { id: 'c', sortKey: 'k3', createdAt: T1 },
                    { id: 'n1', createdAt: T4 },
                ]);

                const omitted = await scanIds(subject, type, {});
                assertEqual('n1,n2,a,b,c', omitted.join(','));
                assertEqual(omitted.join(','), (await scanIds(subject, type, { orderBy: 'sortKey' })).join(','));
                assertEqual('c,b,a,n2,n1', (await scanIds(subject, type, { descending: true })).join(','));
                assertEqual('n1,n2,a,b,c', (await scanAllIds(subject, type, { limit: 2 })).join(','));
                assertEqual('c,b,a,n2,n1', (await scanAllIds(subject, type, { descending: true, limit: 2 })).join(','));
            } finally {
                subject.close();
            }
        });
    });

    describe('contract: engine defense', ({ it }) => {
        it('rejects unknown orderBy values and keeps working', async () => {
            const subject = await makeEngine();
            const type = makeType();
            try {
                await subject.engine.put(subject.context, { type, id: 'a', sortKey: 'k1' });

                for (const orderBy of [ 'updated_at', 'created_at; DROP TABLE documents' ]) {
                    const error = await catchRejection(subject.engine.scan(subject.context, type, { orderBy }));

                    assert(error, `expected rejection for ${ orderBy }`);
                    assertEqual('AssertionError', error.name);
                }

                assertEqual('a', (await scanIds(subject, type, {})).join(','));
            } finally {
                subject.close();
            }
        });
    });

    describe('contract: DocumentStore paging', ({ it }) => {
        it('pages tied rows by createdAt with public cursors', async () => {
            const subject = await makeEngine({ indexDefinitions: null });
            const type = makeType();
            try {
                const store = makeStore(subject);
                // The facade configures the engine on its first operation.
                assertEqual(null, await store.get(subject.context, type, 'none'));
                await seed(subject, type, [
                    { id: 'p3', sortKey: 'a', createdAt: T2 },
                    { id: 'p1', sortKey: 'd', createdAt: T1 },
                    { id: 'p4', sortKey: 'b', createdAt: T3 },
                    { id: 'p2', sortKey: 'c', createdAt: T2 },
                ]);

                for (const descending of [ false, true ]) {
                    const { ids, pages } = await pageAll((cursor) => {
                        return store.scan(subject.context, type, { orderBy: 'createdAt', descending, limit: 2, cursor });
                    });

                    assertEqual(descending ? 'p4,p3,p2,p1' : 'p1,p2,p3,p4', ids.join(','));
                    assertEqual(2, pages);
                }
            } finally {
                subject.close();
            }
        });

        it('pages every row once through scan() and query(), a null index value included', async () => {
            const subject = await makeEngine({ indexDefinitions: null });
            const type = makeType();
            try {
                const store = makeStore(subject, [ { name: 'conformance_rank', jsonPath: '$.rank' } ]);
                const docs = [
                    { id: 'd1', sortKey: 'k1', rank: 'b' },
                    { id: 'd2', sortKey: 'k2' },
                    { id: 'd3', rank: 'a' },
                    { id: 'd4', sortKey: 'k4', rank: 'b' },
                    { id: 'd5', sortKey: 'k5', rank: 'c' },
                ];
                for (const doc of docs) {
                    await store.put(subject.context, Object.assign({ type }, doc));
                }

                for (const descending of [ false, true ]) {
                    const scanned = await pageAll((cursor) => store.scan(subject.context, type, { descending, limit: 2, cursor }));
                    assertEqual(descending ? 'd5,d4,d2,d1,d3' : 'd3,d1,d2,d4,d5', scanned.ids.join(','));

                    const queried = await pageAll((cursor) => {
                        return store.query(subject.context, type, { index: 'conformance_rank', descending, limit: 1, cursor });
                    });
                    assertEqual(descending ? 'd5,d4,d1,d3,d2' : 'd2,d3,d1,d4,d5', queried.ids.join(','));
                    assertEqual(5, queried.pages);
                }
            } finally {
                subject.close();
            }
        });

        it('returns only rows of the request\'s query for a hand-made cursor with another key or id', async () => {
            const subject = await makeEngine({ indexDefinitions: null });
            const type = makeType();
            const otherType = makeType();
            try {
                const store = makeStore(subject, [ { name: 'conformance_rank', jsonPath: '$.rank' } ]);
                for (const id of [ 'a', 'b', 'c', 'd' ]) {
                    await store.put(subject.context, { type, id, sortKey: `k-${ id }`, rank: id });
                }
                await store.put(subject.context, { type: otherType, id: 'z', sortKey: 'k-z', rank: 'z' });

                const range = { greaterThanOrEqualTo: 'k-b', lessThan: 'k-d' };
                const page = await store.scan(subject.context, type, Object.assign({ limit: 1 }, range));
                const issued = JSON.parse(new TextDecoder().decode(base64UrlToBytes(page.cursor)));

                for (const [ key, id ] of [ [ null, 'a' ], [ '', 'a' ], [ 'k-a', 'a' ], [ 0, 'z' ], [ 'k-￿', 'z' ] ]) {
                    const cursor = encodeCursor({ scope: issued.scope, key, id });
                    const result = await store.scan(subject.context, type, Object.assign({ limit: 10, cursor }, range));

                    for (const record of result.records) {
                        assertEqual(type, record.type, `cursor ${ JSON.stringify([ key, id ]) }`);
                        assert(record.sortKey >= 'k-b' && record.sortKey < 'k-d', `${ record.sortKey } is in range`);
                    }
                }

                const queryScope = { method: 'query', type, descending: false, range: [ [ 'equalTo', 'b' ] ], index: 'conformance_rank' };
                const forged = encodeCursor({ scope: queryScope, key: null, id: 'a' });
                const queried = await store.query(subject.context, type, { index: 'conformance_rank', equalTo: 'b', cursor: forged });

                for (const record of queried.records) {
                    assertEqual('b', record.doc.rank);
                }
            } finally {
                subject.close();
            }
        });
    });

    // Unique per test, so storage that outlives the test keeps tests apart.
    function makeType() {
        return `Conformance${ crypto.randomUUID().replace(/-/g, '') }`;
    }

    function makeStore(subject, indexes) {
        const store = new DocumentStore({ logger: subject.logger });
        store.defineIndexes(indexes ?? []);
        store.initialize({ engine: subject.engine });
        return store;
    }

    // Puts each row, then pins created_at, since the engine assigns it.
    async function seed(subject, type, rows) {
        for (const row of rows) {
            const doc = { type, id: row.id, title: row.id };
            if (row.sortKey !== undefined) {
                doc.sortKey = row.sortKey;
            }
            await subject.engine.put(subject.context, doc);
        }

        for (const row of rows) {
            if (row.createdAt) {
                await subject.setCreatedAt(type, row.id, row.createdAt);
            }
        }
    }

    async function scanIds(subject, type, options) {
        const { records } = await subject.engine.scan(subject.context, type, options);
        return records.map(({ id }) => id);
    }

    // Walks every page through engine continuations.
    async function scanAllIds(subject, type, options) {
        const { ids } = await pageAll((cursor) => {
            return subject.engine.scan(subject.context, type, Object.assign({}, options, { cursor }));
        });
        return ids;
    }

    async function pageAll(fetchPage) {
        const ids = [];
        let cursor;

        for (let pages = 1; pages <= 20; pages += 1) {
            const result = await fetchPage(cursor);
            ids.push(...result.records.map(({ id }) => id));

            if (result.cursor === null) {
                return { ids, pages };
            }
            cursor = result.cursor;
        }

        throw new Error('paging did not end within 20 pages');
    }
}

function encodeCursor(payload) {
    return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
}

async function catchRejection(promise) {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    return null;
}
