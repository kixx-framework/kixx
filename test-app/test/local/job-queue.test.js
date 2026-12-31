/**
 * SIGTERM while a job runs: the server lets the job finish, records it, and
 * exits 0 (PLUG-2).
 *
 * The steps run in order and each needs what the one before left. Each has
 * 10 seconds of its own.
 */
import { assert, assertEqual } from 'kixx-assert';
import { describeOnTarget } from '../test-helpers/target.js';
import { makeTemporaryDirectory, removeDirectory, report, sleep, startLocalServer, tail } from '../test-helpers/local-server.js';


// It runs for four seconds (integration-probe/jobs/slow.js), and the queue's
// drain waits for eight.
const SLOW_JOB = 'integration-probe-slow';

const START_TIMEOUT_MS = 3500;
const EXIT_TIMEOUT_MS = 6000;


describeOnTarget([ 'local' ], 'local: job queue shutdown', ({ before, after, it }) => {
    let dataDirectory = null;
    let first = null;
    let second = null;

    let id = null;
    let signalledAt = null;
    let exitedAt = null;

    before(async () => {
        dataDirectory = await makeTemporaryDirectory();
        first = await startLocalServer({ dataDirectory });
    });

    after(async () => {
        await first?.close();
        await second?.close();

        if (dataDirectory) {
            await removeDirectory(dataDirectory);
        }
    });

    it('exits 0 on SIGTERM while a job runs', async () => {
        const response = await first.fetch('/integration-probe/jobs', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: SLOW_JOB }),
        });

        assertEqual(201, response.status);

        ({ id } = await response.json());

        const deadline = Date.now() + START_TIMEOUT_MS;
        let { status } = await readJob(first);

        while (status === 'pending' && Date.now() < deadline) {
            // eslint-disable-next-line no-await-in-loop
            await sleep(100);

            // eslint-disable-next-line no-await-in-loop
            ({ status } = await readJob(first));
        }

        assertEqual('running', status);

        signalledAt = new Date().toISOString();
        first.signal('SIGTERM');

        const exit = await first.exitWithin(EXIT_TIMEOUT_MS);

        assert(exit, `the server was still running ${ EXIT_TIMEOUT_MS } ms after SIGTERM`);

        exitedAt = new Date().toISOString();

        assertEqual(0, exit.code, tail(exit.output));
        assertEqual(null, exit.signal);
    });

    // A second server reads what the first recorded. It can't have run the
    // job itself: that would be a second attempt, and a later time.
    it('had let the job finish, and recorded it, before it exited', async () => {
        assert(exitedAt, 'Not run: the first server did not exit');

        second = await startLocalServer({ dataDirectory, deployKey: first.deployKey });

        const { status, attempt, finishedAt } = await readJob(second);

        assertEqual('completed', status);
        assertEqual(1, attempt);
        assert(finishedAt > signalledAt, `the job finished at ${ finishedAt }, before the signal at ${ signalledAt }`);
        assert(finishedAt <= exitedAt, `the job finished at ${ finishedAt }, after the exit at ${ exitedAt }`);

        report(`[local: job queue shutdown] signal ${ signalledAt }, job finished ${ finishedAt }, exit ${ exitedAt }`);
    });

    async function readJob(server) {
        const response = await server.fetch(`/admin-api/v1/jobs/${ id }`);

        assertEqual(200, response.status);

        return (await response.json()).data.attributes;
    }
});
