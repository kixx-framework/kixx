import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import AdminMigrationsCommand from '../../../commands/admin/migrations.js';
import { createAdminApiError } from '../../../lib/admin/admin-api-error.js';
import { renderBatchResult, renderMigrationList } from '../../../lib/admin/migrations.js';
import runCli from '../../../lib/run-cli.js';
import captureOutput from '../../helpers/capture-output.js';
import { withTemporaryDirectory, writeProjectMarker } from '../../helpers/temporary-project.js';


const ORIGIN = 'https://www.example.com';
const ID = '2026-12-18-add-tags';

// Made up. No output, result, or message may ever hold either one.
const FILE_KEY = 'not-a-real-deploy-key-from-the-secrets-file';
const VARIABLE_KEY = 'not-a-real-deploy-key-from-the-environment';

const CONFIG = Object.freeze({
    app: {
        environments: {
            production: { origin: ORIGIN },
            staging: { branch: 'staging' },
        },
    },
});

const SECRETS = Object.freeze({
    app: { environments: { production: { deployKey: FILE_KEY } } },
});

const MIGRATIONS = Object.freeze([
    {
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
    },
]);

// A stand-in for the Admin API client, answering with `answers`, which may
// throw.
function makeClient(answers) {
    const calls = [];
    return {
        calls,
        async listMigrations() {
            calls.push({ method: 'listMigrations' });
            return answers?.listMigrations ? answers.listMigrations() : MIGRATIONS;
        },
        async runMigration(id, options) {
            calls.push({ method: 'runMigration', id, options });
            return answers?.runMigration
                ? answers.runMigration(id, options)
                : { done: true, cursor: null, stats: { pages: 3 }, status: 'applied', dryRun: false };
        },
    };
}

function makeSubject(options) {
    const { env = {}, answers, config = CONFIG, secrets = SECRETS } = options ?? {};
    const output = captureOutput();
    const client = makeClient(answers);
    const clientOptions = [];

    const command = new AdminMigrationsCommand({
        config,
        secrets,
        output,
        env,
        createClient(clientArgs) {
            clientOptions.push(clientArgs);
            return client;
        },
    });

    return {
        command,
        client,
        clientOptions,
        text: () => output.chunks.join(''),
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

function assertNoKey(...texts) {
    for (const text of texts) {
        assert(!text.includes(FILE_KEY), 'the deploy key from the file is in the output');
        assert(!text.includes(VARIABLE_KEY), 'the deploy key from the environment is in the output');
    }
}


describe('admin migrations', ({ describe, it }) => {

    it('lists the migrations with the environment\'s origin and deploy key', async () => {
        const subject = makeSubject();

        const data = await subject.command.run({ environment: 'production' });

        assertEqual(JSON.stringify({ environment: 'production', origin: ORIGIN, migrations: MIGRATIONS }), JSON.stringify(data));
        assertEqual(ORIGIN, subject.clientOptions[0].origin);
        assertEqual(FILE_KEY, subject.clientOptions[0].deployKey);
        assertEqual(renderMigrationList(data), subject.text());
        assertNoKey(subject.text(), JSON.stringify(data));
    });

    it('prefers KIXX_DEPLOY_KEY to the secrets file', async () => {
        const subject = makeSubject({ env: { KIXX_DEPLOY_KEY: VARIABLE_KEY } });

        await subject.command.run({ environment: 'production' });

        assertEqual(VARIABLE_KEY, subject.clientOptions[0].deployKey);
    });

    it('prints that no migrations are registered for an empty list', async () => {
        const subject = makeSubject({ answers: { listMigrations: () => [] } });

        const data = await subject.command.run({ environment: 'production' });

        assertEqual(0, data.migrations.length);
        assertEqual('No migrations are registered.\n', subject.text());
    });

    it('runs one real batch, naming where it runs first', async () => {
        const subject = makeSubject();

        const data = await subject.command.run({ environment: 'production', run: ID });

        assertEqual(1, subject.client.calls.length);
        assertEqual(ID, subject.client.calls[0].id);
        assertEqual(JSON.stringify({ dryRun: false, force: false }), JSON.stringify(subject.client.calls[0].options));
        assertEqual(JSON.stringify({
            environment: 'production',
            origin: ORIGIN,
            migration: { id: ID, status: 'applied' },
            batch: { dryRun: false, done: true, cursor: null, stats: { pages: 3 } },
        }), JSON.stringify(data));
        assert(subject.text().startsWith(`Running on production (${ ORIGIN })\n`), subject.text());
        assert(subject.text().endsWith(renderBatchResult(data)), subject.text());
    });

    it('runs a dry run with a cursor, prints no "Running on" line, and prints the next command', async () => {
        const subject = makeSubject({
            answers: { runMigration: () => ({ done: false, cursor: 'c-2', stats: { pages: 1 }, status: 'dry-run', dryRun: true }) },
        });

        const data = await subject.command.run({ environment: 'production', run: ID, 'dry-run': true, cursor: 'c-1' });

        assertEqual(JSON.stringify({ dryRun: true, force: false, cursor: 'c-1' }), JSON.stringify(subject.client.calls[0].options));
        assertEqual(renderBatchResult(data), subject.text());
        assert(subject.text().endsWith(`\nNext: kixx-dev admin migrations -e production --run ${ ID } --dry-run --cursor c-2\n`), subject.text());
    });

    it('prints the next command after an unfinished real batch', async () => {
        const subject = makeSubject({
            answers: { runMigration: () => ({ done: false, cursor: null, stats: {}, status: 'running', dryRun: false }) },
        });

        await subject.command.run({ environment: 'production', run: ID });

        assert(subject.text().endsWith(`\nNext: kixx-dev admin migrations -e production --run ${ ID }\n`), subject.text());
    });

    it('runs --force at once, with no prompt and no --yes option', async () => {
        const subject = makeSubject();

        await subject.command.run({ environment: 'production', run: ID, force: true });

        assertEqual(JSON.stringify({ dryRun: false, force: true }), JSON.stringify(subject.client.calls[0].options));
        assertEqual(false, Object.hasOwn(AdminMigrationsCommand.options, 'yes'));
    });

    it('refuses each misuse of the options before anything is read or sent', async () => {
        const cases = [
            [ { 'dry-run': true }, '--dry-run needs --run <id>' ],
            [ { force: true }, '--force needs --run <id>' ],
            [ { cursor: 'c' }, '--cursor needs --run <id>' ],
            [ { 'dry-run': true, cursor: 'c' }, '--dry-run, --cursor need --run <id>' ],
            [ { run: '' }, '--run needs a migration id' ],
            [ { run: ID, 'dry-run': true, force: true }, 'Pass --dry-run or --force, not both' ],
            [ { run: ID, cursor: 'c' }, '--cursor works only with --dry-run' ],
            [ { run: ID, force: true, cursor: 'c' }, '--cursor works only with --dry-run' ],
            [ { run: ID, 'dry-run': true, cursor: '' }, '--cursor needs the cursor' ],
        ];

        for (const [ options, phrase ] of cases) {
            const subject = makeSubject();
            // eslint-disable-next-line no-await-in-loop
            const error = await catchError(() => subject.command.run({ environment: 'production', ...options }));

            assertEqual('UsageError', error?.code, JSON.stringify(options));
            assertMatches(phrase, error.message);
            assertEqual(0, subject.clientOptions.length, 'no client was made');
        }
    });

    it('refuses an environment with no origin, and one with no deploy key', async () => {
        const noOrigin = makeSubject();
        const noKey = makeSubject({ secrets: {} });

        const originError = await catchError(() => noOrigin.command.run({ environment: 'staging' }));
        const keyError = await catchError(() => noKey.command.run({ environment: 'production' }));

        assertEqual('UsageError', originError.code);
        assertEqual('UsageError', keyError.code);
        assertMatches('No deploy key for the "production" environment', keyError.message);
        assertEqual(0, noOrigin.clientOptions.length + noKey.clientOptions.length);
    });

    it('never puts the deploy key in a refusal', async () => {
        const subject = makeSubject({
            env: { KIXX_DEPLOY_KEY: VARIABLE_KEY },
            answers: {
                runMigration: () => {
                    throw createAdminApiError('Admin API returned HTTP 401', {
                        status: 401,
                        errors: [ { status: '401', code: 'DeployKeyRequired', detail: 'A valid deploy key is required.' } ],
                        method: 'POST',
                        url: `${ ORIGIN }/admin-api/v1/migrations/${ ID }/run`,
                        attempts: 1,
                    });
                },
            },
        });

        const error = await catchError(() => subject.command.run({ environment: 'production', run: ID }));

        assertEqual('DeployKeyRejectedError', error.code);
        assertMatches('KIXX_DEPLOY_KEY environment variable', error.message);
        assertNoKey(error.message, String(error.stack), subject.text());
    });

    describe('through the runner', ({ it }) => {
        // The real runner and the real command, with the client replaced.
        async function runInProject(argv, answers) {
            return await withTemporaryDirectory(async (directory) => {
                const project = await writeProjectMarker(path.join(directory, 'project'));

                await fsp.mkdir(path.join(project, '.kixx'));
                await fsp.writeFile(path.join(project, '.kixx', 'config.json'), JSON.stringify(CONFIG));
                await fsp.writeFile(path.join(project, '.kixx', 'secrets.json'), JSON.stringify(SECRETS));

                class Command extends AdminMigrationsCommand {
                    constructor(args) {
                        super({ ...args, env: {}, createClient: () => makeClient(answers) });
                    }
                }

                const stdout = captureOutput();
                const stderr = captureOutput();

                const code = await runCli({
                    argv,
                    cwd: project,
                    homeDirectory: path.join(directory, 'home'),
                    stdout,
                    stderr,
                    commands: { 'admin migrations': Command },
                    groups: { admin: 'Bootstrap and operations with the deploy key' },
                    version: '7.0.0',
                    async loadProjectTooling() {
                        throw new Error('the tooling loader was called');
                    },
                });

                return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };
            });
        }

        it('puts the list in the --json envelope, and the text on stderr', async () => {
            const { code, stdout, stderr } = await runInProject([ 'admin', 'migrations', '-e', 'production', '--json' ]);
            const data = { environment: 'production', origin: ORIGIN, migrations: MIGRATIONS };

            assertEqual(0, code);
            assertEqual(JSON.stringify({ ok: true, command: 'admin migrations', data }), stdout.trimEnd());
            assertEqual(renderMigrationList(data), stderr);
            assertNoKey(stdout, stderr);
        });

        it('puts a batch in the --json envelope', async () => {
            const { code, stdout } = await runInProject([ 'admin', 'migrations', '-e', 'production', '--run', ID, '--json' ]);
            const envelope = JSON.parse(stdout);

            assertEqual(0, code);
            assertEqual(JSON.stringify({
                environment: 'production',
                origin: ORIGIN,
                migration: { id: ID, status: 'applied' },
                batch: { dryRun: false, done: true, cursor: null, stats: { pages: 3 } },
            }), JSON.stringify(envelope.data));
            assertNoKey(stdout);
        });

        it('exits 25, 26, and 27 with the refusal\'s data in the envelope', async () => {
            const error = (status, apiCode) => createAdminApiError(`HTTP ${ status }`, {
                status,
                errors: [ { status: String(status), code: apiCode, detail: 'refused' } ],
                method: 'POST',
                url: ORIGIN,
                attempts: 1,
            });

            const cases = [
                [ { runMigration: () => throwError(error(404, 'NOT_FOUND_ERROR')) }, 25, 'MigrationNotFound', { id: ID } ],
                [ { runMigration: () => throwError(error(409, 'MigrationAlreadyAppliedError')) }, 26, 'MigrationConflict', { id: ID, conflict: 'already-applied' } ],
                [
                    {
                        runMigration: () => throwError(error(500, 'INTERNAL_SERVER_ERROR')),
                        listMigrations: () => [ { ...MIGRATIONS[0], status: 'failed', error: 'Boom.' } ],
                    },
                    27,
                    'MigrationFailed',
                    { id: ID, status: 'failed', error: 'Boom.' },
                ],
            ];

            for (const [ answers, exitCode, name, data ] of cases) {
                // eslint-disable-next-line no-await-in-loop
                const { code, stdout } = await runInProject([ 'admin', 'migrations', '-e', 'production', '--run', ID, '--json' ], answers);
                const envelope = JSON.parse(stdout);

                assertEqual(exitCode, code);
                assertEqual(false, envelope.ok);
                assertEqual(name, envelope.error.code);
                assertEqual(exitCode, envelope.error.exitCode);
                assertEqual(JSON.stringify(data), JSON.stringify(envelope.data));
            }
        });

        it('exits 2 for an option misuse', async () => {
            const { code, stdout } = await runInProject([ 'admin', 'migrations', '-e', 'production', '--force', '--json' ]);
            const envelope = JSON.parse(stdout);

            assertEqual(2, code);
            assertEqual('UsageError', envelope.error.code);
        });
    });
});

function throwError(error) {
    throw error;
}
