import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import DocStoreDatabase from '../../../../../../plugins/doc-store/adapters/node/lib/doc-store-database.js';
import DocumentStoreEngine from '../../../../../../plugins/doc-store/adapters/node/lib/document-store-engine.js';
import Logger from '../../../../../../kixx/logger/logger.js';
import docStoreDatabaseConformance from '../../../lib/database/doc-store-database-conformance.js';


const tempDirs = [];

function makeLogger() {
    return new Logger({ name: 'Test', level: 'NONE' });
}

function makeSubject(enginePath = ':memory:') {
    const engine = new DocumentStoreEngine({ logger: makeLogger(), path: enginePath });
    const database = new DocStoreDatabase({ engine });

    return {
        engine,
        database,
        db: database.getDatabase({}),
        context: {},
        close() {
            engine.close();
        },
    };
}

async function makeTempFile() {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-doc-store-database-'));
    tempDirs.push(dir);
    return path.join(dir, 'data', 'document-store.sqlite');
}

async function catchRejection(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('doc-store Node.js DocStoreDatabase', ({ describe, after }) => {

    after(async () => {
        for (const dir of tempDirs) {
            await fsp.rm(dir, { recursive: true, force: true });
        }
    });

    describe('in-memory node:sqlite', ({ describe }) => {
        docStoreDatabaseConformance(describe, () => makeSubject());
    });

    describe('file node:sqlite', ({ describe }) => {
        docStoreDatabaseConformance(describe, async () => makeSubject(await makeTempFile()));
    });

    describe('connection', ({ it }) => {
        it('requires an engine with getConnection()', () => {
            const error = catchError(() => new DocStoreDatabase({ engine: {} }));
            assertEqual('AssertionError', error?.name);
            assertMatches('getConnection', error.message);
        });

        it('opens nothing until a statement runs', async () => {
            const file = await makeTempFile();
            const { db, close } = makeSubject(file);

            try {
                db.prepare('SELECT 1 AS n').bind();
                assertEqual(false, fs.existsSync(file), 'prepare() and bind() open nothing');

                assertEqual(1, await db.prepare('SELECT 1 AS n').first('n'));
                assertEqual(true, fs.existsSync(file), 'the first statement opens the file');
            } finally {
                close();
            }
        });

        it('shares one connection with the engine', async () => {
            const { engine, db, close } = makeSubject();
            const context = { logger: makeLogger() };

            try {
                engine.setIndexDefinitions([]);
                await engine.put(context, { type: 'Note', id: 'n1', title: 'Hello' });

                const doc = await db.prepare('SELECT doc FROM documents WHERE type = ? AND id = ?').bind('Note', 'n1').first('doc');
                assertEqual('Hello', JSON.parse(doc).title);
            } finally {
                close();
            }
        });

        it('fails once the engine is closed', async () => {
            const { db, close } = makeSubject();
            close();

            const error = await catchRejection(() => db.prepare('SELECT 1').all());
            assertEqual('AssertionError', error?.name);
            assertMatches('has been closed', error.message);
        });
    });

    describe('refusals beyond the portable contract', ({ it }) => {
        it('refuses a query holding more than one statement, running none of it', async () => {
            const { db, close } = makeSubject();

            try {
                await db.prepare('CREATE TABLE t (id TEXT)').run();

                const error = await catchRejection(() => {
                    return db.prepare('INSERT INTO t (id) VALUES (\'a\'); INSERT INTO t (id) VALUES (\'b\')').run();
                });
                assertEqual('AssertionError', error?.name);
                assertMatches('one statement', error.message);

                assertEqual(null, await db.prepare('SELECT id FROM t').first());
            } finally {
                close();
            }
        });

        it('refuses an empty query and a NUL character', async () => {
            const { db, close } = makeSubject();

            try {
                for (const sql of [ '', '  -- nothing', ';', 'SELECT 1\0' ]) {
                    const error = await catchRejection(() => db.prepare(sql).all());
                    assertEqual('AssertionError', error?.name, JSON.stringify(sql));
                }
            } finally {
                close();
            }
        });

        it('reads parameter-like text inside literals and comments as text', async () => {
            const { db, close } = makeSubject();

            try {
                const row = await db.prepare('SELECT \':x\' AS a, ? AS b -- @y').bind('ok').first();
                assertEqual(':x', row.a);
                assertEqual('ok', row.b);
            } finally {
                close();
            }
        });

        it('refuses a transaction statement behind a comment', async () => {
            const { db, close } = makeSubject();

            try {
                const error = await catchRejection(() => db.prepare('/* go */ begin').run());
                assertEqual('AssertionError', error?.name);
                assertMatches('BEGIN', error.message);
            } finally {
                close();
            }
        });

        it('bind() throws at once for a value D1 can\'t store', () => {
            const { db, close } = makeSubject();

            try {
                const statement = db.prepare('SELECT ? AS v');

                for (const value of [ undefined, 1n, {}, [ 1, 2 ], () => {}, Symbol('s') ]) {
                    const error = catchError(() => statement.bind(value));
                    assertEqual('AssertionError', error?.name, String(typeof value));
                }
            } finally {
                close();
            }
        });

        it('bind() copies BLOB bytes, and an empty BLOB stays a BLOB', async () => {
            const { db, close } = makeSubject();

            try {
                const bytes = new Uint8Array([ 1, 2, 3 ]);
                const statement = db.prepare('SELECT ? AS v, typeof(?) AS t').bind(bytes, new ArrayBuffer(0));
                bytes[0] = 9;

                const row = await statement.first();
                assertEqual('1,2,3', row.v.join(','));
                assertEqual('blob', row.t);
            } finally {
                close();
            }
        });

        it('batch() refuses an empty list and a statement from elsewhere', async () => {
            const first = makeSubject();
            const second = makeSubject();

            try {
                let error = await catchRejection(() => first.db.batch([]));
                assertEqual('TypeError', error?.name);

                error = await catchRejection(() => first.db.batch([ second.db.prepare('SELECT 1') ]));
                assertEqual('TypeError', error?.name);

                error = await catchRejection(() => first.db.batch([ { sql: 'SELECT 1' } ]));
                assertEqual('TypeError', error?.name);
            } finally {
                first.close();
                second.close();
            }
        });

        it('prepare() refuses a query that is not a string', () => {
            const { db, close } = makeSubject();

            try {
                const error = catchError(() => db.prepare(42));
                assertEqual('TypeError', error?.name);
            } finally {
                close();
            }
        });

        it('rethrows the SQLite error with its message', async () => {
            const { db, close } = makeSubject();

            try {
                const error = await catchRejection(() => db.prepare('SELECT * FROM missing_table').all());
                assert(error, 'expected a rejection');
                assertMatches('no such table: missing_table', error.message);
            } finally {
                close();
            }
        });
    });
});
