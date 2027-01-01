import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';

import { createAdminApiError } from '../../../lib/admin/admin-api-error.js';
import {
    listJobs,
    listJobSchedules,
    renderJob,
    renderJobList,
    renderRetry,
    renderScheduleList,
    retryJob,
    showJob,
} from '../../../lib/admin/jobs.js';
import { describeError } from '../../../lib/exit-codes.js';


const ORIGIN = 'https://www.example.com';
const TARGET = Object.freeze({ environment: 'production', origin: ORIGIN, deployKeySource: 'secrets-file' });
const ID = '0b9f6f0e-6d0f-4c35-9a53-5b1c1f6f0a11';

const JOB = Object.freeze({
    id: ID,
    name: 'send-digest',
    key: null,
    scheduleName: null,
    payload: { userId: 7 },
    status: 'failed',
    attempt: 5,
    maxAttempts: 5,
    runAt: '2026-12-31T09:00:00.000Z',
    scheduledFor: null,
    createdAt: '2026-12-31T08:00:00.000Z',
    updatedAt: '2026-12-31T09:00:01.000Z',
    finishedAt: '2026-12-31T09:00:01.000Z',
    lastError: { name: 'OperationalError', message: 'nope', stack: 'OperationalError: nope\n    at send', expected: true },
});

// What the client throws for an answer of the server.
function apiError(status, code, detail = 'refused') {
    return createAdminApiError(`Admin API returned HTTP ${ status }`, {
        status,
        errors: code ? [ { status: String(status), code, detail } ] : [],
        method: 'GET',
        url: `${ ORIGIN }/admin-api/v1/jobs`,
        attempts: 1,
    });
}

// A client whose every method throws `error`, and records what it was asked.
function makeFailingClient(error) {
    const calls = [];
    const fail = (method) => async (...args) => {
        calls.push({ method, args });
        throw error;
    };

    return {
        calls,
        listJobs: fail('listJobs'),
        getJob: fail('getJob'),
        retryJob: fail('retryJob'),
        listJobSchedules: fail('listJobSchedules'),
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


describe('admin/jobs', ({ describe }) => {

    describe('answers', ({ it }) => {
        it('names the environment and its origin beside what the server sent', async () => {
            const client = {
                listJobs: async (filters) => ({ jobs: [ { ...JOB, filters } ], cursor: 'c-2' }),
                getJob: async (id) => ({ ...JOB, id }),
                retryJob: async (id) => ({ ...JOB, id, status: 'pending' }),
                listJobSchedules: async () => [ { id: 'send-digest', cron: '0 9 * * *', nextRunAt: JOB.runAt, lastEnqueuedAt: null, lastJobId: null } ],
            };

            const list = await listJobs({ client, target: TARGET, filters: { status: 'failed' } });
            const shown = await showJob({ client, target: TARGET, id: ID });
            const retried = await retryJob({ client, target: TARGET, id: ID });
            const schedules = await listJobSchedules({ client, target: TARGET });

            assertEqual('environment,origin,jobs,cursor', Object.keys(list).join(','));
            assertEqual('failed', list.jobs[0].filters.status);
            assertEqual('c-2', list.cursor);
            assertEqual(JSON.stringify({ environment: 'production', origin: ORIGIN, job: JOB }), JSON.stringify(shown));
            assertEqual('pending', retried.job.status);
            assertEqual(JSON.stringify({
                environment: 'production',
                origin: ORIGIN,
                schedules: [ { name: 'send-digest', cron: '0 9 * * *', nextRunAt: JOB.runAt, lastEnqueuedAt: null, lastJobId: null } ],
            }), JSON.stringify(schedules));
        });
    });

    describe('refusals', ({ it }) => {
        it('reads a 404 for either list as no jobs endpoint, naming the plugin', async () => {
            for (const fn of [ listJobs, listJobSchedules ]) {
                const error = await catchError(() => fn({ client: makeFailingClient(apiError(404, 'NOT_FOUND_ERROR')), target: TARGET }));

                assertEqual('ServerUnreachableError', error.code);
                assertEqual(2, describeError(error).exitCode);
                assertMatches('No jobs endpoint answered at https://www.example.com', error.message);
                assertMatches('job-queue plugin', error.message);
            }
        });

        it('reads a 404 for an id as no such job, which may have been purged', async () => {
            for (const fn of [ showJob, retryJob ]) {
                const error = await catchError(() => fn({ client: makeFailingClient(apiError(404, 'NOT_FOUND_ERROR')), target: TARGET, id: ID }));

                assertEqual('JobNotFound', error.code);
                assertEqual(33, describeError(error).exitCode);
                assertEqual(JSON.stringify({ id: ID }), JSON.stringify(error.data));
                assertMatches(`No job "${ ID }"`, error.message);
                assertMatches('may have been purged', error.message);
                assertMatches('"kixx-dev admin jobs -e production"', error.message);
            }
        });

        it('never asks the server for an id that isn\'t a UUID', async () => {
            for (const id of [ 'schedules', '.', '..', 'job-1', `${ ID }/retry`, `${ ID }\n` ]) {
                for (const fn of [ showJob, retryJob ]) {
                    const client = makeFailingClient(new Error('the server was asked'));
                    const error = await catchError(() => fn({ client, target: TARGET, id }));

                    assertEqual('JobNotFound', error.code);
                    assertEqual(id, error.data.id);
                    assertEqual(0, client.calls.length);
                }
            }
        });

        it('quotes why a job can\'t be retried', async () => {
            const client = makeFailingClient(apiError(409, 'CONFLICT_ERROR', 'only failed jobs can be retried'));
            const error = await catchError(() => retryJob({ client, target: TARGET, id: ID }));

            assertEqual('JobConflict', error.code);
            assertEqual(34, describeError(error).exitCode);
            assertEqual(JSON.stringify({ id: ID }), JSON.stringify(error.data));
            assertMatches('only failed jobs can be retried', error.message);
        });

        it('quotes why the site refused a filter', async () => {
            const client = makeFailingClient(apiError(400, 'BAD_REQUEST_ERROR', 'Query parameter "limit" must be an integer from 1 to 200.'));
            const error = await catchError(() => listJobs({ client, target: TARGET, filters: { limit: '0' } }));

            assertEqual('UsageError', error.code);
            assertMatches('refused a filter: Query parameter "limit" must be an integer from 1 to 200.', error.message);
        });

        it('says that a retry with no answer may have been queued', async () => {
            const client = makeFailingClient(apiError(null, null));

            const retry = await catchError(() => retryJob({ client, target: TARGET, id: ID }));
            const show = await catchError(() => showJob({ client, target: TARGET, id: ID }));

            assertEqual('ServerUnreachableError', retry.code);
            assertMatches('may have been queued', retry.message);
            assertMatches(`--show ${ ID }`, retry.message);
            assertEqual('ServerUnreachableError', show.code);
            assertEqual(false, show.message.includes('queued'));
        });

        it('turns a refused key and an overload into the shared refusals, and passes the rest on', async () => {
            const unknown = apiError(500, 'INTERNAL_SERVER_ERROR');
            const calls = [
                (client) => listJobs({ client, target: TARGET }),
                (client) => listJobSchedules({ client, target: TARGET }),
                (client) => showJob({ client, target: TARGET, id: ID }),
                (client) => retryJob({ client, target: TARGET, id: ID }),
            ];

            for (const call of calls) {
                assertEqual('DeployKeyRejectedError', (await catchError(() => call(makeFailingClient(apiError(401, 'DeployKeyRequired'))))).code);
                assertEqual('ServerOverloadedError', (await catchError(() => call(makeFailingClient(apiError(503, null))))).code);
                assertEqual(unknown, await catchError(() => call(makeFailingClient(unknown))));
            }
        });
    });

    describe('rendering', ({ it }) => {
        const PAGE = { environment: 'production', jobs: [ JOB ], cursor: 'WzEsImEiXQ' };

        it('renders the jobs as a table', () => {
            assertEqual(
                [
                    'ID                                    NAME         STATUS  ATTEMPT  RUN AT',
                    `${ ID }  send-digest  failed  5/5      2026-12-31T09:00:00.000Z`,
                    '',
                ].join('\n'),
                renderJobList({ ...PAGE, cursor: null }),
            );
            assertEqual('No jobs found.\n', renderJobList({ ...PAGE, jobs: [], cursor: null }));
        });

        it('ends with the command for the next page, with the same filters', () => {
            const last = (...args) => renderJobList(...args).split('\n').at(-2);

            assertEqual('Next: kixx-dev admin jobs -e production --cursor WzEsImEiXQ', last(PAGE));
            assertEqual(
                'Next: kixx-dev admin jobs -e production --status failed --name send-digest --limit 10 --cursor WzEsImEiXQ',
                last(PAGE, { filters: { cursor: 'WzAsImIiXQ', limit: '10', name: 'send-digest', status: 'failed' } }),
            );
            assertEqual(
                'Next: kixx-dev admin jobs -e production --name \'it\'\\\'\'s $HOME\' --cursor WzEsImEiXQ \'/work/my site\'',
                last(PAGE, { filters: { name: 'it\'s $HOME' }, directory: '/work/my site' }),
            );
        });

        it('renders the schedules as a table', () => {
            const schedule = { name: 'send-digest', cron: '0 9 * * *', nextRunAt: JOB.runAt, lastEnqueuedAt: null, lastJobId: null };

            assertEqual(
                [
                    'NAME         CRON (UTC)  NEXT RUN                  LAST ENQUEUED  LAST JOB',
                    'send-digest  0 9 * * *   2026-12-31T09:00:00.000Z  none           none',
                    '',
                ].join('\n'),
                renderScheduleList({ schedules: [ schedule ] }),
            );
            assertEqual('No schedules are declared.\n', renderScheduleList({ schedules: [] }));
        });

        it('renders every field of a job, the payload as JSON, and the last error with its stack', () => {
            const text = renderJob(JOB);

            for (const name of Object.keys(JOB).filter((key) => key !== 'id')) {
                assert(text.includes(`\n  ${ name }:`), name);
            }

            assert(text.startsWith(`Job ${ ID }:\n`), text);
            assertMatches('\n  key: none\n', text);
            assertMatches('\n  payload: {"userId":7}\n', text);
            assert(text.endsWith([
                '  lastError:',
                '    name: OperationalError',
                '    message: nope',
                '    expected: true',
                '    stack:',
                '      OperationalError: nope',
                '          at send',
                '',
            ].join('\n')), text);
            assertMatches('\n  lastError: none\n', renderJob({ ...JOB, lastError: null }));
        });

        it('names the job it queued, and how to look at it', () => {
            assertEqual(
                `Queued job ${ ID } (send-digest) again.\n\nTo see how it went: kixx-dev admin jobs -e production --show ${ ID }\n`,
                renderRetry({ environment: 'production', job: JOB }),
            );
        });
    });
});
