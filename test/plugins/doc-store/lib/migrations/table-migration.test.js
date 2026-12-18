import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { runMigration } from '../../../../../plugins/doc-store/lib/migrations/run-migration.js';
import BaseTableCollection from '../../../../../plugins/doc-store/lib/collections/base-table-collection.js';
import { TARGETS, catchError, makeMigrationsContext, makeModule } from './migrations-harness.js';


const ID = '2026-12-20-create-visits';

// The table-creating migration, as docs/migrations.md shows it.
const createVisits = {
    description: 'Create the visits table.',

    async migrate(context, { dryRun }) {
        if (!dryRun) {
            const db = context.getService('DocStoreDatabase').getDatabase(context);

            await db.batch([
                db.prepare('CREATE TABLE IF NOT EXISTS visits (id INTEGER PRIMARY KEY, path TEXT NOT NULL, visited_at TEXT NOT NULL)'),
                db.prepare('CREATE INDEX IF NOT EXISTS visits_path_visited_at ON visits (path, visited_at)'),
            ]);
        }

        return { done: true, cursor: null, stats: {} };
    },
};

// The same, with a broken second statement.
const brokenCreateVisits = makeModule(async (context) => {
    const db = context.getService('DocStoreDatabase').getDatabase(context);

    await db.batch([
        db.prepare('CREATE TABLE IF NOT EXISTS visits (id INTEGER PRIMARY KEY, path TEXT NOT NULL)'),
        db.prepare('CREATE INDEX visits_path ON no_such_table (path)'),
    ]);

    return { done: true, cursor: null, stats: {} };
});

class VisitCollection extends BaseTableCollection {
    static TABLE = 'visits';
    static MIGRATION = ID;

    async record(context, path) {
        await this.run(context, 'INSERT INTO visits (path, visited_at) VALUES (?, ?)', path, '2026-12-20T10:00:00.000Z');
    }

    list(context) {
        return this.all(context, 'SELECT path FROM visits ORDER BY id');
    }
}

function params(overrides) {
    return Object.assign({
        id: ID,
        dryRun: false,
        force: false,
        cursor: null,
        startedBy: 'actor-1',
        now: '2026-12-20T10:00:00.000Z',
    }, overrides);
}

async function listTables(context) {
    const db = context.getService('DocStoreDatabase').getDatabase(context);
    const { results } = await db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').bind('table', 'visits').all();
    return results.map(({ name }) => name);
}


describe('a table-creating migration', ({ describe }) => {
    for (const target of TARGETS) {
        describe(target, ({ it }) => {
            it('creates the table on a real run, not on a dry run, and a forced re-run is harmless', async () => {
                const { context, close } = makeMigrationsContext({ target, migrations: [ { owner: 'app', id: ID, module: createVisits } ] });
                const visits = new VisitCollection({ database: context.getService('DocStoreDatabase') });

                try {
                    const before = await catchError(() => visits.list(context));
                    assertEqual('TableNotReadyError', before?.name);

                    await runMigration(context, params({ dryRun: true }));
                    assertEqual(0, (await listTables(context)).length, 'a dry run creates nothing');

                    const result = await runMigration(context, params());
                    assertEqual('applied', result.status);
                    assertEqual('visits', (await listTables(context)).join(','));

                    await visits.record(context, '/');

                    await runMigration(context, params({ force: true }));
                    assertEqual('/', (await visits.list(context)).map((visit) => visit.get('path')).join(','), 'the re-run keeps the data');
                } finally {
                    close();
                }
            });

            it('creates nothing when a statement in its batch fails', async () => {
                const { context, ledger, close } = makeMigrationsContext({ target, migrations: [ { owner: 'app', id: ID, module: brokenCreateVisits } ] });

                try {
                    const error = await catchError(() => runMigration(context, params()));
                    assertEqual('AssertionError', error?.name);

                    assertEqual(0, (await listTables(context)).length);
                    assertEqual('failed', (await ledger.getByMigrationId(context, ID)).get('status'));
                } finally {
                    close();
                }
            });
        });
    }
});
