/**
 * The real `kixx-dev admin migrations`, run as a child process the way an
 * operator runs it, against a real server of a copy of the built test app:
 * list the migrations the integration-probe plugin declares, dry-run one,
 * run both for real, one of them over two batches, and meet the refusals.
 *
 * The server runs the copy with production settings and a data directory of
 * its own, so its ledger starts empty on every run.
 *
 * The steps run in order and each needs what the one before left. A step is
 * a block of its own, with at most two `kixx-dev` runs, because every block
 * gets 10 seconds.
 *
 * The deploy key is a secret. It reaches `kixx-dev` in its environment only,
 * and nothing here prints it or puts it in an assertion message.
 */
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { assert, assertEqual, assertFalsy } from 'kixx-assert';
import { getRuntimeCommand } from '../../lib/server-process.js';
import { describeOnTarget } from '../test-helpers/target.js';
import { runCommand } from '../test-helpers/run-command.js';
import {
    copyBuild,
    createServerEnvironment,
    removeDirectory,
    startLocalServer,
} from '../test-helpers/local-server.js';


const KIXX_DEV = fileURLToPath(new URL('../../../devkit/kixx-dev.js', import.meta.url));

// Two `kixx-dev` runs must end inside a block's 10 seconds.
const KIXX_DEV_TIMEOUT_MS = 4500;

const CREATE = '2026-12-18-create-probe-rows';
const FILL = '2026-12-18-fill-probe-rows';


describeOnTarget([ 'local' ], 'local: kixx-dev admin migrations', ({ before, after, it }) => {
    const runtime = getRuntimeCommand(process);

    let projectDirectory = null;
    let childEnvironment = null;
    let server = null;

    let lastRun = null;
    let failedStep = null;

    before(async () => {
        projectDirectory = await copyBuild();
        server = await startLocalServer({ projectDirectory });

        // The runner's own environment, without the integration suite's
        // variables (the target's deploy key among them).
        childEnvironment = Object.fromEntries(Object.entries(createServerEnvironment(process.env)).filter(([ name ]) => {
            return name !== 'KIXX_DEPLOY_KEY';
        }));
    });

    after(async () => {
        await server?.close();

        if (projectDirectory) {
            await removeDirectory(projectDirectory);
        }
    });

    step('env create records the server\'s origin', async () => {
        const created = dataOf(await kixxDev([ 'env', 'create', 'production', '--origin', server.origin ]));

        assertEqual(server.origin, created.origin);
    });

    step('lists both migrations of the probe, pending', async () => {
        const listed = dataOf(await kixxDev([ 'admin', 'migrations', '-e', 'production' ]));

        assertEqual('production', listed.environment);
        assertEqual(server.origin, listed.origin);
        assertEqual(
            `${ CREATE } integration-probe pending, ${ FILL } integration-probe pending`,
            listed.migrations.map(({ id, owner, status }) => `${ id } ${ owner } ${ status }`).join(', '),
        );
    });

    step('a dry run writes nothing, and a real run applies the table migration', async () => {
        const dryRun = dataOf(await kixxDev([ 'admin', 'migrations', '-e', 'production', '--run', CREATE, '--dry-run' ]));

        assertEqual(true, dryRun.batch.dryRun);
        assertEqual(true, dryRun.batch.done);

        const applied = dataOf(await kixxDev([ 'admin', 'migrations', '-e', 'production', '--run', CREATE ]));

        assertEqual(false, applied.batch.dryRun);
        assertEqual(true, applied.batch.done);
        assertEqual(`${ CREATE } applied`, `${ applied.migration.id } ${ applied.migration.status }`);
    });

    step('the fill migration runs in two batches', async () => {
        const first = dataOf(await kixxDev([ 'admin', 'migrations', '-e', 'production', '--run', FILL ]));

        assertEqual(false, first.batch.done);
        assertEqual('running', first.migration.status);

        const second = dataOf(await kixxDev([ 'admin', 'migrations', '-e', 'production', '--run', FILL ]));

        assertEqual(true, second.batch.done);
        assertEqual('applied', second.migration.status);
    });

    step('the list shows both applied, with the fill migration\'s stats', async () => {
        const listed = dataOf(await kixxDev([ 'admin', 'migrations', '-e', 'production' ]));
        const fill = listed.migrations.find(({ id }) => id === FILL);

        assertEqual('applied,applied', listed.migrations.map(({ status }) => status).join(','));
        assertEqual(2, fill.batchCount);
        assertEqual(3, fill.stats?.rows);
    });

    step('an applied migration is refused without --force (exit 26), and runs again with it', async () => {
        const refused = refusalOf(await kixxDev([ 'admin', 'migrations', '-e', 'production', '--run', CREATE ]), 26, 'MigrationConflict');

        assertEqual('already-applied', refused.data?.conflict);

        const forced = dataOf(await kixxDev([ 'admin', 'migrations', '-e', 'production', '--run', CREATE, '--force' ]));

        assertEqual('applied', forced.migration.status);
    });

    step('a migration nobody declares is refused (exit 25)', async () => {
        refusalOf(await kixxDev([ 'admin', 'migrations', '-e', 'production', '--run', '2026-01-01-not-declared' ]), 25, 'MigrationNotFound');
    });

    // A step, as a test of its own. One that fails stops the ones after it,
    // and its error shows the step's last `kixx-dev` run.
    function step(name, fn) {
        it(name, async () => {
            assert(failedStep === null, `Not run: it needs what the step "${ failedStep }" left, and that step failed`);

            lastRun = null;

            try {
                await fn();
            } catch (error) {
                failedStep = name;

                throw lastRun ? describeFailure(error, lastRun) : error;
            }
        });
    }

    // Runs `kixx-dev <args> --json <project>` with the deploy key in its
    // environment, and checks the key shows up in nothing it wrote.
    async function kixxDev(args) {
        let result = null;
        let failure = null;

        try {
            result = await runCommand({
                command: runtime.command,
                args: [ ...runtime.args, KIXX_DEV, ...args, '--json', projectDirectory ],
                cwd: projectDirectory,
                env: { ...childEnvironment, KIXX_DEPLOY_KEY: server.deployKey.key },
                timeout: KIXX_DEV_TIMEOUT_MS,
            });
        } catch (error) {
            failure = error;
        }

        // A run that was killed at its timeout: what it wrote says how far it
        // got. The new error has no cause, because the runner prints a cause
        // with its output as it is.
        if (failure) {
            throw new Error(redact([
                failure.message,
                `stdout: ${ failure.stdout?.trim() || '(nothing)' }`,
                `stderr: ${ failure.stderr?.trim() || '(nothing)' }`,
            ].join('\n')));
        }

        let envelope = null;

        try {
            envelope = JSON.parse(result.stdout);
        } catch {
            // Not the one JSON object: describeRun() shows what it wrote.
        }

        lastRun = { args, envelope, ...result };

        assertFalsy(result.stdout.includes(server.deployKey.key), 'kixx-dev wrote the deploy key to stdout');
        assertFalsy(result.stderr.includes(server.deployKey.key), 'kixx-dev wrote the deploy key to stderr');

        return lastRun;
    }

    function redact(text) {
        return server ? text.replaceAll(server.deployKey.key, '[a deploy key]') : text;
    }

    function describeFailure(error, { args, exitCode, stdout, stderr }) {
        const described = new Error(redact([
            error.message,
            '',
            'The step\'s last kixx-dev run:',
            `kixx-dev ${ args.join(' ') }`,
            `exit code: ${ exitCode }`,
            `stdout: ${ stdout.trim() || '(nothing)' }`,
            `stderr: ${ stderr.trim() || '(nothing)' }`,
        ].join('\n')));

        described.name = error.name;

        return described;
    }
});


// The data of a run that succeeded.
function dataOf(run) {
    assertEqual(0, run.exitCode, 'the exit code');
    assertEqual(true, run.envelope?.ok, 'the envelope\'s "ok"');
    assert(run.envelope.data, 'the envelope has no data');

    return run.envelope.data;
}

// The envelope of a run that was refused.
function refusalOf(run, exitCode, errorCode) {
    assertEqual(exitCode, run.exitCode, 'the exit code');
    assertEqual(false, run.envelope?.ok, 'the envelope\'s "ok"');
    assertEqual(errorCode, run.envelope.error?.code, 'the envelope\'s error code');
    assertEqual(exitCode, run.envelope.error?.exitCode, 'the envelope\'s exit code');

    return run.envelope;
}
