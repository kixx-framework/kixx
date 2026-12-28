import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';

import { createAdminApiError } from '../../../lib/admin/admin-api-error.js';
import {
    listMigrations,
    renderBatchResult,
    renderMigrationList,
    runMigrationBatch,
} from '../../../lib/admin/migrations.js';
import { describeError } from '../../../lib/exit-codes.js';


const ORIGIN = 'https://www.example.com';
const TARGET = Object.freeze({ environment: 'production', origin: ORIGIN, deployKeySource: 'secrets-file' });
const ID = '2026-12-18-add-tags';

const MIGRATION = Object.freeze({
    id: ID,
    owner: 'app',
    description: 'Adds tags to every page',
    status: 'pending',
    stats: null,
    batchCount: null,
    startedBy: null,
    startedAt: null,
    completedAt: null,
    error: null,
});

// What the client throws for an answer of the server.
function apiError(status, code, detail = 'refused') {
    const errors = code ? [ { status: String(status), code, detail } ] : [];
    return createAdminApiError(`Admin API returned HTTP ${ status }`, {
        status,
        errors,
        method: 'POST',
        url: `${ ORIGIN }/admin-api/v1/migrations/${ ID }/run`,
        attempts: 1,
    });
}

function networkError() {
    return createAdminApiError('Admin API network request failed', {
        status: null, method: 'GET', url: `${ ORIGIN }/admin-api/v1/migrations`, attempts: 4,
    });
}

function makeClient(overrides) {
    const calls = [];
    return {
        calls,
        async listMigrations() {
            calls.push({ method: 'listMigrations' });
            return overrides?.listMigrations ? overrides.listMigrations() : [ MIGRATION ];
        },
        async runMigration(id, options) {
            calls.push({ method: 'runMigration', id, options });
            return overrides?.runMigration
                ? overrides.runMigration(id, options)
                : { done: true, cursor: null, stats: { pages: 3 }, status: 'applied', dryRun: false };
        },
    };
}

async function catchError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('admin/migrations', ({ describe }) => {

    describe('listMigrations()', ({ it }) => {
        it('resolves the environment, its origin, and the migrations the server sent', async () => {
            const data = await listMigrations({ client: makeClient(), target: TARGET });

            assertEqual('production', data.environment);
            assertEqual(ORIGIN, data.origin);
            assertEqual(JSON.stringify([ MIGRATION ]), JSON.stringify(data.migrations));
        });

        it('says the app has no migrations endpoint on a 404', async () => {
            const client = makeClient({ listMigrations: () => throwError(apiError(404, 'NOT_FOUND_ERROR')) });

            const error = await catchError(() => listMigrations({ client, target: TARGET }));

            assertEqual('ServerUnreachableError', error.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches('No migrations endpoint answered at https://www.example.com', error.message);
            assertMatches('doc-store plugin', error.message);
        });

        it('names where the key came from when the server refuses it', async () => {
            const client = makeClient({ listMigrations: () => throwError(apiError(401, 'DeployKeyRequired')) });

            const error = await catchError(() => listMigrations({ client, target: TARGET }));

            assertEqual('DeployKeyRejectedError', error.code);
            assertMatches('refused the deploy key', error.message);
            assertMatches('deployKey in .kixx/secrets.json', error.message);
        });

        it('turns a network failure, a lockout, and an overload into refusals', async () => {
            const lockout = createAdminApiError('locked', {
                status: 429,
                errors: [ { code: 'TooManyFailedAttempts' } ],
                method: 'GET',
                url: ORIGIN,
                attempts: 1,
                retryAfterSeconds: 30,
            });

            const cases = [
                [ networkError(), 'ServerUnreachableError', 'Could not reach' ],
                [ lockout, 'UsageError', 'wait 30 seconds' ],
                [ apiError(503, null), 'ServerOverloadedError', 'overloaded' ],
            ];

            for (const [ thrown, code, phrase ] of cases) {
                const client = makeClient({ listMigrations: () => throwError(thrown) });
                // eslint-disable-next-line no-await-in-loop
                const error = await catchError(() => listMigrations({ client, target: TARGET }));

                assertEqual(code, error.code);
                assertMatches(phrase, error.message);
                assertEqual(thrown, error.cause);
            }
        });

        it('passes an answer nothing accounts for through unchanged', async () => {
            const thrown = apiError(500, 'INTERNAL_SERVER_ERROR');
            const client = makeClient({ listMigrations: () => throwError(thrown) });

            const error = await catchError(() => listMigrations({ client, target: TARGET }));

            assert(error === thrown, 'the same error');
        });
    });

    describe('runMigrationBatch()', ({ it }) => {
        it('sends one real batch and resolves the ledger status and the batch', async () => {
            const client = makeClient();

            const data = await runMigrationBatch({ client, target: TARGET, id: ID });

            assertEqual(1, client.calls.length);
            assertEqual(JSON.stringify({ dryRun: false, force: false }), JSON.stringify(client.calls[0].options));
            assertEqual(JSON.stringify({
                environment: 'production',
                origin: ORIGIN,
                migration: { id: ID, status: 'applied' },
                batch: { dryRun: false, done: true, cursor: null, stats: { pages: 3 } },
            }), JSON.stringify(data));
        });

        it('sends a dry run with its cursor, and force', async () => {
            const client = makeClient({
                runMigration: () => ({ done: false, cursor: 'c-2', stats: {}, status: 'dry-run', dryRun: true }),
            });

            const dry = await runMigrationBatch({ client, target: TARGET, id: ID, dryRun: true, cursor: 'c-1' });
            await runMigrationBatch({ client, target: TARGET, id: ID, force: true });

            assertEqual(JSON.stringify({ dryRun: true, force: false, cursor: 'c-1' }), JSON.stringify(client.calls[0].options));
            assertEqual(JSON.stringify({ dryRun: false, force: true }), JSON.stringify(client.calls[1].options));
            assertEqual('c-2', dry.batch.cursor);
            assertEqual('dry-run', dry.migration.status);
        });

        it('exits 25 for a migration the app does not declare', async () => {
            const client = makeClient({ runMigration: () => throwError(apiError(404, 'NOT_FOUND_ERROR', `Migration "${ ID }" is not declared`)) });

            const error = await catchError(() => runMigrationBatch({ client, target: TARGET, id: ID }));
            const report = describeError(error);

            assertEqual('MigrationNotFound', report.code);
            assertEqual(25, report.exitCode);
            assertMatches(`No migration "${ ID }" is declared in the "production" environment`, error.message);
            assertEqual(JSON.stringify({ id: ID }), JSON.stringify(error.data));
        });

        it('exits 26 with its own guidance for each ledger conflict', async () => {
            const cases = [
                [ 'MigrationAlreadyAppliedError', 'already-applied', 'Pass --force to run it again' ],
                [ 'MigrationCursorConflictError', 'cursor', 'Restart it with --force' ],
                [ 'MigrationConcurrencyError', 'concurrency', 'try again without --force' ],
            ];

            for (const [ apiCode, conflict, phrase ] of cases) {
                const client = makeClient({ runMigration: () => throwError(apiError(409, apiCode)) });
                // eslint-disable-next-line no-await-in-loop
                const error = await catchError(() => runMigrationBatch({ client, target: TARGET, id: ID }));
                const report = describeError(error);

                assertEqual('MigrationConflict', report.code);
                assertEqual(26, report.exitCode);
                assertMatches(phrase, error.message);
                assertEqual(conflict, error.data.conflict);
                assertEqual(1, client.calls.length, 'no second request');
            }
        });

        it('refuses a dry-run cursor the server refused, as a usage error', async () => {
            const client = makeClient({ runMigration: () => throwError(apiError(400, 'BAD_REQUEST_ERROR', 'The dry-run cursor is invalid.')) });

            const error = await catchError(() => runMigrationBatch({ client, target: TARGET, id: ID, dryRun: true, cursor: 'bad' }));

            assertEqual('UsageError', error.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches('without --cursor', error.message);
        });

        it('exits 27 for a failed dry-run batch, saying nothing was written, with no ledger read', async () => {
            const client = makeClient({ runMigration: () => throwError(apiError(500, 'INTERNAL_SERVER_ERROR', 'Internal server error')) });

            const error = await catchError(() => runMigrationBatch({ client, target: TARGET, id: ID, dryRun: true }));
            const report = describeError(error);

            assertEqual('MigrationFailed', report.code);
            assertEqual(27, report.exitCode);
            assertMatches('Nothing was written', error.message);
            assertEqual(1, client.calls.length);
        });

        it('exits 27 for a failed real batch, quoting the error the ledger records', async () => {
            const client = makeClient({
                runMigration: () => throwError(apiError(500, 'INTERNAL_SERVER_ERROR', 'Internal server error')),
                listMigrations: () => [ { ...MIGRATION, status: 'failed', error: 'The migration batch failed.' } ],
            });

            const error = await catchError(() => runMigrationBatch({ client, target: TARGET, id: ID }));

            assertEqual(27, describeError(error).exitCode);
            assertMatches('the ledger records it as failed', error.message);
            assertMatches('The ledger records: The migration batch failed.', error.message);
            assertMatches('--force to restart it', error.message);
            assertEqual(JSON.stringify({ id: ID, status: 'failed', error: 'The migration batch failed.' }), JSON.stringify(error.data));
            assertEqual('listMigrations', client.calls[1].method);
        });

        it('exits 27 for an expected error a real batch threw, when the ledger is failed', async () => {
            const client = makeClient({
                runMigration: () => throwError(apiError(422, 'VALIDATION_ERROR', 'A page has no title')),
                listMigrations: () => [ { ...MIGRATION, status: 'failed', error: 'A page has no title' } ],
            });

            const error = await catchError(() => runMigrationBatch({ client, target: TARGET, id: ID }));

            assertEqual('MigrationFailed', error.code);
            assertMatches('A page has no title', error.message);
        });

        it('still exits 27 for a failed real batch when the ledger can\'t be read', async () => {
            const client = makeClient({
                runMigration: () => throwError(apiError(500, 'INTERNAL_SERVER_ERROR', 'Internal server error')),
                listMigrations: () => throwError(networkError()),
            });

            const error = await catchError(() => runMigrationBatch({ client, target: TARGET, id: ID }));

            assertEqual('MigrationFailed', error.code);
            assertMatches('HTTP 500: Internal server error', error.message);
            assertEqual(null, error.data.status);
        });

        it('turns a refused key and an unreachable server into the shared refusals', async () => {
            const refused = makeClient({ runMigration: () => throwError(apiError(401, 'DeployKeyRequired')) });
            const unreachable = makeClient({ runMigration: () => throwError(networkError()) });

            assertEqual('DeployKeyRejectedError', (await catchError(() => runMigrationBatch({ client: refused, target: TARGET, id: ID }))).code);
            assertEqual('ServerUnreachableError', (await catchError(() => runMigrationBatch({ client: unreachable, target: TARGET, id: ID }))).code);
        });

        it('passes an error that is not the client\'s through unchanged', async () => {
            const thrown = new TypeError('a defect');
            const client = makeClient({ runMigration: () => throwError(thrown) });

            const error = await catchError(() => runMigrationBatch({ client, target: TARGET, id: ID }));

            assert(error === thrown, 'the same error');
        });
    });

    describe('renderMigrationList()', ({ it }) => {
        it('prints one row per migration and the error of a failed one', () => {
            const text = renderMigrationList({
                migrations: [
                    MIGRATION,
                    { ...MIGRATION, id: '2026-12-19-seed', owner: 'visits', status: 'failed', error: 'Boom.' },
                ],
            });

            assertMatches(/^ID\s+OWNER\s+STATUS\s+DESCRIPTION\n/, text);
            assertMatches(/2026-12-18-add-tags\s+app\s+pending\s+Adds tags to every page/, text);
            assertMatches('2026-12-19-seed failed: Boom.', text);
        });

        it('says so when there are none', () => {
            assertEqual('No migrations are registered.\n', renderMigrationList({ migrations: [] }));
        });
    });

    describe('renderBatchResult()', ({ it }) => {
        const base = { environment: 'production', origin: ORIGIN, migration: { id: ID, status: 'running' } };

        it('ends an unfinished real batch with the exact next command', () => {
            const text = renderBatchResult({ ...base, batch: { dryRun: false, done: false, cursor: null, stats: { pages: 1 } } });

            assertMatches('status: running', text);
            assertMatches('stats: {"pages":1}', text);
            assert(text.endsWith(`\nNext: kixx-dev admin migrations -e production --run ${ ID }\n`), text);
            assertNotMatches('cursor:', text);
        });

        it('ends an unfinished dry run with the command that carries its cursor, unwrapped', () => {
            const cursor = 'x'.repeat(120);
            const text = renderBatchResult({
                ...base,
                migration: { id: ID, status: 'dry-run' },
                batch: { dryRun: true, done: false, cursor, stats: {} },
            });

            assert(
                text.endsWith(`\nNext: kixx-dev admin migrations -e production --run ${ ID } --dry-run --cursor ${ cursor }\n`),
                text,
            );
        });

        it('prints no Next line when the migration is done', () => {
            const text = renderBatchResult({ ...base, migration: { id: ID, status: 'applied' }, batch: { dryRun: false, done: true, cursor: null, stats: {} } });

            assertNotMatches('Next:', text);
            assertMatches('done: true', text);
        });
    });
});

function throwError(error) {
    throw error;
}
