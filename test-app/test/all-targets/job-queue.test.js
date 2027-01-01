/**
 * The job queue on its real platform: a delayed job starts with no request
 * to help it, a job that times out is recorded and harms nothing else, and a
 * deploy key holder lists, reads, and retries jobs over HTTP (DATA-4, ADM-12).
 *
 * The queue has no HTTP enqueue of its own, so the integration-probe plugin's
 * route enqueues that plugin's own jobs.
 *
 * The target's queue outlives a run and other tests use it, so nothing here
 * assumes that it is empty: every job is found by its id. A run leaves its
 * jobs behind until the queue's retention deletes them.
 */
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { fetchWithDeployKey, getBaseUrl } from '../test-helpers/target.js';
import { sleep } from '../test-helpers/local-server.js';


const JOBS_API = '/admin-api/v1/jobs';
const ENQUEUE = '/integration-probe/jobs';
const ENVIRONMENT = '/integration-probe/environment';
const JSON_API = 'application/vnd.api+json';

const DELAY_SECONDS = 3;

// How long the test leaves the target alone: past the delay by more than a
// slow machine, or a slow alarm, should need.
const QUIET_MS = 8000;

// How long a test watches a job that is due. A server looks for one every
// second.
const FINISH_TIMEOUT_MS = 7000;
const POLL_INTERVAL_MS = 200;

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;


// PLUG-2, DATA-4. On Cloudflare only the Durable Object's alarm can start
// this job. The first read is one request after a silence, so no read before
// it can have started the job, or have revived a lost alarm.
describe('job-queue: a delayed job', ({ it }) => {
    let job = null;

    it('is recorded as pending, due in three seconds', async () => {
        const enqueued = await enqueue('integration-probe-succeeds', { delaySeconds: DELAY_SECONDS });

        assertEqual('pending', enqueued.status);
        assertEqual(true, enqueued.created);

        job = enqueued;
    });

    it('is left alone, with no request to the target, until well after it is due', async () => {
        assert(job, 'Not run: no job was enqueued');

        await sleep(QUIET_MS);
    });

    it('has run by the first request that follows, and not before it was due', async () => {
        assert(job, 'Not run: no job was enqueued');

        const { status, attempt, runAt, finishedAt } = await readJob(job.id);

        assertEqual('completed', status, 'the job did not run by itself');
        assertEqual(1, attempt);
        assertEqual(job.runAt, runAt);
        assert(finishedAt >= runAt, `the job finished at ${ finishedAt }, before it was due at ${ runAt }`);
    });
});


describe('job-queue: a job that times out', ({ it }) => {
    let timedOut = false;

    it('is recorded as JobTimeoutError', async () => {
        const { id } = await enqueue('integration-probe-times-out');
        const { status, attempt, lastError } = await waitUntilFinished(id);

        assertEqual('failed', status);
        assertEqual(1, attempt);
        assertEqual('JobTimeoutError', lastError.name);
        assertEqual(true, lastError.expected);

        timedOut = true;
    });

    // A server that took the timeout for a bug would shut down.
    it('leaves the site answering and the queue running', async () => {
        assert(timedOut, 'Not run: no job timed out');

        for (let i = 0; i < 4; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            await sleep(500);

            // eslint-disable-next-line no-await-in-loop
            const response = await fetchWithDeployKey(ENVIRONMENT);

            // eslint-disable-next-line no-await-in-loop
            await response.arrayBuffer();

            assertEqual(200, response.status);
        }

        const { id } = await enqueue('integration-probe-succeeds');

        assertEqual('completed', (await waitUntilFinished(id, 5000)).status);
    });
});


describe('job-queue: the jobs endpoints', ({ it }) => {
    let failedStep = null;
    let failed = null;

    step('a job reads back with its payload and its error', async () => {
        const payload = { run: crypto.randomUUID() };
        const { id } = await enqueue('integration-probe-fails', { payload });

        failed = { id, ...await waitUntilFinished(id) };

        assertEqual('integration-probe-fails', failed.name);
        assertEqual('failed', failed.status);
        assertEqual(payload.run, failed.payload.run);
        assertEqual('OperationalError', failed.lastError.name);
        assertEqual(true, failed.lastError.expected);
    });

    step('the list filters by status and name, and its cursor leads to an older job', async () => {
        const { id } = await enqueue('integration-probe-fails');

        await waitUntilFinished(id);

        const seen = [];
        let cursor = null;

        // The two are the newest failed jobs of this name, unless another run
        // uses the target at the same time.
        for (let page = 0; page < 10 && !seen.includes(failed.id); page += 1) {
            const after = cursor === null ? '' : `&cursor=${ encodeURIComponent(cursor) }`;

            // eslint-disable-next-line no-await-in-loop
            const { data, meta } = await getDocument(`${ JOBS_API }?status=failed&name=integration-probe-fails&limit=1${ after }`);

            assertEqual(1, data.length);
            assertEqual('Job integration-probe-fails failed', `${ data[0].type } ${ data[0].attributes.name } ${ data[0].attributes.status }`);

            seen.push(data[0].id);
            cursor = meta.cursor;
        }

        assert(seen.includes(id), 'the newer job is not in the list');
        assert(seen.includes(failed.id), 'the older job is not in the list');
        assert(seen.indexOf(id) < seen.indexOf(failed.id), 'the newer job is not first');
    });

    step('a failed job is retried, and runs again', async () => {
        const response = await fetchWithDeployKey(`${ JOBS_API }/${ failed.id }/retry`, { method: 'POST', headers: { accept: JSON_API } });
        const { data } = await response.json();

        assertEqual(200, response.status);
        assertEqual(failed.id, data.id);
        assert(data.attributes.status !== 'failed', 'the job is still failed');
        assert(data.attributes.runAt > failed.runAt, 'the job is not due again');

        const again = await waitUntilFinished(failed.id);

        assertEqual('failed', again.status);
        assertEqual(1, again.attempt);
        assertEqual(data.attributes.runAt, again.runAt);
        assert(again.finishedAt > failed.finishedAt, 'the job did not run again');
    });

    step('a completed job is not retried (409), and an unknown one is a 404', async () => {
        const { id } = await enqueue('integration-probe-succeeds');

        assertEqual('completed', (await waitUntilFinished(id)).status);
        assertEqual(409, await getStatus(`${ JOBS_API }/${ id }/retry`, { method: 'POST' }));

        const unknown = crypto.randomUUID();

        assertEqual(404, await getStatus(`${ JOBS_API }/${ unknown }/retry`, { method: 'POST' }));
        assertEqual(404, await getStatus(`${ JOBS_API }/${ unknown }`));
    });

    step('the declared schedule is listed, with its next quarter of an hour', async () => {
        const { data } = await getDocument(`${ JOBS_API }/schedules`);
        const schedule = data.find(({ id }) => id === 'integration-probe-scheduled');

        assert(schedule, 'the schedule is not listed');
        assertEqual('*/15 * * * *', schedule.attributes.cron);
        assertEqual(0, Date.parse(schedule.attributes.nextRunAt) % FIFTEEN_MINUTES_MS);
    });

    step('a request with no deploy key is refused', async () => {
        // A made-up client address, so the failure is counted against no
        // one else where the target trusts X-Forwarded-For.
        const [ a, b, c ] = crypto.getRandomValues(new Uint8Array(3));
        const response = await fetch(`${ getBaseUrl() }${ JOBS_API }`, {
            headers: { 'x-forwarded-for': `10.${ a }.${ b }.${ c }` },
            redirect: 'manual',
        });
        const body = await response.json();

        assertEqual(401, response.status);
        assertEqual('DeployKeyRequired', body.errors?.[0]?.code);
    });

    // A test that fails stops the ones after it, which need what it left.
    function step(name, fn) {
        it(name, async () => {
            assert(failedStep === null, `Not run: it needs what the step "${ failedStep }" left, and that step failed`);

            try {
                await fn();
            } catch (error) {
                failedStep = name;
                throw error;
            }
        });
    }
});


// What the queue recorded: `id`, `status`, `runAt`, and `created`.
async function enqueue(name, options = {}) {
    const response = await fetchWithDeployKey(ENQUEUE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, ...options }),
    });
    const text = await response.text();

    assertEqual(201, response.status, `POST ${ ENQUEUE }: ${ text.slice(0, 500) }`);

    return JSON.parse(text);
}

async function getDocument(pathname) {
    const response = await fetchWithDeployKey(pathname, { headers: { accept: JSON_API } });
    const text = await response.text();

    assertEqual(200, response.status, `GET ${ pathname }: ${ text.slice(0, 500) }`);

    return JSON.parse(text);
}

async function getStatus(pathname, init) {
    const response = await fetchWithDeployKey(pathname, init);

    await response.arrayBuffer();

    return response.status;
}

async function readJob(id) {
    return (await getDocument(`${ JOBS_API }/${ id }`)).data.attributes;
}

async function waitUntilFinished(id, timeoutMs = FINISH_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;

    let job = await readJob(id);

    while (job.finishedAt === null && Date.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop
        await sleep(POLL_INTERVAL_MS);

        // eslint-disable-next-line no-await-in-loop
        job = await readJob(id);
    }

    assert(job.finishedAt !== null, `the job ${ id } is still ${ job.status } after ${ timeoutMs } ms`);

    return job;
}
