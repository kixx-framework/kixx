import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import MigrationCollection from '../../../../../plugins/doc-store/lib/migrations/migration-collection.js';
import MigrationRecord from '../../../../../plugins/doc-store/lib/migrations/migration-record.js';
import { catchError, makeMigrationsContext } from './migrations-harness.js';


const ID = '2026-12-17-backfill';
const NOW = '2026-12-17T10:00:00.000Z';

function seed(overrides) {
    return Object.assign({
        status: 'running',
        cursor: null,
        stats: {},
        batchCount: 0,
        startedBy: 'actor-1',
        startedAt: NOW,
        lastBatchAt: null,
        completedAt: null,
        error: null,
    }, overrides);
}

function catchSync(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function record(overrides) {
    return MigrationRecord.forWrite({ type: 'Migration', id: ID, attributes: seed(overrides) });
}


describe('MigrationCollection', ({ it }) => {
    it('requires a registry, and exposes it', () => {
        const store = {};
        const registry = { list() {}, get() {} };

        assertEqual('AssertionError', catchSync(() => new MigrationCollection({ db: store }))?.name);

        const ledger = new MigrationCollection({ db: store, registry });
        assertEqual(registry, ledger.registry);
        assertEqual('Migration', ledger.type);
    });

    it('creates, reads, and version-guards ledger records', async () => {
        const { context, ledger, close } = makeMigrationsContext();

        try {
            assertEqual(null, await ledger.getByMigrationId(context, ID));

            const created = await ledger.createLedgerRecord(context, ID, seed());
            assert(created instanceof MigrationRecord);
            assertEqual(ID, created.id);

            const error = await catchError(() => ledger.createLedgerRecord(context, ID, seed()));
            assertEqual('DocumentAlreadyExistsError', error?.name);

            const loaded = await ledger.getByMigrationId(context, ID);
            const stale = await ledger.getByMigrationId(context, ID);
            loaded.merge({ cursor: 'page-1', batchCount: 1, lastBatchAt: NOW });
            await ledger.updateLedgerRecord(context, loaded);

            const conflict = await catchError(() => ledger.updateLedgerRecord(context, stale));
            assertEqual('VersionConflictError', conflict?.name);

            assertEqual('page-1', (await ledger.getByMigrationId(context, ID)).get('cursor'));
        } finally {
            close();
        }
    });
});

describe('MigrationRecord', ({ it }) => {
    it('accepts each valid lifecycle state', () => {
        record().validate();
        record({ status: 'running', cursor: 'page-1', batchCount: 1, lastBatchAt: NOW }).validate();
        record({ status: 'applied', batchCount: 1, lastBatchAt: NOW, completedAt: NOW }).validate();
        record({ status: 'failed', completedAt: NOW, error: 'The migration batch failed.' }).validate();
    });

    it('rejects invalid fields and lifecycle combinations', () => {
        const cases = [
            { status: 'done' },
            { cursor: '' },
            { stats: { a: 'x' } },
            { batchCount: -1 },
            { startedBy: '' },
            { startedAt: '2026-12-17' },
            { lastBatchAt: NOW },
            { completedAt: NOW },
            { error: 'boom' },
            { status: 'applied', cursor: 'page-1', completedAt: NOW },
            { status: 'applied' },
            { status: 'failed', completedAt: NOW },
        ];

        for (const overrides of cases) {
            const error = catchSync(() => record(overrides).validate());

            assertEqual('ValidationError', error?.name, JSON.stringify(overrides));
        }
    });
});
