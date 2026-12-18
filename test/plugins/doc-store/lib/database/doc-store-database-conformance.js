import { assert, assertEqual } from '../../../../../kixx/assertions/mod.js';


/**
 * @typedef {import('../../../../../plugins/doc-store/lib/database/doc-store-database-interface.js').DocStoreDatabaseInterface} DocStoreDatabaseInterface
 */

/**
 * @typedef {Object} DocStoreDatabaseSubject
 * @property {DocStoreDatabaseInterface} database - The `DocStoreDatabase` service under test
 * @property {Object} context - The context to pass to `getDatabase()`
 * @property {function(): void} close - Releases what the factory opened
 */

/**
 * @callback MakeDocStoreDatabase
 * @returns {(DocStoreDatabaseSubject|Promise<DocStoreDatabaseSubject>)}
 */

/**
 * The shared `DocStoreDatabase` contract suite, run against every adapter.
 *
 * It covers only what is portable: what D1 does and the Node.js adapter
 * matches. What one adapter refuses beyond that, and the wording of errors,
 * belong in the adapter's own test file.
 *
 * This suite may also run on a real platform, where tables outlive the test.
 * Every test makes a table with a name of its own and drops it at the end.
 * Before you change it, read the rules for such suites in `test/README.md`,
 * under "Shared Conformance Suites".
 *
 * @param {Function} describe - Nested `describe` handle from the enclosing block.
 * @param {MakeDocStoreDatabase} makeDocStoreDatabase - Builds the service under test. Called once per test.
 */
export default function docStoreDatabaseConformance(describe, makeDocStoreDatabase) {

    // Runs a test against a fresh table `<name> (id TEXT PRIMARY KEY, value)`,
    // and drops it afterward.
    async function withTable(test) {
        const { database, context, close } = await makeDocStoreDatabase();
        const db = database.getDatabase(context);
        const table = makeTableName();

        try {
            await db.prepare(`CREATE TABLE ${ table } (id TEXT PRIMARY KEY, value)`).run();
            await test(db, table);
        } finally {
            try {
                await db.prepare(`DROP TABLE IF EXISTS ${ table }`).run();
            } finally {
                close();
            }
        }
    }

    describe('contract: statements', ({ it }) => {
        it('run() and all() resolve success, results, and meta', async () => {
            await withTable(async (db, table) => {
                const insert = await db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('a', 'one').run();

                assertEqual(true, insert.success);
                assert(Array.isArray(insert.results), 'run() resolves a results Array');
                assertEqual(1, insert.meta.changes);
                assertEqual('number', typeof insert.meta.last_row_id);

                const select = await db.prepare(`SELECT id, value FROM ${ table }`).all();

                assertEqual(true, select.success);
                assertEqual(1, select.results.length);
                assertEqual('a', select.results[0].id);
                assertEqual('one', select.results[0].value);
                assertEqual(0, select.meta.changes);
            });
        });

        it('first() resolves the first row, one column of it, or null', async () => {
            await withTable(async (db, table) => {
                await db.batch([
                    db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('a', 'one'),
                    db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('b', 'two'),
                ]);

                const query = db.prepare(`SELECT id, value FROM ${ table } ORDER BY id`);

                const row = await query.first();
                assertEqual('a', row.id);
                assertEqual('one', row.value);

                assertEqual('one', await query.first('value'));

                const none = db.prepare(`SELECT id FROM ${ table } WHERE id = ?`).bind('missing');
                assertEqual(null, await none.first());
                assertEqual(null, await none.first('id'));
            });
        });

        it('first() rejects a column the row does not have', async () => {
            await withTable(async (db, table) => {
                await db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('a', 'one').run();

                const error = await catchRejection(() => db.prepare(`SELECT id FROM ${ table }`).first('nope'));
                assert(error, 'expected first() to reject');
            });
        });

        it('bind() returns a new statement and leaves the original unchanged', async () => {
            await withTable(async (db, table) => {
                const insert = db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`);
                const first = insert.bind('a', 'one');
                const second = insert.bind('b', 'two');

                assert(first !== insert && second !== first, 'bind() returns a new statement each time');

                await second.run();
                await first.run();

                const { results } = await db.prepare(`SELECT id, value FROM ${ table } ORDER BY id`).all();
                assertEqual('a:one,b:two', results.map(({ id, value }) => `${ id }:${ value }`).join(','));
            });
        });

        it('binds ?NNN parameters by number', async () => {
            await withTable(async (db, table) => {
                await db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?2, ?1)`).bind('one', 'a').run();

                assertEqual('one', await db.prepare(`SELECT value FROM ${ table } WHERE id = ?1`).bind('a').first('value'));
            });
        });
    });

    describe('contract: values', ({ it }) => {
        it('stores booleans as 1 and 0, and reads null back as null', async () => {
            await withTable(async (db, table) => {
                await db.batch([
                    db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('t', true),
                    db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('f', false),
                    db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('n', null),
                ]);

                const { results } = await db.prepare(`SELECT id, value FROM ${ table } ORDER BY id`).all();
                assertEqual('f:0,n:null,t:1', results.map(({ id, value }) => `${ id }:${ value }`).join(','));
            });
        });

        it('stores an ArrayBuffer as a BLOB and reads it back as an Array of bytes', async () => {
            await withTable(async (db, table) => {
                const bytes = new Uint8Array([ 0, 1, 127, 255 ]);
                await db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('b', bytes.buffer).run();

                const value = await db.prepare(`SELECT value FROM ${ table } WHERE id = ?`).bind('b').first('value');

                assert(Array.isArray(value), 'a BLOB reads back as an Array');
                assertEqual('0,1,127,255', value.join(','));
            });
        });

        it('refuses undefined', async () => {
            await withTable(async (db, table) => {
                const error = await catchRejection(() => {
                    return db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('u', undefined).run();
                });
                assert(error, 'expected undefined to be refused');

                assertEqual(null, await db.prepare(`SELECT id FROM ${ table }`).first());
            });
        });

        it('refuses a named parameter', async () => {
            await withTable(async (db, table) => {
                const error = await catchRejection(() => {
                    return db.prepare(`SELECT id FROM ${ table } WHERE id = :id`).bind('a').all();
                });
                assert(error, 'expected a named parameter to be refused');
            });
        });
    });

    describe('contract: transactions', ({ it }) => {
        it('refuses transaction statements when they run, not when prepared', async () => {
            const { database, context, close } = await makeDocStoreDatabase();

            try {
                const db = database.getDatabase(context);

                for (const sql of [ 'BEGIN', 'commit', '  ROLLBACK', 'SAVEPOINT s1' ]) {
                    const statement = db.prepare(sql);
                    const error = await catchRejection(() => statement.run());
                    assert(error, `expected ${ sql } to be refused`);
                }
            } finally {
                close();
            }
        });

        it('batch() resolves each statement\'s result in order', async () => {
            await withTable(async (db, table) => {
                const results = await db.batch([
                    db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('a', 'one'),
                    db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('b', 'two'),
                    db.prepare(`SELECT id FROM ${ table } ORDER BY id`),
                ]);

                assertEqual(3, results.length);
                assertEqual(1, results[0].meta.changes);
                assertEqual(1, results[1].meta.changes);
                assertEqual('a,b', results[2].results.map(({ id }) => id).join(','));
            });
        });

        it('batch() changes nothing when one statement fails', async () => {
            await withTable(async (db, table) => {
                await db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('a', 'one').run();

                const error = await catchRejection(() => db.batch([
                    db.prepare(`UPDATE ${ table } SET value = ? WHERE id = ?`).bind('changed', 'a'),
                    db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('b', 'two'),
                    db.prepare(`INSERT INTO ${ table } (id, value) VALUES (?, ?)`).bind('a', 'duplicate'),
                ]));
                assert(error, 'expected the batch to reject');

                const { results } = await db.prepare(`SELECT id, value FROM ${ table } ORDER BY id`).all();
                assertEqual('a:one', results.map(({ id, value }) => `${ id }:${ value }`).join(','));
            });
        });

        it('batch() runs idempotent table creation, and running it again is harmless', async () => {
            const { database, context, close } = await makeDocStoreDatabase();
            const db = database.getDatabase(context);
            const table = makeTableName();

            const createTable = () => db.batch([
                db.prepare(`CREATE TABLE IF NOT EXISTS ${ table } (id TEXT PRIMARY KEY, created_at TEXT NOT NULL)`),
                db.prepare(`CREATE INDEX IF NOT EXISTS ${ table }_created_at ON ${ table } (created_at)`),
            ]);

            try {
                await createTable();
                await createTable();

                await db.prepare(`INSERT INTO ${ table } (id, created_at) VALUES (?, ?)`).bind('a', '2026-12-17').run();
                assertEqual('a', await db.prepare(`SELECT id FROM ${ table }`).first('id'));
            } finally {
                try {
                    await db.prepare(`DROP TABLE IF EXISTS ${ table }`).run();
                } finally {
                    close();
                }
            }
        });
    });
}


function makeTableName() {
    return `conformance_${ crypto.randomUUID().replaceAll('-', '') }`;
}

async function catchRejection(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
