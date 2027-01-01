/**
 * The real `kixx-dev admin jobs`, run as a child process the way an operator
 * runs it, against a real server of a copy of the built test app: list a
 * failed job, show it, retry it, list the schedules, and meet the refusals
 * (CLI-5).
 *
 * The server runs the copy with production settings and a data directory of
 * its own. The integration-probe plugin's route enqueues the jobs.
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
    sleep,
    startLocalServer,
} from '../test-helpers/local-server.js';


const KIXX_DEV = fileURLToPath(new URL('../../../devkit/kixx-dev.js', import.meta.url));

// Two `kixx-dev` runs must end inside a block's 10 seconds.
const KIXX_DEV_TIMEOUT_MS = 4500;

const SUCCEEDS = 'integration-probe-succeeds';
const FAILS = 'integration-probe-fails';

// A server looks for due jobs every second.
const FINISH_TIMEOUT_MS = 4000;


describeOnTarget([ 'local' ], 'local: kixx-dev admin jobs', ({ before, after, it }) => {
    const runtime = getRuntimeCommand(process);

    let projectDirectory = null;
    let childEnvironment = null;
    let server = null;

    // Two jobs that failed, the older one first, and one that completed.
    let failed = null;
    let newer = null;
    let completed = null;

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

    step('two jobs fail and one completes', async () => {
        failed = await runJob(FAILS);
        [ newer, completed ] = await Promise.all([ runJob(FAILS), runJob(SUCCEEDS) ]);

        assertEqual('failed failed completed', [ failed, newer, completed ].map(({ status }) => status).join(' '));
    });

    step('lists the failed jobs, and no other, newest first, with --status failed', async () => {
        const listed = dataOf(await kixxDev([ 'admin', 'jobs', '-e', 'production', '--status', 'failed' ]));

        assertEqual('production', listed.environment);
        assertEqual(server.origin, listed.origin);
        assertEqual(
            `${ newer.id } ${ FAILS } failed, ${ failed.id } ${ FAILS } failed`,
            listed.jobs.map(({ id, name, status }) => `${ id } ${ name } ${ status }`).join(', '),
        );
        assertEqual(null, listed.cursor);
    });

    step('lists one page at a time, and the cursor leads to the next', async () => {
        const args = [ 'admin', 'jobs', '-e', 'production', '--limit', '1', '--name' ];
        const first = dataOf(await kixxDev([ ...args, FAILS ]));

        assertEqual(newer.id, first.jobs.map(({ id }) => id).join(','));

        const second = dataOf(await kixxDev([ ...args, FAILS, '--cursor', first.cursor ]));

        assertEqual(failed.id, second.jobs.map(({ id }) => id).join(','));
    });

    step('--show prints the job with its last error, and --schedules the declared schedule', async () => {
        const { job } = dataOf(await kixxDev([ 'admin', 'jobs', '-e', 'production', '--show', failed.id ]));

        assertEqual(`${ failed.id } ${ FAILS } failed`, `${ job.id } ${ job.name } ${ job.status }`);
        assertEqual('OperationalError', job.lastError?.name);

        const { schedules } = dataOf(await kixxDev([ 'admin', 'jobs', '-e', 'production', '--schedules' ]));

        assertEqual('integration-probe-scheduled */15 * * * *', schedules.map(({ name, cron }) => `${ name } ${ cron }`).join(', '));
    });

    step('--retry queues the failed job, which runs again', async () => {
        const { job } = dataOf(await kixxDev([ 'admin', 'jobs', '-e', 'production', '--retry', failed.id ]));

        assertEqual(failed.id, job.id);
        assert(job.runAt > failed.runAt, 'the job is not due again');

        const again = await waitUntilFinished(failed.id, FINISH_TIMEOUT_MS);

        assertEqual(job.runAt, again.runAt);
        assertEqual('failed', again.status);
    });

    step('a job that has completed is not retried (exit 34), and an unknown one is refused (exit 33)', async () => {
        const conflict = refusalOf(await kixxDev([ 'admin', 'jobs', '-e', 'production', '--retry', completed.id ]), 34, 'JobConflict');

        assertEqual(completed.id, conflict.data?.id);

        const unknown = crypto.randomUUID();
        const missing = refusalOf(await kixxDev([ 'admin', 'jobs', '-e', 'production', '--show', unknown ]), 33, 'JobNotFound');

        assertEqual(unknown, missing.data?.id);
    });

    // Enqueues a job and resolves it once it has finished.
    async function runJob(name) {
        const response = await server.fetch('/integration-probe/jobs', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name }),
        });

        assertEqual(201, response.status);

        return await waitUntilFinished((await response.json()).id, FINISH_TIMEOUT_MS);
    }

    async function waitUntilFinished(id, timeoutMs) {
        const deadline = Date.now() + timeoutMs;

        for (;;) {
            // eslint-disable-next-line no-await-in-loop
            const response = await server.fetch(`/admin-api/v1/jobs/${ id }`);

            assertEqual(200, response.status);

            // eslint-disable-next-line no-await-in-loop
            const { data } = await response.json();

            if (data.attributes.finishedAt !== null) {
                return { id, ...data.attributes };
            }

            assert(Date.now() < deadline, `the job ${ id } is still ${ data.attributes.status } after ${ timeoutMs } ms`);

            // eslint-disable-next-line no-await-in-loop
            await sleep(100);
        }
    }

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
