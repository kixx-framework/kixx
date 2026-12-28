import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import { createFakeD1Database } from './d1-database.js';


const MAX_BOUND_BYTES = 2000000;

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

function assertD1Error(error, prefix = 'D1_ERROR') {
    assert(error instanceof Error, `expected an Error, got ${ error }`);
    assert(error.message.startsWith(`${ prefix }: `), `expected ${ prefix }, got: ${ error.message }`);
}

async function makeDatabase() {
    const db = createFakeD1Database();
    await db.prepare('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, data BLOB, flag INTEGER)').run();
    return db;
}

async function countItems(db) {
    return db.prepare('SELECT COUNT(*) AS n FROM items').first('n');
}


describe('fake D1 database', ({ describe }) => {

    describe('statements', ({ it }) => {
        it('prepares a statement and binds a new one, leaving the first unchanged', async () => {
            const db = await makeDatabase();
            const select = db.prepare('SELECT ? AS value');
            const bound = select.bind('a');

            assert(bound !== select);
            assertEqual('a', await bound.first('value'));
            assertD1Error(await catchAsyncError(() => select.first()));
            assertEqual('b', await bound.bind('b').first('value'));
            assertEqual('a', await bound.first('value'));
        });

        it('rejects a query that is not a string at prepare()', () => {
            const db = createFakeD1Database();
            const error = catchError(() => db.prepare(7));

            assertEqual('TypeError', error?.name);
        });

        it('leaves out the methods Kixx doesn\'t call, so each throws TypeError', () => {
            const db = createFakeD1Database();
            const statement = db.prepare('SELECT 1');

            for (const call of [ () => db.exec('SELECT 1'), () => db.dump(), () => db.withSession(), () => statement.raw() ]) {
                assertEqual('TypeError', catchError(call)?.name);
            }
        });
    });

    describe('first()', ({ it }) => {
        it('resolves the first row, or null when there is none', async () => {
            const db = await makeDatabase();

            assertEqual(null, await db.prepare('SELECT * FROM items').first());

            await db.prepare('INSERT INTO items (id, name) VALUES (?, ?), (?, ?)').bind(1, 'one', 2, 'two').run();

            const row = await db.prepare('SELECT id, name FROM items ORDER BY id').first();

            assertEqual('{"id":1,"name":"one"}', JSON.stringify(row));
        });

        it('resolves a column\'s value, or null when there is no row', async () => {
            const db = await makeDatabase();

            assertEqual(null, await db.prepare('SELECT name FROM items').first('name'));

            await db.prepare('INSERT INTO items (id, name) VALUES (1, ?)').bind('one').run();

            assertEqual('one', await db.prepare('SELECT name FROM items').first('name'));
        });

        it('rejects with D1_ERROR for a column not in the row', async () => {
            const db = await makeDatabase();
            await db.prepare('INSERT INTO items (id) VALUES (1)').run();

            assertD1Error(await catchAsyncError(() => db.prepare('SELECT id FROM items').first('name')));
        });

        it('adds no LIMIT: the whole query runs', async () => {
            const db = await makeDatabase();

            // Updates every row; first() returns only the first one returned.
            await db.prepare('INSERT INTO items (id, flag) VALUES (1, 0), (2, 0), (3, 0)').run();
            const first = await db.prepare('UPDATE items SET flag = 1 RETURNING id').first('id');

            assertEqual(1, first);
            assertEqual(3, await db.prepare('SELECT COUNT(*) AS n FROM items WHERE flag = 1').first('n'));
        });
    });

    describe('all() and run()', ({ it }) => {
        it('resolve the same shape, with success, results, and meta', async () => {
            const db = await makeDatabase();

            const inserted = await db.prepare('INSERT INTO items (id, name) VALUES (?, ?), (?, ?)').bind(7, 'a', 8, 'b').run();

            assertEqual(true, inserted.success);
            assertEqual(0, inserted.results.length);
            assertEqual(2, inserted.meta.changes);
            assertEqual(8, inserted.meta.last_row_id);
            assertEqual(true, inserted.meta.changed_db);
            assertEqual(2, inserted.meta.rows_written);
            assert(inserted.meta.duration >= 0);
            assert(inserted.meta.size_after > 0);

            for (const method of [ 'all', 'run' ]) {
                const result = await db.prepare('SELECT name FROM items ORDER BY id')[method]();

                assertEqual(true, result.success);
                assertEqual('a,b', result.results.map((row) => row.name).join(','));
                assertEqual(0, result.meta.changes);
                assertEqual(false, result.meta.changed_db);
                assertEqual(2, result.meta.rows_read);
                assertEqual(0, result.meta.rows_written);
                assertEqual(
                    'changed_db,changes,duration,last_row_id,rows_read,rows_written,size_after',
                    Object.keys(result.meta).sort().join(','),
                );
            }
        });

        it('rethrows a SQLite error as D1_ERROR with the original as its cause', async () => {
            const db = await makeDatabase();
            await db.prepare('INSERT INTO items (id) VALUES (1)').run();

            const error = await catchAsyncError(() => db.prepare('INSERT INTO items (id) VALUES (1)').run());

            assertD1Error(error);
            assertMatches('UNIQUE constraint failed', error.message);
            assert(error.cause, 'expected a cause');
        });
    });

    describe('parameters', ({ it }) => {
        it('binds ? and ?NNN parameters', async () => {
            const db = createFakeD1Database();

            const row = await db.prepare('SELECT ? AS a, ?2 AS b, ?1 AS c').bind('x', 'y').first();

            assertEqual('{"a":"x","b":"y","c":"x"}', JSON.stringify(row));
        });

        it('rejects a named parameter of each form with D1_ERROR when the statement runs', async () => {
            const db = createFakeD1Database();

            for (const sql of [ 'SELECT :name AS a', 'SELECT @name AS a', 'SELECT $name AS a', 'SELECT 1 AS b, :x AS a' ]) {
                const statement = db.prepare(sql).bind(1);

                assertD1Error(await catchAsyncError(() => statement.all()));
            }
        });

        it('reads parameter-like text inside a literal, a quoted name, or a comment as text', async () => {
            const db = createFakeD1Database();

            const row = await db.prepare('SELECT \':name\' AS "@a", ? AS b -- $c').bind(1).first();

            assertEqual('{"@a":":name","b":1}', JSON.stringify(row));
        });

        it('rejects too few or too many values with D1_ERROR', async () => {
            const db = createFakeD1Database();

            assertD1Error(await catchAsyncError(() => db.prepare('SELECT ? AS a, ? AS b').bind(1).first()));
            assertD1Error(await catchAsyncError(() => db.prepare('SELECT ? AS a').bind(1, 2).first()));
        });

        it('accepts 100 bound parameters and rejects 101', async () => {
            const db = createFakeD1Database();

            const sql = (count) => `SELECT ${ Array.from({ length: count }, () => '?').join(' + ') } AS total`;
            const ones = (count) => Array.from({ length: count }, () => 1);

            assertEqual(100, await db.prepare(sql(100)).bind(...ones(100)).first('total'));
            assertD1Error(await catchAsyncError(() => db.prepare(sql(101)).bind(...ones(101)).first('total')));
        });
    });

    describe('value types', ({ it }) => {
        it('stores booleans as 1 and 0', async () => {
            const db = await makeDatabase();
            await db.prepare('INSERT INTO items (id, flag) VALUES (1, ?), (2, ?)').bind(true, false).run();

            const { results } = await db.prepare('SELECT flag FROM items ORDER BY id').all();

            assertEqual('1,0', results.map((row) => row.flag).join(','));
        });

        it('stores an ArrayBuffer or a view as a BLOB, read back as an Array of byte values', async () => {
            const db = await makeDatabase();

            const buffer = new Uint8Array([ 1, 2, 255 ]).buffer;
            const view = new Uint16Array([ 258 ]);
            const offsetView = new Uint8Array([ 9, 8, 7, 6 ]).subarray(1, 3);

            await db.prepare('INSERT INTO items (id, data) VALUES (1, ?), (2, ?), (3, ?), (4, ?)')
                .bind(buffer, view, offsetView, new Uint8Array(0))
                .run();

            const { results } = await db.prepare('SELECT data, typeof(data) AS type FROM items ORDER BY id').all();

            assertEqual('[[1,2,255],[2,1],[8,7],[]]', JSON.stringify(results.map((row) => row.data)));
            assertEqual('blob,blob,blob,blob', results.map((row) => row.type).join(','));
            assert(Array.isArray(results[0].data));
        });

        it('keeps the bytes bind() was given when the caller changes its buffer later', async () => {
            const db = await makeDatabase();
            const bytes = new Uint8Array([ 1 ]);
            const statement = db.prepare('INSERT INTO items (id, data) VALUES (1, ?)').bind(bytes);

            bytes[0] = 99;
            await statement.run();

            assertEqual('[1]', JSON.stringify(await db.prepare('SELECT data FROM items').first('data')));
        });

        it('stores strings, numbers, and null as they are', async () => {
            const db = createFakeD1Database();

            const row = await db.prepare('SELECT ? AS s, ? AS i, ? AS r, ? AS n, typeof(?) AS t').bind('text', 42, 1.5, null, null).first();

            assertEqual('{"s":"text","i":42,"r":1.5,"n":null,"t":"null"}', JSON.stringify(row));
        });

        it('throws D1_TYPE_ERROR at bind() for undefined, a BigInt, an object, an Array, or a function', () => {
            const db = createFakeD1Database();
            const statement = db.prepare('SELECT ? AS a');

            for (const value of [ undefined, 10n, {}, [ 1, 2 ], () => {}, Symbol('s') ]) {
                assertD1Error(catchError(() => statement.bind(value)), 'D1_TYPE_ERROR');
            }
        });
    });

    describe('transactions', ({ it }) => {
        it('rejects each transaction statement when it runs, not when it is prepared', async () => {
            const db = createFakeD1Database();
            const statements = [
                'BEGIN',
                'begin transaction',
                'COMMIT',
                'END',
                'ROLLBACK',
                'SAVEPOINT one',
                'RELEASE one',
                '  \n\tCommit',
                '-- leading comment\nBEGIN',
                '/* block */ ROLLBACK',
            ];

            for (const sql of statements) {
                const statement = db.prepare(sql);

                assertD1Error(await catchAsyncError(() => statement.run()));
            }
        });
    });

    describe('batch()', ({ it }) => {
        it('runs the statements in order and resolves their results in order', async () => {
            const db = await makeDatabase();

            const results = await db.batch([
                db.prepare('INSERT INTO items (id, name) VALUES (?, ?)').bind(1, 'one'),
                db.prepare('INSERT INTO items (id, name) VALUES (?, ?)').bind(2, 'two'),
                db.prepare('SELECT name FROM items ORDER BY id'),
            ]);

            assertEqual(3, results.length);
            assertEqual(1, results[0].meta.changes);
            assertEqual(2, results[1].meta.last_row_id);
            assertEqual('one,two', results[2].results.map((row) => row.name).join(','));
            assert(results.every((result) => result.success === true));
        });

        it('runs table-creating statements together', async () => {
            const db = createFakeD1Database();

            await db.batch([
                db.prepare('CREATE TABLE IF NOT EXISTS a (id TEXT PRIMARY KEY)'),
                db.prepare('CREATE INDEX IF NOT EXISTS a_id ON a (id)'),
            ]);

            const { results } = await db.prepare('SELECT name FROM sqlite_schema WHERE tbl_name = ? ORDER BY name').bind('a').all();

            assertEqual('a,a_id', results.filter((row) => !row.name.startsWith('sqlite_')).map((row) => row.name).join(','));
        });

        it('rolls back every earlier statement and rejects when one fails', async () => {
            const db = await makeDatabase();
            await db.prepare('INSERT INTO items (id) VALUES (1)').run();

            const error = await catchAsyncError(() => db.batch([
                db.prepare('INSERT INTO items (id) VALUES (2)'),
                db.prepare('UPDATE items SET name = ?').bind('changed'),
                db.prepare('INSERT INTO items (id) VALUES (1)'),
            ]));

            assertD1Error(error);
            assertEqual(1, await countItems(db));
            assertEqual(null, await db.prepare('SELECT name FROM items').first('name'));
        });

        it('rolls back when a statement breaks a rule the fake checks', async () => {
            const db = await makeDatabase();

            const error = await catchAsyncError(() => db.batch([
                db.prepare('INSERT INTO items (id) VALUES (1)'),
                db.prepare('COMMIT'),
            ]));

            assertD1Error(error);
            assertEqual(0, await countItems(db));
        });

        it('rejects an empty batch, a non-Array, and a statement from another database', async () => {
            const db = createFakeD1Database();
            const other = createFakeD1Database();

            for (const statements of [ [], 'SELECT 1', [ { sql: 'SELECT 1' } ], [ other.prepare('SELECT 1') ] ]) {
                const error = await catchAsyncError(() => db.batch(statements));

                assertEqual('TypeError', error?.name);
            }
        });
    });

    describe('limits', ({ it }) => {
        it('accepts a statement of 100,000 bytes and rejects one byte more', async () => {
            const db = createFakeD1Database();
            const prefix = 'SELECT 1 AS a -- ';

            const sql = (length) => prefix + 'x'.repeat(length - prefix.length);

            assertEqual(1, await db.prepare(sql(100000)).first('a'));
            assertD1Error(await catchAsyncError(() => db.prepare(sql(100001)).first('a')));
        });

        it('accepts a string or BLOB of 2,000,000 bytes and rejects one byte more', async () => {
            const db = await makeDatabase();
            const insert = db.prepare('INSERT INTO items (name, data) VALUES (?, ?)');

            await insert.bind('a'.repeat(MAX_BOUND_BYTES), null).run();
            await insert.bind(null, new Uint8Array(MAX_BOUND_BYTES)).run();

            assertD1Error(await catchAsyncError(() => insert.bind('a'.repeat(MAX_BOUND_BYTES + 1), null).run()));
            assertD1Error(await catchAsyncError(() => insert.bind(null, new Uint8Array(MAX_BOUND_BYTES + 1)).run()));
            assertEqual(2, await countItems(db));
        });

        it('counts a string\'s UTF-8 bytes and a row\'s bound values together', async () => {
            const db = await makeDatabase();
            const insert = db.prepare('INSERT INTO items (name, data) VALUES (?, ?)');
            const half = MAX_BOUND_BYTES / 2;

            await insert.bind('a'.repeat(half), new Uint8Array(half)).run();

            assertD1Error(await catchAsyncError(() => insert.bind('a'.repeat(half), new Uint8Array(half + 1)).run()));
            assertD1Error(await catchAsyncError(() => insert.bind('é'.repeat(half + 1), null).run()));
        }, { timeout: 5000 });

        it('allows 1,000 queries in an invocation, counting a batch once, and rejects the next', async () => {
            const db = createFakeD1Database();
            const select = db.prepare('SELECT 1 AS a');

            await db.batch([ select, select, select ]);

            for (let count = 1; count < 1000; count += 1) {
                await select.first();
            }

            assertD1Error(await catchAsyncError(() => select.first()));
            assertD1Error(await catchAsyncError(() => db.batch([ select ])));

            db.startInvocation();

            assertEqual(1, await select.first('a'));
        }, { timeout: 5000 });
    });

    describe('the node:sqlite guards', ({ it }) => {
        it('rejects a query holding more than one statement, a trailing comment included', async () => {
            const db = await makeDatabase();

            for (const sql of [ 'INSERT INTO items (id) VALUES (1); INSERT INTO items (id) VALUES (2)', 'SELECT 1; -- trailing' ]) {
                assertD1Error(await catchAsyncError(() => db.prepare(sql).run()));
            }

            assertEqual(0, await countItems(db));
        });

        it('accepts one statement with a trailing semicolon or whitespace', async () => {
            const db = createFakeD1Database();

            assertEqual(1, await db.prepare('SELECT 1 AS a;  \n').first('a'));
        });

        it('rejects an empty statement before preparing it', async () => {
            const db = createFakeD1Database();

            for (const sql of [ '', '   ', '-- only a comment', '/* only */', '; SELECT 1' ]) {
                assertD1Error(await catchAsyncError(() => db.prepare(sql).run()));
            }
        });

        it('rejects a query holding a NUL character', async () => {
            const db = createFakeD1Database();

            assertD1Error(await catchAsyncError(() => db.prepare('SELECT 1\0; DROP TABLE x').run()));
        });
    });

    describe('databases', ({ it }) => {
        it('gives each call a fresh, empty database, and closes one', async () => {
            const first = await makeDatabase();
            await first.prepare('INSERT INTO items (id) VALUES (1)').run();

            const second = createFakeD1Database();
            const { results } = await second.prepare('SELECT name FROM sqlite_schema').all();

            assertEqual(0, results.length);

            first.close();

            assert(await catchAsyncError(() => countItems(first)), 'a closed database rejects');
        });
    });
});
