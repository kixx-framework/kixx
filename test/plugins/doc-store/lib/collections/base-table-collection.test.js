import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import BaseTableCollection from '../../../../../plugins/doc-store/lib/collections/base-table-collection.js';
import BaseTableRecord from '../../../../../plugins/doc-store/lib/collections/base-table-record.js';
import TableNotReadyError from '../../../../../plugins/doc-store/lib/collections/table-not-ready-error.js';
import NodeDocStoreDatabase from '../../../../../plugins/doc-store/adapters/node/lib/doc-store-database.js';
import NodeDocumentStoreEngine from '../../../../../plugins/doc-store/adapters/node/lib/document-store-engine.js';
import CloudflareDocStoreDatabase from '../../../../../plugins/doc-store/adapters/cloudflare/lib/doc-store-database.js';
import Logger from '../../../../../kixx/logger/logger.js';
import { ValidationError } from '../../../../../kixx/errors/mod.js';
import { createFakeD1Database } from '../../../../fakes/d1-database.js';


class WidgetRecord extends BaseTableRecord {

    get name() {
        return this.get('name');
    }

    validate() {
        if (!this.get('name')) {
            const error = new ValidationError('Invalid widget');
            error.push('Name is required', 'name');
            throw error;
        }
    }
}

class WidgetCollection extends BaseTableCollection {

    static TABLE = 'widgets';
    static MIGRATION = '2026-12-17-create-widgets';
    static Record = WidgetRecord;

    async create(context, attributes) {
        const record = new this.Record(Object.assign({ id: crypto.randomUUID() }, attributes));
        record.validate();
        await this.run(context, 'INSERT INTO widgets (id, name) VALUES (?, ?)', record.get('id'), record.name);
        return record;
    }

    get(context, id) {
        return this.first(context, 'SELECT id, name FROM widgets WHERE id = ?', id);
    }

    list(context) {
        return this.all(context, 'SELECT id, name FROM widgets ORDER BY name');
    }

    renameBoth(context, first, second) {
        return this.batch(context, [
            [ 'UPDATE widgets SET name = ? WHERE id = ?', first.name, first.id ],
            [ 'UPDATE widgets SET name = ? WHERE id = ?', second.name, second.id ],
        ]);
    }
}

const CREATE_WIDGETS = 'CREATE TABLE IF NOT EXISTS widgets (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE)';

function makeLogger() {
    return new Logger({ name: 'Test', level: 'NONE' });
}

const ADAPTERS = [
    {
        name: 'Node.js adapter',
        make() {
            const engine = new NodeDocumentStoreEngine({ logger: makeLogger(), path: ':memory:' });
            return {
                database: new NodeDocStoreDatabase({ engine }),
                context: {},
                close: () => engine.close(),
            };
        },
    },
    {
        name: 'Cloudflare adapter over the D1 fake',
        make() {
            const d1 = createFakeD1Database();
            return {
                database: new CloudflareDocStoreDatabase(),
                context: {
                    env: { DOCUMENT_STORE: d1 },
                    config: { env: { DOCUMENT_STORE: { bindingName: 'DOCUMENT_STORE' } } },
                },
                close: () => d1.close(),
            };
        },
    },
];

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


describe('BaseTableCollection', ({ describe }) => {

    for (const adapter of ADAPTERS) {
        describe(adapter.name, ({ it }) => {
            it('reads and writes Records', async () => {
                const { database, context, close } = adapter.make();

                try {
                    await database.getDatabase(context).prepare(CREATE_WIDGETS).run();
                    const widgets = new WidgetCollection({ database });

                    const created = await widgets.create(context, { name: 'b' });
                    await widgets.create(context, { name: 'a' });

                    const found = await widgets.get(context, created.get('id'));
                    assert(found instanceof WidgetRecord, 'rows are wrapped in the Record class');
                    assertEqual('b', found.name);

                    assertEqual(null, await widgets.get(context, 'missing'));

                    const listed = await widgets.list(context);
                    assertEqual('a,b', listed.map((record) => record.name).join(','));
                    assert(listed.every((record) => record instanceof WidgetRecord));
                } finally {
                    close();
                }
            });

            it('runs batch() statements all or nothing', async () => {
                const { database, context, close } = adapter.make();

                try {
                    await database.getDatabase(context).prepare(CREATE_WIDGETS).run();
                    const widgets = new WidgetCollection({ database });
                    const a = await widgets.create(context, { name: 'a' });
                    const b = await widgets.create(context, { name: 'b' });

                    // The second update collides with the unique name the first one freed.
                    const error = await catchRejection(() => widgets.renameBoth(
                        context,
                        { id: a.get('id'), name: 'c' },
                        { id: b.get('id'), name: 'c' },
                    ));
                    assert(error, 'expected the batch to reject');
                    assertEqual('a,b', (await widgets.list(context)).map((record) => record.name).join(','));

                    const results = await widgets.renameBoth(
                        context,
                        { id: a.get('id'), name: 'x' },
                        { id: b.get('id'), name: 'y' },
                    );
                    assertEqual(2, results.length);
                    assertEqual('x,y', (await widgets.list(context)).map((record) => record.name).join(','));
                } finally {
                    close();
                }
            });

            it('throws TableNotReadyError naming the migration before the table exists', async () => {
                const { database, context, close } = adapter.make();

                try {
                    const widgets = new WidgetCollection({ database });

                    for (const call of [
                        () => widgets.get(context, 'w1'),
                        () => widgets.list(context),
                        () => widgets.create(context, { name: 'a' }),
                        () => widgets.renameBoth(context, { id: 'a', name: 'x' }, { id: 'b', name: 'y' }),
                    ]) {
                        const error = await catchRejection(call);

                        assert(error instanceof TableNotReadyError, `expected TableNotReadyError (got ${ error?.name })`);
                        assertEqual('TableNotReadyError', error.name);
                        assertEqual('TableNotReadyError', error.code);
                        assertEqual(true, error.expected);
                        assertEqual(503, error.httpStatusCode);
                        assertEqual('widgets', error.table);
                        assertEqual('2026-12-17-create-widgets', error.migration);
                        assertMatches('run migration 2026-12-17-create-widgets', error.message);
                        assertMatches('no such table', error.cause.message);
                    }
                } finally {
                    close();
                }
            });

            it('leaves another table\'s missing-table error as it is', async () => {
                const { database, context, close } = adapter.make();

                try {
                    await database.getDatabase(context).prepare(CREATE_WIDGETS).run();

                    class Gadgets extends WidgetCollection {
                        list(ctx) {
                            return this.all(ctx, 'SELECT id FROM gadgets');
                        }
                    }

                    const error = await catchRejection(() => new Gadgets({ database }).list(context));
                    assert(error && !(error instanceof TableNotReadyError), 'expected the database error');
                    assertMatches('no such table: gadgets', error.message);
                } finally {
                    close();
                }
            });
        });
    }

    describe('constructor', ({ it }) => {
        const database = { getDatabase() {} };

        it('requires the database service', () => {
            const error = catchError(() => new WidgetCollection({}));
            assertEqual('AssertionError', error?.name);
            assertMatches('database', error.message);
        });

        it('requires TABLE to be overridden with a table name', () => {
            for (const table of [ null, '', 'bad name', '1widgets', 'widgets;' ]) {
                class Bad extends BaseTableCollection {
                    static TABLE = table;
                }

                const error = catchError(() => new Bad({ database }));
                assertEqual('AssertionError', error?.name, JSON.stringify(table));
                assertMatches('TABLE', error.message);
            }
        });

        it('requires MIGRATION to be a non-empty string or null', () => {
            class Bad extends BaseTableCollection {
                static TABLE = 'widgets';
                static MIGRATION = '';
            }

            const error = catchError(() => new Bad({ database }));
            assertEqual('AssertionError', error?.name);
            assertMatches('MIGRATION', error.message);
        });

        it('exposes table, migration, and Record', () => {
            class Plain extends BaseTableCollection {
                static TABLE = 'plain';
            }

            const plain = new Plain({ database });
            assertEqual('plain', plain.table);
            assertEqual(null, plain.migration);
            assertEqual(BaseTableRecord, plain.Record);
        });
    });

    describe('TableNotReadyError', ({ it }) => {
        it('says to run the migration that creates the table when none is named', () => {
            const error = new TableNotReadyError('plain', null);
            assertEqual('Table plain does not exist yet; run the migration that creates it', error.message);
            assertEqual(null, error.migration);
        });
    });
});

describe('BaseTableRecord', ({ it }) => {
    it('wraps a copy of a row and reads and writes attributes', () => {
        const row = { id: 'w1', name: 'a' };
        const record = BaseTableRecord.fromRow(row);

        record.set('name', 'b').merge({ size: 3 });

        assertEqual('a', row.name, 'fromRow() copies the row');
        assertEqual('b', record.get('name'));
        assertEqual(JSON.stringify({ id: 'w1', name: 'b', size: 3 }), JSON.stringify(record.toObject()));
        assert(WidgetRecord.fromRow(row) instanceof WidgetRecord, 'fromRow() builds the receiving class');
    });

    it('refuses bad arguments', () => {
        const record = new BaseTableRecord({});

        for (const fn of [
            () => new BaseTableRecord(null),
            () => record.get(''),
            () => record.set('', 1),
            () => record.merge([]),
        ]) {
            assertEqual('AssertionError', catchError(fn)?.name);
        }
    });
});
