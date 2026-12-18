import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import { runMigration } from '../../../../../plugins/doc-store/lib/migrations/run-migration.js';
import InvalidCursorError from '../../../../../plugins/doc-store/lib/document-store/invalid-cursor-error.js';
import { BadRequestError } from '../../../../../kixx/errors/mod.js';
import { catchError, makeMigrationsContext, makeModule } from './migrations-harness.js';


const ID = '2026-12-17-backfill';
const NOW = '2026-12-17T10:00:00.000Z';
const LATER = '2026-12-17T10:05:00.000Z';

// A migration that walks a fixed list of cursors, one batch per call.
function makePagedMigration(pages, calls = []) {
    return makeModule(async (_context, { cursor, dryRun }) => {
        calls.push({ cursor, dryRun });
        const index = cursor === null ? 0 : Number(cursor.replace('page-', ''));
        const next = index + 1;
        const done = next >= pages;
        return { done, cursor: done ? null : `page-${ next }`, stats: { scanned: 10 } };
    });
}

function setup(module, options) {
    return makeMigrationsContext(Object.assign({
        migrations: [ { owner: 'visits', id: ID, module } ],
    }, options));
}

function params(overrides) {
    return Object.assign({
        id: ID,
        dryRun: false,
        force: false,
        cursor: null,
        startedBy: 'actor-1',
        now: NOW,
    }, overrides);
}


describe('runMigration transaction script', ({ describe, it }) => {

    it('throws NotFoundError for an undeclared id', async () => {
        const { context, close } = setup(makePagedMigration(1));

        try {
            const error = await catchError(() => runMigration(context, params({ id: '2026-01-01-missing' })));
            assertEqual('NotFoundError', error?.name);
            assertEqual(404, error.httpStatusCode);
        } finally {
            close();
        }
    });

    it('refuses invalid params', async () => {
        const { context, close } = setup(makePagedMigration(1));

        try {
            for (const bad of [ { dryRun: 'yes' }, { force: 1 }, { cursor: '' }, { startedBy: '' }, { now: '' }, { dryRun: true, force: true } ]) {
                const error = await catchError(() => runMigration(context, params(bad)));
                assertEqual('AssertionError', error?.name, JSON.stringify(bad));
            }
        } finally {
            close();
        }
    });

    describe('dry run', ({ it }) => {
        it('runs one batch with the caller\'s cursor and writes no ledger record', async () => {
            const calls = [];
            const { context, ledger, close } = setup(makePagedMigration(3, calls));

            try {
                const first = await runMigration(context, params({ dryRun: true }));
                assertEqual(JSON.stringify({ done: false, cursor: 'page-1', stats: { scanned: 10 }, status: 'dry-run', dryRun: true }), JSON.stringify(first));

                const second = await runMigration(context, params({ dryRun: true, cursor: 'page-1' }));
                assertEqual('page-2', second.cursor);

                assertEqual(JSON.stringify([ { cursor: null, dryRun: true }, { cursor: 'page-1', dryRun: true } ]), JSON.stringify(calls));
                assertEqual(null, await ledger.getByMigrationId(context, ID));
            } finally {
                close();
            }
        });

        it('passes InvalidCursorError and expected errors through, and wraps others', async () => {
            const errors = [ new InvalidCursorError(), new BadRequestError('bad input'), new Error('boom') ];

            for (const thrown of errors) {
                const { context, close } = setup(makeModule(async () => {
                    throw thrown;
                }));

                try {
                    const error = await catchError(() => runMigration(context, params({ dryRun: true })));

                    if (thrown.message === 'boom') {
                        assertEqual('AssertionError', error?.name);
                        assertEqual(thrown, error.cause);
                    } else {
                        assertEqual(thrown, error);
                    }
                } finally {
                    close();
                }
            }
        });

        it('rejects an invalid batch result with an AssertionError', async () => {
            const { context, close } = setup(makeModule(async () => ({ done: false, cursor: null, stats: {} })));

            try {
                const error = await catchError(() => runMigration(context, params({ dryRun: true })));
                assertEqual('AssertionError', error?.name);
                assertEqual('InvalidMigrationBatchResultError', error.cause.name);
            } finally {
                close();
            }
        });
    });

    describe('real run', ({ it }) => {
        it('commits one batch per call to the ledger until applied', async () => {
            const calls = [];
            const { context, ledger, close } = setup(makePagedMigration(2, calls));

            try {
                const first = await runMigration(context, params());
                assertEqual(JSON.stringify({ done: false, cursor: 'page-1', stats: { scanned: 10 }, status: 'running', dryRun: false }), JSON.stringify(first));

                let record = await ledger.getByMigrationId(context, ID);
                assertEqual('running', record.get('status'));
                assertEqual('page-1', record.get('cursor'));
                assertEqual(1, record.get('batchCount'));
                assertEqual('actor-1', record.get('startedBy'));
                assertEqual(NOW, record.get('startedAt'));

                // The caller's cursor is ignored on a real run: the ledger holds it.
                const second = await runMigration(context, params({ cursor: 'ignored', now: LATER }));
                assertEqual(true, second.done);
                assertEqual('applied', second.status);
                assertEqual(20, second.stats.scanned);

                record = await ledger.getByMigrationId(context, ID);
                assertEqual('applied', record.get('status'));
                assertEqual(null, record.get('cursor'));
                assertEqual(2, record.get('batchCount'));
                assertEqual(LATER, record.get('completedAt'));

                assertEqual(JSON.stringify([ { cursor: null, dryRun: false }, { cursor: 'page-1', dryRun: false } ]), JSON.stringify(calls));
            } finally {
                close();
            }
        });

        it('refuses an applied migration with a 409 unless forced, and force restarts it', async () => {
            const calls = [];
            const { context, ledger, close } = setup(makePagedMigration(1, calls));

            try {
                await runMigration(context, params());

                const error = await catchError(() => runMigration(context, params()));
                assertEqual('ConflictError', error?.name);
                assertEqual(409, error.httpStatusCode);
                assertEqual('MigrationAlreadyAppliedError', error.code);

                const forced = await runMigration(context, params({ force: true, now: LATER }));
                assertEqual('applied', forced.status);
                assertEqual(10, forced.stats.scanned, 'force resets the stats');

                const record = await ledger.getByMigrationId(context, ID);
                assertEqual(1, record.get('batchCount'));
                assertEqual(LATER, record.get('startedAt'));
                assertEqual(2, calls.length);
            } finally {
                close();
            }
        });

        it('marks the ledger failed when a batch throws, and resumes from the last cursor', async () => {
            let fail = false;
            const calls = [];
            const module = makeModule(async (_context, { cursor }) => {
                calls.push(cursor);
                if (fail) {
                    throw new Error('storage offline');
                }
                return cursor === null
                    ? { done: false, cursor: 'page-1', stats: { scanned: 1 } }
                    : { done: true, cursor: null, stats: { scanned: 1 } };
            });
            const { context, ledger, close } = setup(module);

            try {
                await runMigration(context, params());

                fail = true;
                const error = await catchError(() => runMigration(context, params()));
                assertEqual('AssertionError', error?.name, 'an unexpected error is wrapped');
                assertEqual('storage offline', error.cause.message);

                let record = await ledger.getByMigrationId(context, ID);
                assertEqual('failed', record.get('status'));
                assertEqual('The migration batch failed.', record.get('error'), 'the ledger holds a safe message');
                assertEqual('page-1', record.get('cursor'));

                fail = false;
                const resumed = await runMigration(context, params());
                assertEqual('applied', resumed.status);
                assertEqual('null,page-1,page-1', calls.map(String).join(','));

                record = await ledger.getByMigrationId(context, ID);
                assertEqual(null, record.get('error'));
            } finally {
                close();
            }
        });

        it('passes an expected error through and records its message', async () => {
            const { context, ledger, close } = setup(makeModule(async () => {
                throw new BadRequestError('Bad seed data');
            }));

            try {
                const error = await catchError(() => runMigration(context, params()));
                assertEqual('BadRequestError', error?.name);

                const record = await ledger.getByMigrationId(context, ID);
                assertEqual('failed', record.get('status'));
                assertEqual('Bad seed data', record.get('error'));
            } finally {
                close();
            }
        });

        it('turns InvalidCursorError into a 409 that needs force', async () => {
            const { context, ledger, close } = setup(makeModule(async () => {
                throw new InvalidCursorError();
            }));

            try {
                const error = await catchError(() => runMigration(context, params()));
                assertEqual('ConflictError', error?.name);
                assertEqual('MigrationCursorConflictError', error.code);
                assertMatches('force', error.message);

                const record = await ledger.getByMigrationId(context, ID);
                assertEqual('failed', record.get('status'));
                assertEqual('The stored migration cursor is invalid.', record.get('error'));
            } finally {
                close();
            }
        });

        it('marks the ledger failed for an invalid batch result', async () => {
            const { context, ledger, close } = setup(makeModule(async () => ({ done: true, cursor: 'x', stats: {} })));

            try {
                const error = await catchError(() => runMigration(context, params()));
                assertEqual('AssertionError', error?.name);

                const record = await ledger.getByMigrationId(context, ID);
                assertEqual('failed', record.get('status'));
                assertEqual('The migration returned an invalid batch result.', record.get('error'));
            } finally {
                close();
            }
        });

        it('answers 409 when another run advanced the ledger during the batch', async () => {
            const module = makeModule(async (context) => {
                // Another operator's request commits first.
                const ledger = context.getCollection('Migration');
                const record = await ledger.getByMigrationId(context, ID);
                await ledger.updateLedgerRecord(context, record);
                return { done: true, cursor: null, stats: {} };
            });
            const { context, close } = setup(module);

            try {
                const error = await catchError(() => runMigration(context, params()));
                assertEqual('ConflictError', error?.name);
                assertEqual('MigrationConcurrencyError', error.code);
            } finally {
                close();
            }
        });
    });

    it('runs on the Cloudflare engine too', async () => {
        const { context, ledger, close } = setup(makePagedMigration(1), { target: 'cloudflare' });

        try {
            const result = await runMigration(context, params());
            assertEqual('applied', result.status);
            assert(await ledger.getByMigrationId(context, ID));
        } finally {
            close();
        }
    });
});
