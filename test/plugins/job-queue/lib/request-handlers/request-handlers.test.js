import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import { getJob } from '../../../../../plugins/job-queue/lib/request-handlers/get-job.js';
import { listJobSchedules } from '../../../../../plugins/job-queue/lib/request-handlers/list-job-schedules.js';
import { listJobs } from '../../../../../plugins/job-queue/lib/request-handlers/list-jobs.js';
import { retryJob } from '../../../../../plugins/job-queue/lib/request-handlers/retry-job.js';
import { ConflictError, NotFoundError, ValidationError } from '../../../../../kixx/errors/mod.js';


const ID = '0b9f6f0e-6d0f-4c35-9a53-5b1c1f6f0a11';
const OTHER_ID = '7d3c2a44-1f0e-4b7e-8f57-2f6f7a1c9e02';

const JOB = {
    id: ID,
    name: 'one',
    key: null,
    scheduleName: null,
    payload: { a: 1 },
    status: 'failed',
    attempt: 5,
    maxAttempts: 5,
    runAt: '2026-03-10T00:00:00.000Z',
    scheduledFor: null,
    createdAt: '2026-03-10T00:00:00.000Z',
    updatedAt: '2026-03-10T00:01:00.000Z',
    finishedAt: '2026-03-10T00:01:00.000Z',
    lastError: { name: 'OperationalError', message: 'nope', expected: true },
};

function makeContext(queue) {
    return { getService: (name) => {
        assertEqual('JobQueue', name);
        return queue;
    } };
}

function makeResponse() {
    return { respondWithJSON: (status, body, options) => ({ status, body, options }) };
}

function catchAsync(promise) {
    return promise.then(() => null, (error) => error);
}


describe('job-queue request handlers', ({ describe }) => {

    describe('listJobs', ({ it }) => {
        it('passes validated filters and returns resources with the cursor', async () => {
            let received;
            const queue = { list: async (_context, options) => {
                received = options;
                return { jobs: [ JOB ], cursor: 'next' };
            } };

            const result = await listJobs(
                makeContext(queue),
                { queryParams: { status: 'failed', name: 'one', limit: '10', cursor: 'abc' } },
                makeResponse(),
            );

            assertEqual('failed', received.status);
            assertEqual('one', received.name);
            assertEqual(10, received.limit);
            assertEqual('abc', received.cursor);
            assertEqual(200, result.status);
            assertEqual('Job', result.body.data[0].type);
            assertEqual(ID, result.body.data[0].id);
            assertEqual('one', result.body.data[0].attributes.name);
            assertEqual('next', result.body.meta.cursor);
            assertEqual('application/vnd.api+json', result.options.contentType);
        });

        it('rejects an unknown status and out-of-range limits with 400', async () => {
            const context = makeContext({ list: async () => ({ jobs: [], cursor: null }) });

            for (const queryParams of [ { status: 'bogus' }, { limit: '0' }, { limit: '201' }, { limit: 'x' }, { name: [ 'a', 'b' ] } ]) {
                const error = await catchAsync(listJobs(context, { queryParams }, makeResponse()));

                assertEqual('BadRequestError', error.name, JSON.stringify(queryParams));
            }
        });

        it('maps an invalid cursor from the service to 400', async () => {
            const context = makeContext({ list: async () => {
                throw new ValidationError('Invalid cursor.');
            } });
            const error = await catchAsync(listJobs(context, { queryParams: { cursor: 'x' } }, makeResponse()));

            assertEqual('BadRequestError', error.name);
        });
    });

    describe('getJob', ({ it }) => {
        it('returns the job', async () => {
            const queue = { get: async (_context, id) => (id === ID ? JOB : null) };
            const result = await getJob(makeContext(queue), { pathnameParams: { id: ID } }, makeResponse());

            assertEqual(ID, result.body.data.id);
        });

        it('throws NotFoundError for a missing job', async () => {
            const queue = { get: async () => null };
            const error = await catchAsync(getJob(makeContext(queue), { pathnameParams: { id: OTHER_ID } }, makeResponse()));

            assert(error instanceof NotFoundError);
        });
    });

    describe('retryJob', ({ it }) => {
        it('returns the re-queued job', async () => {
            const queue = { retry: async (_context, id) => ({ ...JOB, id, status: 'pending', attempt: 0 }) };
            const result = await retryJob(makeContext(queue), { pathnameParams: { id: ID } }, makeResponse());

            assertEqual('pending', result.body.data.attributes.status);
        });

        it('lets service NotFoundError and ConflictError propagate', async () => {
            for (const ErrorClass of [ NotFoundError, ConflictError ]) {
                const queue = { retry: async () => {
                    throw new ErrorClass('nope');
                } };
                const error = await catchAsync(retryJob(makeContext(queue), { pathnameParams: { id: OTHER_ID } }, makeResponse()));

                assert(error instanceof ErrorClass);
            }
        });
    });

    describe('an id that isn\'t a UUID', ({ it }) => {
        it('is a 404 that never reaches the queue', async () => {
            const context = { getService: () => {
                throw new Error('the queue was asked');
            } };

            for (const id of [ 'job-1', 'schedules', 'a\u0000b', `${ ID }\n`, `${ ID }%00`, '' ]) {
                for (const handler of [ getJob, retryJob ]) {
                    const error = await catchAsync(handler(context, { pathnameParams: { id } }, makeResponse()));

                    assertEqual(404, error.httpStatusCode, JSON.stringify(id));
                }
            }
        });
    });

    describe('listJobSchedules', ({ it }) => {
        it('returns schedules keyed by name', async () => {
            const queue = { listSchedules: async () => [ {
                name: 'example-noop-heartbeat',
                cron: '*/15 * * * *',
                nextRunAt: '2026-03-10T00:15:00.000Z',
                lastEnqueuedAt: null,
                lastJobId: null,
            } ] };
            const result = await listJobSchedules(makeContext(queue), {}, makeResponse());

            assertEqual('JobSchedule', result.body.data[0].type);
            assertEqual('example-noop-heartbeat', result.body.data[0].id);
            assertEqual('2026-03-10T00:15:00.000Z', result.body.data[0].attributes.nextRunAt);
        });
    });
});
