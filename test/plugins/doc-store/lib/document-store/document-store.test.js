import { describe, MockTracker } from 'kixx-test';
import {
    assert,
    assertEqual,
    assertMatches,
    assertUndefined,
} from 'kixx-assert';

import DocumentStore, {
    MAX_SORT_KEY_CHAR,
    sortKeyPrefixRange,
} from '../../../../../plugins/doc-store/lib/document-store/document-store.js';
import Logger from '../../../../../kixx/logger/logger.js';
import { base64UrlToBytes, bytesToBase64Url } from '../../../../../kixx/utils/base64url.js';


const RANGE_OPTION_KEYS = [
    'equalTo',
    'greaterThan',
    'greaterThanOrEqualTo',
    'lessThan',
    'lessThanOrEqualTo',
];
const INDEXES = [
    { name: 'by_email', jsonPath: '$.email', unique: true },
    { name: 'by_name', jsonPath: '$.name' },
];


function makeLogger() {
    return new Logger({ name: 'Test', level: 'NONE' });
}

function makeEngine(tracker, implementations) {
    implementations = implementations ?? {};

    return {
        setIndexDefinitions: tracker.fn(implementations.setIndexDefinitions),
        query: tracker.fn(implementations.query ?? (async () => {
            return { records: [], cursor: null };
        })),
        scan: tracker.fn(implementations.scan ?? (async () => {
            return { records: [], cursor: null };
        })),
        get: tracker.fn(implementations.get ?? (async () => null)),
        create: tracker.fn(implementations.create ?? (async (_context, doc) => doc)),
        put: tracker.fn(implementations.put ?? (async (_context, doc) => doc)),
        update: tracker.fn(implementations.update ?? (async () => ({}))),
        delete: tracker.fn(implementations.delete ?? (async () => false)),
        close: tracker.fn(implementations.close),
    };
}

function makeStore(args) {
    const {
        indexes = INDEXES,
        implementations,
    } = args ?? {};
    const tracker = new MockTracker();
    const engine = makeEngine(tracker, implementations);
    const store = new DocumentStore({ logger: makeLogger() });

    store.defineIndexes(indexes);
    store.initialize({ engine });

    return { store, engine, tracker };
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function assertAssertionError(error, message) {
    assert(error, 'expected an error to be thrown');
    assertEqual('AssertionError', error.name);
    assertMatches(message, error.message);
}

function decodeCursor(cursor) {
    return JSON.parse(new TextDecoder().decode(base64UrlToBytes(cursor)));
}

function decodeCursorScope(cursor) {
    return decodeCursor(cursor).scope;
}

function encodeText(text) {
    return bytesToBase64Url(new TextEncoder().encode(text));
}

function encodeJson(value) {
    return encodeText(JSON.stringify(value));
}

function assertInvalidCursorError(error) {
    assert(error, 'expected an error to be thrown');
    assertEqual('InvalidCursorError', error.name);
    assertEqual('InvalidCursorError', error.code);
    assertEqual(true, error.expected);
    assertEqual(400, error.httpStatusCode);
    assertEqual('Invalid document store cursor', error.message);
}


describe('DocumentStore', ({ describe }) => {

    describe('constructor', ({ it }) => {
        it('throws when logger is not provided', () => {
            const caught = catchError(() => new DocumentStore());
            assertAssertionError(caught, 'DocumentStore requires a logger');
        });

        it('creates a named child logger', () => {
            const names = [];
            const logger = {
                createChild(name) {
                    names.push(name);
                    return makeLogger();
                },
            };

            new DocumentStore({ logger });

            assertEqual(1, names.length);
            assertEqual('DocumentStore', names[0]);
        });
    });

    describe('initialize', ({ it }) => {
        it('rejects a missing engine', () => {
            for (const config of [ undefined, null, {} ]) {
                const store = new DocumentStore({ logger: makeLogger() });
                const caught = catchError(() => store.initialize(config));

                assertAssertionError(caught, 'requires a DocumentStoreEngine');
            }
        });

        it('rejects a second call', () => {
            const tracker = new MockTracker();
            const store = new DocumentStore({ logger: makeLogger() });
            store.initialize({ engine: makeEngine(tracker) });

            const caught = catchError(() => store.initialize({ engine: makeEngine(tracker) }));

            assertAssertionError(caught, 'must not be called more than once');
            tracker.reset();
        });

        it('configures nothing on the engine until the first operation', async () => {
            const tracker = new MockTracker();
            const engine = makeEngine(tracker);
            const store = new DocumentStore({ logger: makeLogger() });

            store.initialize({ engine });
            assertEqual(0, engine.setIndexDefinitions.mock.callCount());

            await store.get({}, 'Note', 'note-1');
            await store.get({}, 'Note', 'note-2');

            assertEqual(1, engine.setIndexDefinitions.mock.callCount());
            assertEqual(0, engine.setIndexDefinitions.mock.getCall(0).arguments[0].length);
            tracker.reset();
        });
    });

    describe('defineIndexes', ({ it }) => {
        it('hands indexes from every caller to the engine on the first operation', async () => {
            const tracker = new MockTracker();
            const engine = makeEngine(tracker);
            const store = new DocumentStore({ logger: makeLogger() });

            store.defineIndexes([ INDEXES[0] ]);
            store.initialize({ engine });
            store.defineIndexes([ INDEXES[1] ]);
            store.defineIndexes([]);
            assertEqual(0, engine.setIndexDefinitions.mock.callCount());

            await store.query({}, 'User', { index: 'by_name' });

            const configured = engine.setIndexDefinitions.mock.getCall(0).arguments[0];
            assertEqual(1, engine.setIndexDefinitions.mock.callCount());
            assertEqual(2, configured.length);
            assertEqual(INDEXES[0], configured[0]);
            assertEqual(INDEXES[1], configured[1]);
            tracker.reset();
        });

        it('normalizes boxed unique booleans', async () => {
            const { store, engine, tracker } = makeStore({
                indexes: [
                    { name: 'by_email', jsonPath: '$.email', unique: Object(true) },
                    { name: 'by_name', jsonPath: '$.name', unique: Object(false) },
                ],
            });

            await store.get({}, 'User', 'user-1');
            const configuredIndexes = engine.setIndexDefinitions.mock.getCall(0).arguments[0];

            assertEqual(true, configuredIndexes[0].unique);
            assertEqual(false, configuredIndexes[1].unique);
            tracker.reset();
        });

        it('rejects a value that is not an Array', () => {
            const store = new DocumentStore({ logger: makeLogger() });
            const caught = catchError(() => store.defineIndexes({ name: 'by_name', jsonPath: '$.name' }));

            assertAssertionError(caught, 'requires an Array of index definitions');
        });

        it('rejects invalid index definitions and adds none of the call', async () => {
            const cases = [
                {
                    index: { name: '', jsonPath: '$.value' },
                    message: 'name must be a non-empty string',
                },
                {
                    index: { name: 'a'.repeat(81), jsonPath: '$.value' },
                    message: 'must not be more than 80 characters',
                },
                {
                    index: { name: '1st_index', jsonPath: '$.value' },
                    message: 'must start with a letter from a-z',
                },
                {
                    index: { name: 'ByName', jsonPath: '$.value' },
                    message: 'must start with a letter from a-z',
                },
                {
                    index: { name: 'by-name', jsonPath: '$.value' },
                    message: 'may only contain characters',
                },
                {
                    index: { name: 'by_name', jsonPath: '' },
                    message: 'jsonPath must be a non-empty string',
                },
                {
                    index: { name: 'by_name', jsonPath: '$.' },
                    message: 'must start with "$." followed by at least one character',
                },
                {
                    index: { name: 'by_name', jsonPath: 'name' },
                    message: 'must start with "$." followed by at least one character',
                },
                {
                    index: { name: 'by_name', jsonPath: '$.name', unique: 'yes' },
                    message: 'unique must be a boolean when present',
                },
            ];

            for (const testCase of cases) {
                const tracker = new MockTracker();
                const engine = makeEngine(tracker);
                const store = new DocumentStore({ logger: makeLogger() });
                const caught = catchError(() => store.defineIndexes([
                    { name: 'valid_first', jsonPath: '$.first' },
                    testCase.index,
                ]));

                assertAssertionError(caught, testCase.message);

                store.initialize({ engine });
                await store.get({}, 'Note', 'note-1');
                assertEqual(0, engine.setIndexDefinitions.mock.getCall(0).arguments[0].length);
                tracker.reset();
            }
        });

        it('rejects a duplicate name within one call', () => {
            const store = new DocumentStore({ logger: makeLogger() });
            const caught = catchError(() => store.defineIndexes([
                { name: 'by_name', jsonPath: '$.name' },
                { name: 'by_name', jsonPath: '$.display_name' },
            ]));

            assertAssertionError(caught, 'index name "by_name" must be unique');
        });

        it('rejects a name another caller declared', () => {
            const store = new DocumentStore({ logger: makeLogger() });
            store.defineIndexes([ { name: 'by_name', jsonPath: '$.name' } ]);

            const caught = catchError(() => store.defineIndexes([
                { name: 'by_name', jsonPath: '$.display_name' },
            ]));

            assertAssertionError(caught, 'index name "by_name" must be unique');
        });

        it('rejects a call after the first operation', async () => {
            const { store, engine, tracker } = makeStore();
            await store.get({}, 'Note', 'note-1');

            const caught = catchError(() => store.defineIndexes([ { name: 'late', jsonPath: '$.late' } ]));

            assertAssertionError(caught, 'must be called before the first operation');
            assertEqual(1, engine.setIndexDefinitions.mock.callCount());
            tracker.reset();
        });

        it('fails the operation without calling the engine when the engine refuses the indexes', async () => {
            const { store, engine, tracker } = makeStore({
                implementations: {
                    setIndexDefinitions() {
                        throw new Error('engine configuration failed');
                    },
                },
            });

            const caught = await catchAsyncError(() => store.put({}, { type: 'Note', id: 'note-1' }));

            assertEqual('engine configuration failed', caught.message);
            assertEqual(0, engine.put.mock.callCount());
            tracker.reset();
        });
    });

    describe('initialization requirement', ({ it }) => {
        it('rejects every engine-backed operation before initialization', async () => {
            const store = new DocumentStore({ logger: makeLogger() });
            const operations = [
                () => store.put({}, { type: 'Note', id: '1' }),
                () => store.create({}, { type: 'Note', id: '1' }),
                () => store.update({}, { type: 'Note', id: '1' }, 1),
                () => store.get({}, 'Note', '1'),
                () => store.delete({}, 'Note', '1'),
                () => store.scan({}, 'Note'),
                () => store.query({}, 'Note', { index: 'by_name' }),
            ];

            for (const operation of operations) {
                const caught = await catchAsyncError(operation);

                assertAssertionError(caught, 'DocumentStore has not been initialized');
            }
        });
    });

    describe('put', ({ it }) => {
        it('passes the context and document through and returns the engine record', async () => {
            const context = { requestId: 'put-request' };
            const doc = { type: 'Note', id: 'note-1', sortKey: '', title: 'Hello' };
            const record = { ...doc, version: 1 };
            const { store, engine, tracker } = makeStore({
                implementations: {
                    put: async () => record,
                },
            });

            const result = await store.put(context, doc);

            assertEqual(record, result);
            assertEqual(1, engine.put.mock.callCount());
            assertEqual(context, engine.put.mock.getCall(0).arguments[0]);
            assertEqual(doc, engine.put.mock.getCall(0).arguments[1]);
            tracker.reset();
        });

        it('rejects invalid input without calling the engine', async () => {
            const validDoc = { type: 'Note', id: 'note-1' };
            const cases = [
                { context: null, doc: validDoc, message: 'requires a context object' },
                { context: {}, doc: null, message: 'requires a doc object' },
                { context: {}, doc: { id: 'note-1' }, message: 'doc.type must be a non-empty string' },
                { context: {}, doc: { type: 'Bad-Type', id: 'note-1' }, message: 'must match' },
                { context: {}, doc: { type: 'Note', id: '' }, message: 'doc.id must be a non-empty string' },
                { context: {}, doc: { type: 'Note', id: 'bad\nid' }, message: 'illegal control characters' },
                { context: {}, doc: { type: 'Note', id: 'note-1', sortKey: 42 }, message: 'sortKey must be a string' },
            ];

            for (const testCase of cases) {
                const { store, engine, tracker } = makeStore();
                const caught = await catchAsyncError(() => store.put(testCase.context, testCase.doc));

                assertAssertionError(caught, testCase.message);
                assertEqual(0, engine.put.mock.callCount());
                tracker.reset();
            }
        });

        it('preserves an error rejected by the engine', async () => {
            const engineError = new Error('put failed');
            const { store, tracker } = makeStore({
                implementations: {
                    put: async () => {
                        throw engineError;
                    },
                },
            });

            const caught = await catchAsyncError(() => store.put({}, { type: 'Note', id: 'note-1' }));

            assertEqual(engineError, caught);
            tracker.reset();
        });
    });

    describe('create', ({ it }) => {
        it('passes the context and document through and returns the engine record', async () => {
            const context = { requestId: 'create-request' };
            const doc = { type: 'Note', id: 'note-1', title: 'Hello' };
            const record = { ...doc, version: 1 };
            const { store, engine, tracker } = makeStore({
                implementations: {
                    create: async () => record,
                },
            });

            const result = await store.create(context, doc);

            assertEqual(record, result);
            assertEqual(context, engine.create.mock.getCall(0).arguments[0]);
            assertEqual(doc, engine.create.mock.getCall(0).arguments[1]);
            tracker.reset();
        });

        it('validates the document before calling the engine', async () => {
            const { store, engine, tracker } = makeStore();
            const caught = await catchAsyncError(() => store.create(
                {},
                { type: 'Note', id: 'note-1', sortKey: null },
            ));

            assertAssertionError(caught, 'sortKey must be a string');
            assertEqual(0, engine.create.mock.callCount());
            tracker.reset();
        });
    });

    describe('update', ({ it }) => {
        it('passes optimistic concurrency arguments and returns the complete engine record unchanged', async () => {
            const context = { requestId: 'update-request' };
            const doc = { type: 'Note', id: 'note-1', title: 'Updated' };
            const record = {
                type: 'Note',
                id: 'note-1',
                sortKey: null,
                version: 2,
                createdAt: '2026-07-17T11:00:00.000Z',
                updatedAt: '2026-07-17T12:00:00.000Z',
                doc: { title: 'Updated' },
            };
            const { store, engine, tracker } = makeStore({
                implementations: {
                    update: async () => record,
                },
            });

            const result = await store.update(context, doc, 1);

            assertEqual(record, result);
            assertEqual('Note', result.type);
            assertEqual('note-1', result.id);
            assertEqual(null, result.sortKey);
            assertEqual(context, engine.update.mock.getCall(0).arguments[0]);
            assertEqual(doc, engine.update.mock.getCall(0).arguments[1]);
            assertEqual(1, engine.update.mock.getCall(0).arguments[2]);
            tracker.reset();
        });

        it('requires a positive integer version before calling the engine', async () => {
            const invalidVersions = [ undefined, null, 0, -1, 1.5, '1' ];

            for (const version of invalidVersions) {
                const { store, engine, tracker } = makeStore();
                const caught = await catchAsyncError(() => store.update(
                    {},
                    { type: 'Note', id: 'note-1' },
                    version,
                ));

                assertAssertionError(caught, 'version must be an integer greater than zero');
                assertEqual(0, engine.update.mock.callCount());
                tracker.reset();
            }
        });

        it('applies the same document validation used by other write operations', async () => {
            const { store, engine, tracker } = makeStore();
            const caught = await catchAsyncError(() => store.update(
                {},
                { type: 'Note', id: 'bad\u0000id' },
                1,
            ));

            assertAssertionError(caught, 'illegal control characters');
            assertEqual(0, engine.update.mock.callCount());
            tracker.reset();
        });
    });

    describe('get', ({ it }) => {
        it('passes lookup arguments through and returns the engine result', async () => {
            const context = { requestId: 'get-request' };
            const record = { type: 'Note', id: 'note-1', version: 1 };
            const { store, engine, tracker } = makeStore({
                implementations: {
                    get: async () => record,
                },
            });

            const result = await store.get(context, 'Note', 'note-1');

            assertEqual(record, result);
            assertEqual(context, engine.get.mock.getCall(0).arguments[0]);
            assertEqual('Note', engine.get.mock.getCall(0).arguments[1]);
            assertEqual('note-1', engine.get.mock.getCall(0).arguments[2]);
            tracker.reset();
        });

        it('returns null when the engine reports no document', async () => {
            const { store, tracker } = makeStore();

            const result = await store.get({}, 'Note', 'missing');

            assertEqual(null, result);
            tracker.reset();
        });

        it('rejects invalid lookup arguments without calling the engine', async () => {
            const cases = [
                { context: null, type: 'Note', id: 'note-1', message: 'requires a context object' },
                { context: {}, type: '', id: 'note-1', message: 'type must be a non-empty string' },
                { context: {}, type: 'Bad-Type', id: 'note-1', message: 'must match' },
                { context: {}, type: 'Note', id: '', message: 'id must be a non-empty string' },
                { context: {}, type: 'Note', id: 'bad\tid', message: 'illegal control characters' },
            ];

            for (const testCase of cases) {
                const { store, engine, tracker } = makeStore();
                const caught = await catchAsyncError(() => store.get(
                    testCase.context,
                    testCase.type,
                    testCase.id,
                ));

                assertAssertionError(caught, testCase.message);
                assertEqual(0, engine.get.mock.callCount());
                tracker.reset();
            }
        });
    });

    describe('delete', ({ it }) => {
        it('passes an omitted version through to the engine', async () => {
            const context = { requestId: 'delete-request' };
            const { store, engine, tracker } = makeStore({
                implementations: {
                    delete: async () => true,
                },
            });

            const result = await store.delete(context, 'Note', 'note-1');

            assertEqual(true, result);
            assertEqual(context, engine.delete.mock.getCall(0).arguments[0]);
            assertEqual('Note', engine.delete.mock.getCall(0).arguments[1]);
            assertEqual('note-1', engine.delete.mock.getCall(0).arguments[2]);
            assertUndefined(engine.delete.mock.getCall(0).arguments[3]);
            tracker.reset();
        });

        it('passes a valid optimistic concurrency version through to the engine', async () => {
            const { store, engine, tracker } = makeStore({
                implementations: {
                    delete: async () => true,
                },
            });

            await store.delete({}, 'Note', 'note-1', 3);

            assertEqual(3, engine.delete.mock.getCall(0).arguments[3]);
            tracker.reset();
        });

        it('rejects invalid arguments without calling the engine', async () => {
            const cases = [
                { context: null, type: 'Note', id: 'note-1', version: undefined, message: 'requires a context object' },
                { context: {}, type: 'Bad-Type', id: 'note-1', version: undefined, message: 'must match' },
                { context: {}, type: 'Note', id: '', version: undefined, message: 'id must be a non-empty string' },
                { context: {}, type: 'Note', id: 'bad\rid', version: undefined, message: 'illegal control characters' },
                { context: {}, type: 'Note', id: 'note-1', version: 0, message: 'version must be an integer greater than zero' },
                { context: {}, type: 'Note', id: 'note-1', version: 2.5, message: 'version must be an integer greater than zero' },
            ];

            for (const testCase of cases) {
                const { store, engine, tracker } = makeStore();
                const caught = await catchAsyncError(() => store.delete(
                    testCase.context,
                    testCase.type,
                    testCase.id,
                    testCase.version,
                ));

                assertAssertionError(caught, testCase.message);
                assertEqual(0, engine.delete.mock.callCount());
                tracker.reset();
            }
        });
    });

    describe('scan', ({ it }) => {
        it('normalizes default pagination options and preserves a terminal engine result', async () => {
            const records = [ { type: 'Note', id: 'note-1' } ];
            const engineResult = { records, cursor: null };
            const context = { requestId: 'scan-request' };
            const { store, engine, tracker } = makeStore({
                implementations: {
                    scan: async () => engineResult,
                },
            });

            const result = await store.scan(context, 'Note');
            const options = engine.scan.mock.getCall(0).arguments[2];

            assertEqual(engineResult, result);
            assertEqual(context, engine.scan.mock.getCall(0).arguments[0]);
            assertEqual('Note', engine.scan.mock.getCall(0).arguments[1]);
            assertEqual('sortKey', options.orderBy);
            assertEqual(false, options.descending);
            assertEqual(100, options.limit);
            assertUndefined(options.cursor);
            assertUndefined(options.equalTo);
            assertUndefined(options.greaterThan);
            assertUndefined(options.greaterThanOrEqualTo);
            assertUndefined(options.lessThan);
            assertUndefined(options.lessThanOrEqualTo);
            tracker.reset();
        });

        it('passes pagination bounds and treats a non-boolean descending value as false', async () => {
            const { store, engine, tracker } = makeStore();

            await store.scan({}, 'Note', {
                descending: 'yes',
                limit: 25,
                equalTo: 'exact',
                greaterThan: 'a',
                greaterThanOrEqualTo: 'b',
                lessThan: 'z',
                lessThanOrEqualTo: 'y',
            });
            const options = engine.scan.mock.getCall(0).arguments[2];

            assertEqual(false, options.descending);
            assertEqual(25, options.limit);
            assertEqual('exact', options.equalTo);
            assertEqual('a', options.greaterThan);
            assertEqual('b', options.greaterThanOrEqualTo);
            assertEqual('z', options.lessThan);
            assertEqual('y', options.lessThanOrEqualTo);
            tracker.reset();
        });

        it('normalizes boxed descending booleans before calling the engine', async () => {
            const { store, engine, tracker } = makeStore();

            await store.scan({}, 'Note', { descending: Object(false) });
            await store.scan({}, 'Note', { descending: Object(true) });

            assertEqual(false, engine.scan.mock.getCall(0).arguments[2].descending);
            assertEqual(true, engine.scan.mock.getCall(1).arguments[2].descending);
            tracker.reset();
        });

        it('encodes an engine continuation and decodes it for the next page', async () => {
            const engineCursor = { key: '2026-07-17', id: 'note-1' };
            let callCount = 0;
            const { store, engine, tracker } = makeStore({
                implementations: {
                    scan: async () => {
                        callCount += 1;
                        if (callCount === 1) {
                            return { records: [ { id: 'note-1' } ], cursor: engineCursor };
                        }
                        return { records: [ { id: 'note-2' } ], cursor: null };
                    },
                },
            });

            const firstPage = await store.scan({}, 'Note', {
                descending: true,
                limit: 10,
                greaterThanOrEqualTo: '2026',
            });
            const secondPage = await store.scan({}, 'Note', {
                descending: true,
                limit: 5,
                greaterThanOrEqualTo: '2026',
                cursor: firstPage.cursor,
            });
            const secondOptions = engine.scan.mock.getCall(1).arguments[2];

            assertEqual('string', typeof firstPage.cursor);
            assertMatches(/^[A-Za-z0-9_-]+$/, firstPage.cursor);
            assertEqual(
                JSON.stringify({ key: '2026-07-17', id: 'note-1' }),
                JSON.stringify(secondOptions.cursor),
            );
            assertEqual(5, secondOptions.limit);
            assertEqual('note-2', secondPage.records[0].id);
            assertEqual(null, secondPage.cursor);
            tracker.reset();
        });

        it('is one unpadded base64url segment of { scope, key, id }', async () => {
            const { store, tracker } = makeStore({
                implementations: {
                    scan: async () => ({ records: [], cursor: { key: null, id: 'note-1', extra: 'dropped' } }),
                },
            });

            const page = await store.scan({}, 'Note', { greaterThan: 'a' });

            assertMatches(/^[A-Za-z0-9_-]+$/, page.cursor);
            assertEqual(
                JSON.stringify({
                    scope: { method: 'scan', type: 'Note', descending: false, range: [ [ 'greaterThan', 'a' ] ] },
                    key: null,
                    id: 'note-1',
                }),
                JSON.stringify(decodeCursor(page.cursor)),
            );
            tracker.reset();
        });

        it('rejects every malformed cursor with a 400 before calling the engine', async () => {
            const { store, engine, tracker } = makeStore({
                implementations: {
                    scan: async () => ({ records: [], cursor: { key: 'k', id: 'note-1' } }),
                },
            });
            const page = await store.scan({}, 'Note');
            const scope = decodeCursorScope(page.cursor);
            const cursors = [
                // Too long, even when otherwise valid.
                encodeJson({ scope, key: 'x'.repeat(2048), id: 'note-1' }),
                // Outside the base64url alphabet, padded, or a two-segment token.
                'not a cursor',
                `${ page.cursor }=`,
                `${ page.cursor }.extra`,
                page.cursor.replace(/[A-Za-z0-9_-]$/, '+'),
                // Not canonical base64url.
                'A',
                // Not UTF-8.
                bytesToBase64Url(new Uint8Array([ 0xff, 0xfe, 0x7b ])),
                // Not JSON.
                encodeText('{"scope":'),
                // Not a plain object with exactly scope, key, and id.
                encodeJson(null),
                encodeJson([ scope, 'k', 'note-1' ]),
                encodeJson('note-1'),
                encodeJson({ scope, key: 'k' }),
                encodeJson({ scope, id: 'note-1' }),
                encodeJson({ key: 'k', id: 'note-1' }),
                encodeJson({ scope, key: 'k', id: 'note-1', extra: true }),
                encodeText(`{"scope":${ JSON.stringify(scope) },"key":"k","id":"note-1","__proto__":{}}`),
                // A bad id.
                encodeJson({ scope, key: 'k', id: '' }),
                encodeJson({ scope, key: 'k', id: 7 }),
                encodeJson({ scope, key: 'k', id: null }),
                // A bad key.
                encodeJson({ scope, key: true, id: 'note-1' }),
                encodeJson({ scope, key: { sql: 'x' }, id: 'note-1' }),
                encodeJson({ scope, key: [ 'k' ], id: 'note-1' }),
                encodeText(`{"scope":${ JSON.stringify(scope) },"key":1e999,"id":"note-1"}`),
                // A scope that is not the request's.
                encodeJson({ scope: null, key: 'k', id: 'note-1' }),
                encodeJson({ scope: { ...scope, type: 'Other' }, key: 'k', id: 'note-1' }),
            ];

            for (const cursor of cursors) {
                const caught = await catchAsyncError(() => store.scan({}, 'Note', { cursor }));

                assertInvalidCursorError(caught);
            }

            assertEqual(1, engine.scan.mock.callCount());
            tracker.reset();
        });

        it('accepts a hand-made cursor and passes only its key and id to the engine', async () => {
            const { store, engine, tracker } = makeStore();
            const scope = { method: 'scan', type: 'Note', descending: false, range: [] };

            for (const key of [ 'k', 42, -1.5, null ]) {
                await store.scan({}, 'Note', { cursor: encodeJson({ scope, key, id: 'note-9' }) });
            }

            const passed = [ 0, 1, 2, 3 ].map((index) => {
                return JSON.stringify(engine.scan.mock.getCall(index).arguments[2].cursor);
            });
            assertEqual(
                [ 'k', 42, -1.5, null ].map((key) => JSON.stringify({ key, id: 'note-9' })).join('|'),
                passed.join('|'),
            );
            tracker.reset();
        });

        it('rejects a cursor replayed with a different scan scope but allows a new page limit', async () => {
            const { store, engine, tracker } = makeStore({
                implementations: {
                    scan: async () => {
                        return { records: [], cursor: { key: 'a', id: 'note-1' } };
                    },
                },
            });
            const page = await store.scan({}, 'Note', {
                descending: true,
                limit: 10,
                greaterThan: 'a',
            });
            const invalidOperations = [
                () => store.scan({}, 'OtherType', {
                    descending: true,
                    greaterThan: 'a',
                    cursor: page.cursor,
                }),
                () => store.scan({}, 'Note', {
                    descending: false,
                    greaterThan: 'a',
                    cursor: page.cursor,
                }),
                () => store.scan({}, 'Note', {
                    descending: true,
                    greaterThan: 'b',
                    cursor: page.cursor,
                }),
                () => store.query({}, 'Note', {
                    index: 'by_name',
                    descending: true,
                    greaterThan: 'a',
                    cursor: page.cursor,
                }),
            ];

            for (const operation of invalidOperations) {
                const caught = await catchAsyncError(operation);

                assertInvalidCursorError(caught);
            }

            await store.scan({}, 'Note', {
                descending: true,
                limit: 1,
                greaterThan: 'a',
                cursor: page.cursor,
            });

            assertEqual(2, engine.scan.mock.callCount());
            assertEqual(0, engine.query.mock.callCount());
            tracker.reset();
        });

        it('rejects non-string public cursors and invalid engine continuations', async () => {
            const invalidPublicCursors = [ '', {} ];

            for (const cursor of invalidPublicCursors) {
                const { store, engine, tracker } = makeStore();
                const caught = await catchAsyncError(() => store.scan({}, 'Note', { cursor }));

                assertAssertionError(caught, 'options.cursor must be a non-empty string');
                assertEqual(0, engine.scan.mock.callCount());
                tracker.reset();
            }

            const invalidEngineCursors = [
                undefined,
                [],
                'private-cursor',
                { id: 'note-1' },
                { key: 'k' },
                { key: 'k', id: '' },
                { key: true, id: 'note-1' },
                { key: Number.NaN, id: 'note-1' },
            ];

            for (const cursor of invalidEngineCursors) {
                const { store, tracker } = makeStore({
                    implementations: {
                        scan: async () => ({ records: [], cursor }),
                    },
                });
                const caught = await catchAsyncError(() => store.scan({}, 'Note'));

                assertAssertionError(caught, 'engine result cursor must be { key, id } or null');
                tracker.reset();
            }
        });

        it('treats a null cursor like an absent cursor and starts from the first page', async () => {
            const { store, engine, tracker } = makeStore();

            const result = await store.scan({}, 'Note', { cursor: null });
            const options = engine.scan.mock.getCall(0).arguments[2];

            assertEqual(1, engine.scan.mock.callCount());
            assertUndefined(options.cursor);
            assertEqual(null, result.cursor);
            tracker.reset();
        });

        it('normalizes orderBy and passes it to the engine', async () => {
            const { store, engine, tracker } = makeStore();

            await store.scan({}, 'Note', { orderBy: 'sortKey' });
            await store.scan({}, 'Note', { orderBy: 'createdAt' });
            await store.scan({}, 'Note', { orderBy: Object('createdAt') });

            assertEqual('sortKey', engine.scan.mock.getCall(0).arguments[2].orderBy);
            assertEqual('createdAt', engine.scan.mock.getCall(1).arguments[2].orderBy);
            assertEqual('string', typeof engine.scan.mock.getCall(2).arguments[2].orderBy);
            assertEqual('createdAt', engine.scan.mock.getCall(2).arguments[2].orderBy);
            tracker.reset();
        });

        it('rejects unknown orderBy values before calling the engine', async () => {
            const invalidValues = [ null, '', 'created_at', 'updatedAt', 1, {} ];

            for (const orderBy of invalidValues) {
                const { store, engine, tracker } = makeStore();
                const caught = await catchAsyncError(() => store.scan({}, 'Note', { orderBy }));

                assertAssertionError(caught, 'options.orderBy must be "sortKey" or "createdAt"');
                assertEqual(0, engine.scan.mock.callCount());
                tracker.reset();
            }
        });

        it('passes canonical ISO createdAt bounds through unchanged', async () => {
            const iso = '2026-10-08T12:00:00.000Z';

            for (const optionName of RANGE_OPTION_KEYS) {
                const { store, engine, tracker } = makeStore();

                await store.scan({}, 'Note', { orderBy: 'createdAt', [optionName]: iso });

                assertEqual(iso, engine.scan.mock.getCall(0).arguments[2][optionName]);
                tracker.reset();
            }
        });

        it('rejects non-canonical createdAt bounds before calling the engine', async () => {
            const iso = '2026-10-08T12:00:00.000Z';
            const invalidValues = [
                new Date(),
                new String(iso), // eslint-disable-line no-new-wrappers
                null,
                '2026-10-08',
                '2026-10-08T12:00:00Z',
                '2026-10-08T12:00:00.000+00:00',
                '2026-02-30T00:00:00.000Z',
                '2026-10-08T24:00:00.000Z',
                '+012026-10-08T12:00:00.000Z',
            ];

            for (const optionName of RANGE_OPTION_KEYS) {
                for (const value of invalidValues) {
                    const { store, engine, tracker } = makeStore();
                    const caught = await catchAsyncError(() => store.scan({}, 'Note', {
                        orderBy: 'createdAt',
                        [optionName]: value,
                    }));

                    assertAssertionError(
                        caught,
                        `options.${ optionName } must be a Date#toISOString() string when orderBy is "createdAt"`,
                    );
                    assertEqual(0, engine.scan.mock.callCount());
                    tracker.reset();
                }
            }
        });

        it('accepts non-ISO bounds under the default sortKey ordering', async () => {
            const { store, engine, tracker } = makeStore();

            await store.scan({}, 'Note', { greaterThan: 'a' });
            await store.scan({}, 'Note', { orderBy: 'sortKey', greaterThan: 'a' });

            assertEqual('a', engine.scan.mock.getCall(0).arguments[2].greaterThan);
            assertEqual('a', engine.scan.mock.getCall(1).arguments[2].greaterThan);
            tracker.reset();
        });

        it('binds a non-default orderBy into the cursor scope', async () => {
            const { store, engine, tracker } = makeStore({
                implementations: {
                    scan: async () => {
                        return { records: [], cursor: { key: '2026', id: 'note-1' } };
                    },
                },
            });

            const defaultPage = await store.scan({}, 'Note', {});
            const sortKeyPage = await store.scan({}, 'Note', { orderBy: 'sortKey' });
            const createdAtPage = await store.scan({}, 'Note', { orderBy: 'createdAt', limit: 10 });

            // Omitted and explicit sortKey orderings are interchangeable.
            await store.scan({}, 'Note', { orderBy: 'sortKey', cursor: defaultPage.cursor });
            await store.scan({}, 'Note', { cursor: sortKeyPage.cursor });

            // A createdAt cursor replays with a changed limit.
            await store.scan({}, 'Note', {
                orderBy: 'createdAt',
                limit: 3,
                cursor: createdAtPage.cursor,
            });

            const invalidOperations = [
                () => store.scan({}, 'Note', { cursor: createdAtPage.cursor }),
                () => store.scan({}, 'Note', { orderBy: 'sortKey', cursor: createdAtPage.cursor }),
                () => store.scan({}, 'Note', { orderBy: 'createdAt', cursor: defaultPage.cursor }),
                () => store.scan({}, 'Note', { orderBy: 'createdAt', cursor: sortKeyPage.cursor }),
            ];

            for (const operation of invalidOperations) {
                const caught = await catchAsyncError(operation);

                assertInvalidCursorError(caught);
            }

            assertEqual(6, engine.scan.mock.callCount());
            tracker.reset();
        });

        it('omits the default orderBy from the serialized cursor scope', async () => {
            const { store, tracker } = makeStore({
                implementations: {
                    scan: async () => {
                        return { records: [], cursor: { key: 'a', id: 'note-1' } };
                    },
                },
            });

            const defaultPage = await store.scan({}, 'Note', { greaterThan: 'a' });
            const sortKeyPage = await store.scan({}, 'Note', { orderBy: 'sortKey', greaterThan: 'a' });
            const createdAtPage = await store.scan({}, 'Note', { orderBy: 'createdAt' });
            const defaultScope = decodeCursorScope(defaultPage.cursor);

            assertEqual(
                JSON.stringify({ method: 'scan', type: 'Note', descending: false, range: [ [ 'greaterThan', 'a' ] ] }),
                JSON.stringify(defaultScope),
            );
            assertEqual(false, Object.hasOwn(defaultScope, 'orderBy'));
            assertEqual(JSON.stringify(defaultScope), JSON.stringify(decodeCursorScope(sortKeyPage.cursor)));
            assertEqual('createdAt', decodeCursorScope(createdAtPage.cursor).orderBy);
            tracker.reset();
        });

        it('rejects missing context, type, and invalid limits before calling the engine', async () => {
            const cases = [
                { context: null, type: 'Note', options: undefined, message: 'requires a context object' },
                { context: {}, type: '', options: undefined, message: 'requires a type string' },
                { context: {}, type: 'Note', options: { limit: 0 }, message: 'limit must be an integer greater than zero' },
                { context: {}, type: 'Note', options: { limit: 1.5 }, message: 'limit must be an integer greater than zero' },
            ];

            for (const testCase of cases) {
                const { store, engine, tracker } = makeStore();
                const caught = await catchAsyncError(() => store.scan(
                    testCase.context,
                    testCase.type,
                    testCase.options,
                ));

                assertAssertionError(caught, testCase.message);
                assertEqual(0, engine.scan.mock.callCount());
                tracker.reset();
            }
        });
    });

    describe('query', ({ it }) => {
        it('passes index and pagination options to the engine', async () => {
            const records = [ { type: 'User', id: 'user-1', key: 'a@example.com' } ];
            const engineResult = { records, cursor: null };
            const context = { requestId: 'query-request' };
            const { store, engine, tracker } = makeStore({
                implementations: {
                    query: async () => engineResult,
                },
            });

            const result = await store.query(context, 'User', {
                index: 'by_email',
                descending: true,
                limit: 20,
                equalTo: 'a@example.com',
            });
            const options = engine.query.mock.getCall(0).arguments[2];

            assertEqual(engineResult, result);
            assertEqual(context, engine.query.mock.getCall(0).arguments[0]);
            assertEqual('User', engine.query.mock.getCall(0).arguments[1]);
            assertEqual('by_email', options.index);
            assertEqual(true, options.descending);
            assertEqual(20, options.limit);
            assertEqual('a@example.com', options.equalTo);
            assertUndefined(options.cursor);
            tracker.reset();
        });

        it('logs the index and the page, and never a compared value or a cursor', async () => {
            const entries = [];
            const store = new DocumentStore({
                logger: new Logger({ name: 'Test', level: 'DEBUG', writer: { write: (...args) => entries.push(args) } }),
            });
            const tracker = new MockTracker();

            store.defineIndexes(INDEXES);
            store.initialize({
                engine: makeEngine(tracker, {
                    query: async () => ({ records: [], cursor: { key: 'private-value', id: 'user-1' } }),
                    scan: async () => ({ records: [], cursor: { key: 'private-value', id: 'user-1' } }),
                }),
            });

            const query = { index: 'by_email', limit: 7, greaterThan: 'private-value', lessThan: 'private-value-2' };
            const scan = { limit: 7, equalTo: 'private-value' };
            const queried = await store.query({}, 'User', query);
            const scanned = await store.scan({}, 'User', scan);

            await store.query({}, 'User', { ...query, cursor: queried.cursor });
            await store.scan({}, 'User', { ...scan, cursor: scanned.cursor });

            const logged = JSON.stringify(entries);

            assertMatches('"type":"User","index":"by_email","descending":false,"limit":7', logged);
            assertMatches('"type":"User","orderBy":"sortKey","descending":false,"limit":7', logged);
            for (const text of [ 'private-value', queried.cursor, scanned.cursor ]) {
                assertEqual(-1, logged.indexOf(text));
            }
            tracker.reset();
        });

        it('normalizes boxed descending booleans before calling the engine', async () => {
            const { store, engine, tracker } = makeStore();

            await store.query({}, 'User', {
                index: 'by_name',
                descending: Object(false),
            });
            await store.query({}, 'User', {
                index: 'by_name',
                descending: Object(true),
            });

            assertEqual(false, engine.query.mock.getCall(0).arguments[2].descending);
            assertEqual(true, engine.query.mock.getCall(1).arguments[2].descending);
            tracker.reset();
        });

        it('round trips an engine continuation through a query cursor', async () => {
            let callCount = 0;
            const { store, engine, tracker } = makeStore({
                implementations: {
                    query: async () => {
                        callCount += 1;
                        if (callCount === 1) {
                            return {
                                records: [],
                                cursor: { key: 'm', id: 'user-1' },
                            };
                        }
                        return { records: [], cursor: null };
                    },
                },
            });

            const firstPage = await store.query({}, 'User', {
                index: 'by_name',
                lessThan: 'z',
            });
            await store.query({}, 'User', {
                index: 'by_name',
                lessThan: 'z',
                cursor: firstPage.cursor,
            });
            const cursor = engine.query.mock.getCall(1).arguments[2].cursor;

            assertEqual(JSON.stringify({ key: 'm', id: 'user-1' }), JSON.stringify(cursor));
            tracker.reset();
        });

        it('binds a query cursor to its index and range options', async () => {
            const { store, engine, tracker } = makeStore({
                implementations: {
                    query: async () => {
                        return { records: [], cursor: { key: 'a@example.com', id: 'user-1' } };
                    },
                },
            });
            const page = await store.query({}, 'User', {
                index: 'by_email',
                equalTo: 'a@example.com',
            });
            const operations = [
                () => store.query({}, 'User', {
                    index: 'by_name',
                    equalTo: 'a@example.com',
                    cursor: page.cursor,
                }),
                () => store.query({}, 'User', {
                    index: 'by_email',
                    equalTo: 'b@example.com',
                    cursor: page.cursor,
                }),
                () => store.query({}, 'OtherType', {
                    index: 'by_email',
                    equalTo: 'a@example.com',
                    cursor: page.cursor,
                }),
            ];

            for (const operation of operations) {
                const caught = await catchAsyncError(operation);

                assertInvalidCursorError(caught);
            }
            assertEqual(1, engine.query.mock.callCount());
            tracker.reset();
        });

        it('treats a null cursor like an absent cursor and starts from the first page', async () => {
            const { store, engine, tracker } = makeStore();

            const result = await store.query({}, 'User', { index: 'by_name', cursor: null });
            const options = engine.query.mock.getCall(0).arguments[2];

            assertEqual(1, engine.query.mock.callCount());
            assertUndefined(options.cursor);
            assertEqual(null, result.cursor);
            tracker.reset();
        });

        it('rejects missing arguments and invalid pagination options before calling the engine', async () => {
            const cases = [
                { context: null, type: 'User', options: { index: 'by_name' }, message: 'requires a context object' },
                { context: {}, type: '', options: { index: 'by_name' }, message: 'requires a type' },
                { context: {}, type: 'User', options: undefined, message: 'requires an index' },
                { context: {}, type: 'User', options: { index: '' }, message: 'requires an index' },
                { context: {}, type: 'User', options: { index: 'by_name', limit: -1 }, message: 'limit must be an integer greater than zero' },
                { context: {}, type: 'User', options: { index: 'by_name', cursor: '' }, message: 'cursor must be a non-empty string' },
            ];

            for (const testCase of cases) {
                const { store, engine, tracker } = makeStore();
                const caught = await catchAsyncError(() => store.query(
                    testCase.context,
                    testCase.type,
                    testCase.options,
                ));

                assertAssertionError(caught, testCase.message);
                assertEqual(0, engine.query.mock.callCount());
                tracker.reset();
            }
        });
    });

    describe('sortKeyPrefixRange', ({ it }) => {
        it('builds inclusive lower and exclusive upper bounds for a prefix', () => {
            const range = sortKeyPrefixRange('account:123:');

            assertEqual('account:123:', range.greaterThanOrEqualTo);
            assertEqual(`account:123:${ MAX_SORT_KEY_CHAR }`, range.lessThan);
            assertEqual('\uFFFF', MAX_SORT_KEY_CHAR);
        });

        it('rejects an empty prefix', () => {
            const caught = catchError(() => sortKeyPrefixRange(''));

            assertAssertionError(caught, 'prefix must be a non-empty string');
        });
    });
});
