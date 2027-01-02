import { DatabaseSync } from 'node:sqlite';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { describe } from 'kixx-test';
import {
    assert,
    assertEqual,
    assertMatches,
    assertUndefined,
} from 'kixx-assert';

import Collection from '../../../../../../plugins/doc-store/lib/collections/base-document-store-collection.js';
import DocumentStore from '../../../../../../plugins/doc-store/lib/document-store/document-store.js';
import DocumentStoreEngine from '../../../../../../plugins/doc-store/adapters/node/lib/document-store-engine.js';
import Logger from '../../../../../../kixx/logger/logger.js';
import documentStoreEngineConformance from '../../../lib/document-store/document-store-engine-conformance.js';


const tempDirs = [];

class NoteCollection extends Collection {

    static TYPE = 'Note';

}

async function makeTempDir() {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-dse-'));
    tempDirs.push(dir);
    return dir;
}

function makeLogger() {
    return new Logger({ name: 'Test', level: 'NONE' });
}

function makeContext() {
    return { logger: makeLogger() };
}

// Conformance factory: wraps an in-memory database.
async function makeConformanceEngine(options) {
    const { indexDefinitions = [] } = options ?? {};
    const database = new DatabaseSync(':memory:');
    const engine = new DocumentStoreEngine({ logger: makeLogger(), database });

    if (indexDefinitions !== null) {
        engine.setIndexDefinitions(indexDefinitions);
    }

    return {
        engine,
        context: makeContext(),
        logger: makeLogger(),
        async setCreatedAt(type, id, createdAt) {
            database.prepare('UPDATE documents SET created_at = ? WHERE type = ? AND id = ?').run(createdAt, type, id);
        },
        async listIndexNames() {
            return listIndexNames(database);
        },
        close() {
            engine.close();
            database.close();
        },
    };
}

function listIndexNames(database) {
    return database.prepare('PRAGMA index_list(documents)').all().map(({ name }) => name);
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

describe('Node DocumentStoreEngine', ({ after, describe }) => {

    after(async () => {
        for (const dir of tempDirs) {
            await fsp.rm(dir, { recursive: true, force: true });
        }
    });

    documentStoreEngineConformance(describe, makeConformanceEngine);

    // Each can hold an email address, or any other value a plugin indexes.
    describe('log entries', ({ it }) => {
        it('hold no compared value and no cursor of a query or a scan', async () => {
            const entries = [];
            const logger = new Logger({
                name: 'Test',
                level: 'DEBUG',
                writer: { write: (...args) => entries.push(args) },
            });
            const engine = new DocumentStoreEngine({ logger, path: ':memory:' });
            engine.setIndexDefinitions([ { name: 'by_email', jsonPath: '$.email' } ]);
            const context = { logger };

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
                engine.close();
            }

            const logged = JSON.stringify(entries);

            assertMatches('trace document-store-engine-query', logged);
            assertMatches('trace document-store-engine-scan', logged);
            assertMatches('"index":"by_email","descending":true,"limit":7', logged);
            assertMatches('"orderBy":"sortKey","descending":true,"limit":7', logged);
            assertEqual(-1, logged.indexOf('private-value'));
        });
    });

    describe('constructor', ({ it }) => {
        it('throws when logger is not provided', () => {
            const caught = catchError(() => new DocumentStoreEngine({ path: ':memory:' }));

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
            assertMatches('DocumentStoreEngine requires a logger', caught.message);
        });

        it('throws when neither a database nor path is provided', () => {
            const caught = catchError(() => new DocumentStoreEngine({ logger: makeLogger() }));

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
            assertMatches('database or path', caught.message);
        });

        it('throws when an explicit path is empty', () => {
            const caught = catchError(() => new DocumentStoreEngine({ logger: makeLogger(), path: '' }));

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
            assertMatches('database or path', caught.message);
        });
    });

    describe('explicit database configuration', ({ it }) => {
        it('uses an explicit path without request config', async () => {
            const engine = new DocumentStoreEngine({ logger: makeLogger(), path: ':memory:' });
            engine.setIndexDefinitions([]);

            await engine.put(makeContext(), { type: 'Note', id: 'n1', title: 'Hello' });
            const record = await engine.get(makeContext(), 'Note', 'n1');

            assertEqual('Hello', record.doc.title);
            engine.close();
        });

        it('keeps using the constructor path regardless of method context config', async () => {
            const directory = await makeTempDir();
            const sqlitePath = path.join(directory, 'document_store.sqlite');
            const context = {
                logger: makeLogger(),
                config: {
                    env: { DOCUMENT_STORE: { path: './ignored.sqlite' } },
                    resolveFilepath() {
                        throw new Error('method context config should not be used');
                    },
                },
            };
            const engine = new DocumentStoreEngine({ logger: makeLogger(), path: sqlitePath });
            engine.setIndexDefinitions([]);

            await engine.put(context, { type: 'Note', id: 'n1', title: 'Hello' });
            const record = await engine.get(context, 'Note', 'n1');

            assertEqual('Hello', record.doc.title);
            engine.close();
        });

        it('leaves a caller-owned injected database open', async () => {
            const database = new DatabaseSync(':memory:');
            const engine = new DocumentStoreEngine({ logger: makeLogger(), database });
            engine.setIndexDefinitions([]);

            await engine.put(makeContext(), { type: 'Note', id: 'n1', title: 'Hello' });
            engine.close();
            const row = database.prepare('SELECT doc FROM documents WHERE type = ? AND id = ?').get('Note', 'n1');

            assert(row, 'expected the caller-owned database to remain open');
            database.close();
        });
    });

    describe('schema preparation', ({ it }) => {
        it('adds idx_type_created_at to an older schema without disturbing rows', async () => {
            const database = new DatabaseSync(':memory:');

            database.exec(`
                CREATE TABLE documents (
                    type       TEXT    NOT NULL,
                    id         TEXT    NOT NULL,
                    sort_key   TEXT,
                    version    INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT    NOT NULL,
                    updated_at TEXT    NOT NULL,
                    doc        TEXT    NOT NULL,
                    PRIMARY KEY (type, id)
                )
            `);
            database.exec('CREATE INDEX idx_type_sort_key ON documents (type, sort_key)');
            database
                .prepare('INSERT INTO documents (type, id, sort_key, version, created_at, updated_at, doc) VALUES (?, ?, ?, ?, ?, ?, ?)')
                .run('Note', 'legacy', 'k1', 3, '2026-01-01T00:00:00.001Z', '2026-01-01T00:00:00.002Z', JSON.stringify({ title: 'Legacy' }));

            assert(!listIndexNames(database).includes('idx_type_created_at'), 'the older schema lacks the index');

            const engine = new DocumentStoreEngine({ logger: makeLogger(), database });
            engine.setIndexDefinitions([]);
            try {
                const record = await engine.get(makeContext(), 'Note', 'legacy');

                assert(listIndexNames(database).includes('idx_type_created_at'), 'idx_type_created_at exists');
                assertEqual('legacy', record.id);
                assertEqual('k1', record.sortKey);
                assertEqual(3, record.version);
                assertEqual('2026-01-01T00:00:00.001Z', record.createdAt);
                assertEqual('2026-01-01T00:00:00.002Z', record.updatedAt);
                assertEqual('Legacy', record.doc.title);

                // A second prepare is idempotent.
                await engine.prepareDatabase(makeContext());
                assert(listIndexNames(database).includes('idx_type_created_at'), 'the index survives a second prepare');
            } finally {
                engine.close();
                database.close();
            }
        });
    });

    describe('record metadata', ({ it }) => {
        it('persists metadata outside the JSON payload and returns one record shape from every method', async () => {
            const database = new DatabaseSync(':memory:');
            const engine = new DocumentStoreEngine({ logger: makeLogger(), database });
            engine.setIndexDefinitions([
                { name: 'by_title', jsonPath: '$.title' },
            ]);

            const created = await engine.create(makeContext(), {
                type: 'Note',
                id: 'n1',
                sortKey: 'b',
                title: 'Beta',
            });
            const put = await engine.put(makeContext(), {
                type: 'Note',
                id: 'n2',
                sortKey: 'a',
                title: 'Alpha',
            });
            const updated = await engine.update(makeContext(), {
                type: 'Note',
                id: 'n1',
                sortKey: 'b',
                title: 'Beta 2',
            }, created.version);
            const loaded = await engine.get(makeContext(), 'Note', 'n1');
            const scan = await engine.scan(makeContext(), 'Note');
            const query = await engine.query(makeContext(), 'Note', { index: 'by_title' });

            const records = [
                created,
                put,
                updated,
                loaded,
                ...scan.records,
                ...query.records,
            ];
            for (const record of records) {
                assertEqual(
                    'createdAt,doc,id,sortKey,type,updatedAt,version',
                    Object.keys(record).sort().join(','),
                );
                assertUndefined(record.key);
                assertUndefined(record.doc.type);
                assertUndefined(record.doc.id);
                assertUndefined(record.doc.sortKey);
            }

            assertEqual('b', created.sortKey);
            assertEqual('a', put.sortKey);
            assertEqual('b', updated.sortKey);
            assertEqual('b', loaded.sortKey);
            assertEqual('n2', scan.records[0].id);
            assertEqual('a', scan.records[0].sortKey);
            assertEqual('n2', query.records[0].id);
            assertEqual('a', query.records[0].sortKey);

            const rows = database
                .prepare('SELECT id, sort_key, doc FROM documents ORDER BY id')
                .all();
            assertEqual('b', rows[0].sort_key);
            assertEqual('Beta 2', JSON.parse(rows[0].doc).title);
            assertUndefined(JSON.parse(rows[0].doc).type);
            assertUndefined(JSON.parse(rows[0].doc).id);
            assertUndefined(JSON.parse(rows[0].doc).sortKey);
            assertEqual('a', rows[1].sort_key);

            engine.close();
            database.close();
        });

        it('strips stale metadata from legacy JSON while keeping the column sort key', async () => {
            const database = new DatabaseSync(':memory:');
            const engine = new DocumentStoreEngine({ logger: makeLogger(), database });
            engine.setIndexDefinitions([]);

            await engine.put(makeContext(), {
                type: 'Note',
                id: 'n1',
                sortKey: 'column-key',
                title: 'Legacy',
            });
            database
                .prepare('UPDATE documents SET doc = ? WHERE type = ? AND id = ?')
                .run(JSON.stringify({
                    type: 'StaleType',
                    id: 'stale-id',
                    sortKey: 'stale-key',
                    title: 'Legacy',
                }), 'Note', 'n1');

            const record = await engine.get(makeContext(), 'Note', 'n1');

            assertEqual('Note', record.type);
            assertEqual('n1', record.id);
            assertEqual('column-key', record.sortKey);
            assertEqual('Legacy', record.doc.title);
            assertUndefined(record.doc.type);
            assertUndefined(record.doc.id);
            assertUndefined(record.doc.sortKey);

            engine.close();
            database.close();
        });

        it('preserves sort metadata through a Collection get and update round trip', async () => {
            const database = new DatabaseSync(':memory:');
            const engine = new DocumentStoreEngine({ logger: makeLogger(), database });
            const store = new DocumentStore({ logger: makeLogger() });
            store.initialize({ engine });
            const notes = new NoteCollection({ db: store });

            await notes.create(makeContext(), {
                id: 'n1',
                sortKey: 'rank:1',
                title: 'Before',
            });
            const loaded = await notes.get(makeContext(), 'n1');
            loaded.set('title', 'After');
            const updated = await notes.update(makeContext(), loaded);

            assertEqual('rank:1', loaded.sortKey);
            assertUndefined(loaded.get('sortKey'));
            assertUndefined(loaded.toObject().sortKey);
            assertEqual('rank:1', loaded.toObject().meta.sortKey);
            assertEqual('rank:1', updated.sortKey);
            assertUndefined(updated.get('sortKey'));

            const row = database
                .prepare('SELECT sort_key, doc FROM documents WHERE type = ? AND id = ?')
                .get('Note', 'n1');
            const documentPayload = JSON.parse(row.doc);
            assertEqual('rank:1', row.sort_key);
            assertEqual('After', documentPayload.title);
            assertUndefined(documentPayload.type);
            assertUndefined(documentPayload.id);
            assertUndefined(documentPayload.sortKey);

            engine.close();
            database.close();
        });
    });
});
