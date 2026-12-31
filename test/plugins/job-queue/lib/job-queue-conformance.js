import { assert, assertEqual } from '../../../../kixx/assertions/mod.js';


/**
 * @typedef {import('../../../../plugins/job-queue/lib/job-queue-interface.js').JobQueueInterface} JobQueueInterface
 */

/**
 * @typedef {Object} JobQueueSubject
 * @property {JobQueueInterface} queue - The adapter under test. At least one
 *   job in its registry has a schedule, and the queue has read it.
 * @property {Object} context - The context to pass as each call's first argument.
 * @property {{succeeds: string, fails: string}} jobs - Two registered names.
 *   `succeeds` completes, with any payload. `fails` throws an expected error
 *   with a message and `retryable: false`.
 * @property {function(string): Promise<void>} settle - Resolves once the job
 *   with this id is completed or failed. How it waits is the target's business.
 */

/**
 * @callback MakeJobQueue
 * @returns {JobQueueSubject|Promise<JobQueueSubject>}
 */

const HOUR_SECONDS = 60 * 60;
const MAX_PAYLOAD_BYTES = 128 * 1024;

const JOB_FIELDS = [
    'attempt',
    'createdAt',
    'finishedAt',
    'id',
    'key',
    'lastError',
    'maxAttempts',
    'name',
    'payload',
    'runAt',
    'scheduleName',
    'scheduledFor',
    'status',
    'updatedAt',
];

/**
 * The shared job queue contract suite, run against every adapter.
 *
 * It covers only what the port promises on every platform. The loop, the
 * alarms, and several processes on one file belong in the adapter's own test
 * file, and so does the time a delayed job starts.
 *
 * This suite also runs on real platforms, against a queue that other work uses
 * and that runs due jobs by itself. So a test never assumes that the queue is
 * empty, that its jobs are next to each other in a list, or that a due job
 * hasn't started. A job that must stay pending is due in an hour. Before you
 * change it, read the rules for such suites in `test/README.md`, under "Shared
 * Conformance Suites".
 *
 * @param {Function} describe - Nested `describe` handle from the enclosing block.
 * @param {MakeJobQueue} makeJobQueue - Builds the adapter under test. Called once per test.
 */
export default function jobQueueConformance(describe, makeJobQueue) {

    describe('contract: enqueue()', ({ it }) => {
        it('describes the job it recorded', async () => {
            const { queue, context, jobs } = await makeJobQueue();
            const key = makeKey('result');

            const result = await queue.enqueue(context, jobs.succeeds, null, { key, delaySeconds: HOUR_SECONDS });

            assertEqual('created,id,key,name,runAt,status', Object.keys(result).sort().join(','));
            assert(typeof result.id === 'string' && result.id !== '', 'the id is a string');
            assertEqual(jobs.succeeds, result.name);
            assertEqual(key, result.key);
            assertEqual('pending', result.status);
            assertIsoTime(result.runAt);
            assertEqual(true, result.created);
        });

        it('has a null key when none was given', async () => {
            const { queue, context, jobs } = await makeJobQueue();

            const { id, key } = await queue.enqueue(context, jobs.succeeds, null, { delaySeconds: HOUR_SECONDS });

            assertEqual(null, key);
            assertEqual(null, (await queue.get(context, id)).key);
        });

        it('takes runAt as a Date and as a string', async () => {
            const { queue, context, jobs } = await makeJobQueue();
            const date = new Date(Date.now() + (HOUR_SECONDS * 1000));

            for (const runAt of [ date, date.toISOString() ]) {
                const result = await queue.enqueue(context, jobs.succeeds, null, { runAt });
                const job = await queue.get(context, result.id);

                assertEqual(date.toISOString(), result.runAt);
                assertEqual(date.toISOString(), job.runAt);
                assertEqual('pending', job.status);
            }
        });

        it('counts delaySeconds from now', async () => {
            const { queue, context, jobs } = await makeJobQueue();

            const { id } = await queue.enqueue(context, jobs.succeeds, null, { delaySeconds: HOUR_SECONDS });
            const job = await queue.get(context, id);

            // Two machines may each read a clock of their own.
            const delay = Date.parse(job.runAt) - Date.parse(job.createdAt);
            assert(Math.abs(delay - (HOUR_SECONDS * 1000)) < 60 * 1000, 'the job is due in about an hour');
            assertEqual('pending', job.status);
        });

        it('runs a job whose runAt has passed', async () => {
            const { queue, context, jobs, settle } = await makeJobQueue();
            const runAt = '2020-01-01T00:00:00.000Z';

            const result = await queue.enqueue(context, jobs.succeeds, null, { runAt });
            await settle(result.id);

            assertEqual(runAt, result.runAt);
            assertEqual('completed', (await queue.get(context, result.id)).status);
        });

        it('refuses an unknown name', async () => {
            const { queue, context } = await makeJobQueue();

            for (const name of [ makeKey('unknown'), '' ]) {
                const error = await catchAsyncError(() => queue.enqueue(context, name, null));
                assertEqual('AssertionError', error?.name);
            }
        });

        it('refuses bad options, and records nothing', async () => {
            const { queue, context, jobs } = await makeJobQueue();
            const key = makeKey('bad-options');

            const refused = [
                { key, runAt: new Date(), delaySeconds: 1 },
                { key, runAt: 'not a date' },
                { key, delaySeconds: -1 },
                { key, delaySeconds: '60' },
                { key: '' },
                { key: 1 },
            ];

            for (const options of refused) {
                const error = await catchAsyncError(() => queue.enqueue(context, jobs.succeeds, null, options));
                assertEqual('AssertionError', error?.name, JSON.stringify(options));
            }

            await assertKeyIsFree({ queue, context, jobs }, key);
        });
    });

    describe('contract: payloads', ({ it }) => {
        it('round-trips a JSON value', async () => {
            const { queue, context, jobs } = await makeJobQueue();

            const payloads = [
                { text: 'héllo €', list: [ 1, 2.5, -3, [] ], nested: { yes: true, no: false, none: null, empty: {} } },
                'a string',
                0,
                false,
                null,
            ];

            for (const payload of payloads) {
                const { id } = await queue.enqueue(context, jobs.succeeds, payload, { delaySeconds: HOUR_SECONDS });
                const job = await queue.get(context, id);

                assertEqual(JSON.stringify(payload), JSON.stringify(job.payload));
            }
        });

        it('stores undefined as null', async () => {
            const { queue, context, jobs } = await makeJobQueue();

            const { id } = await queue.enqueue(context, jobs.succeeds, undefined, { delaySeconds: HOUR_SECONDS });

            assertEqual(null, (await queue.get(context, id)).payload);
        });

        it('stores what JSON.stringify() makes of any other value', async () => {
            const { queue, context, jobs } = await makeJobQueue();

            class Money {
                toJSON() {
                    return '5 EUR';
                }
            }

            const payload = {
                date: new Date(0),
                money: new Money(),
                map: new Map([ [ 'a', 1 ] ]),
                missing: undefined,
                method() {},
            };

            const { id } = await queue.enqueue(context, jobs.succeeds, payload, { delaySeconds: HOUR_SECONDS });

            assertEqual(JSON.stringify(payload), JSON.stringify((await queue.get(context, id)).payload));
        });

        it('refuses a value that JSON has no form for, and records nothing', async () => {
            const { queue, context, jobs } = await makeJobQueue();
            const key = makeKey('not-json');
            const circular = {};
            circular.self = circular;

            for (const payload of [ () => {}, Symbol('s'), { big: 1n }, circular ]) {
                const error = await catchAsyncError(() => queue.enqueue(context, jobs.succeeds, payload, { key }));
                assertEqual('AssertionError', error?.name);
            }

            await assertKeyIsFree({ queue, context, jobs }, key);
        });

        it('accepts 128 KB of serialized payload', async () => {
            const { queue, context, jobs } = await makeJobQueue();

            // Two bytes are the quotes.
            const payload = 'x'.repeat(MAX_PAYLOAD_BYTES - 2);

            const { id } = await queue.enqueue(context, jobs.succeeds, payload, { delaySeconds: HOUR_SECONDS });

            assertEqual(payload.length, (await queue.get(context, id)).payload.length);
        });

        it('refuses one byte more, counted in UTF-8, and records nothing', async () => {
            const { queue, context, jobs } = await makeJobQueue();
            const key = makeKey('too-large');

            const payloads = [
                'x'.repeat(MAX_PAYLOAD_BYTES - 1),
                `x${ 'é'.repeat((MAX_PAYLOAD_BYTES - 2) / 2) }`,
            ];

            for (const payload of payloads) {
                const error = await catchAsyncError(() => queue.enqueue(context, jobs.succeeds, payload, { key }));
                assertExpectedError('PayloadTooLargeError', 413, error);
            }

            await assertKeyIsFree({ queue, context, jobs }, key);
        });
    });

    describe('contract: dedupe keys', ({ it }) => {
        it('returns the active job that holds the key, unchanged', async () => {
            const { queue, context, jobs } = await makeJobQueue();
            const key = makeKey('active');

            const first = await queue.enqueue(context, jobs.succeeds, { n: 1 }, { key, delaySeconds: HOUR_SECONDS });
            const before = await queue.get(context, first.id);
            const second = await queue.enqueue(context, jobs.fails, { n: 2 }, { key, delaySeconds: 2 * HOUR_SECONDS });

            assertEqual(JSON.stringify({ ...first, created: false }), JSON.stringify(second));
            assertEqual(JSON.stringify(before), JSON.stringify(await queue.get(context, first.id)));
        });

        it('frees the key once its job has completed or failed', async () => {
            const { queue, context, jobs, settle } = await makeJobQueue();

            for (const name of [ jobs.succeeds, jobs.fails ]) {
                const key = makeKey('finished');

                const first = await queue.enqueue(context, name, null, { key });
                await settle(first.id);
                const second = await queue.enqueue(context, name, null, { key, delaySeconds: HOUR_SECONDS });

                assertEqual(true, second.created);
                assert(second.id !== first.id, 'the second job is a new one');
            }
        });
    });

    describe('contract: running', ({ it }) => {
        it('records a job that completed', async () => {
            const { queue, context, jobs, settle } = await makeJobQueue();
            const key = makeKey('completes');

            const { id, runAt } = await queue.enqueue(context, jobs.succeeds, { n: 1 }, { key });
            await settle(id);
            const job = await queue.get(context, id);

            assertJobFields(job);
            assertEqual(id, job.id);
            assertEqual(jobs.succeeds, job.name);
            assertEqual(key, job.key);
            assertEqual(null, job.scheduleName);
            assertEqual(null, job.scheduledFor);
            assertEqual(1, job.payload.n);
            assertEqual('completed', job.status);
            assertEqual(1, job.attempt);
            assert(Number.isInteger(job.maxAttempts) && job.maxAttempts >= 1, 'maxAttempts is a positive integer');
            assertEqual(runAt, job.runAt);
            assertIsoTime(job.createdAt);
            assertIsoTime(job.updatedAt);
            assertIsoTime(job.finishedAt);
            assertEqual(null, job.lastError);
        });

        it('records a job that failed, with its error', async () => {
            const { queue, context, jobs, settle } = await makeJobQueue();

            const { id } = await queue.enqueue(context, jobs.fails, null);
            await settle(id);
            const job = await queue.get(context, id);

            assertJobFields(job);
            assertEqual('failed', job.status);
            assertEqual(1, job.attempt, 'an error with retryable: false is not retried');
            assertIsoTime(job.finishedAt);

            const { lastError } = job;

            assertEqual('expected,message,name,stack', Object.keys(lastError).sort().join(','));
            assert(typeof lastError.name === 'string' && lastError.name !== '', 'the error has a name');
            assert(typeof lastError.message === 'string' && lastError.message !== '', 'the error has a message');
            assert(lastError.stack === null || typeof lastError.stack === 'string', 'the stack is a string or null');
            assertEqual(true, lastError.expected);
        });
    });

    describe('contract: get()', ({ it }) => {
        it('returns null for an unknown id', async () => {
            const { queue, context } = await makeJobQueue();

            assertEqual(null, await queue.get(context, crypto.randomUUID()));
        });

        it('gives a pending job no finish time and no error', async () => {
            const { queue, context, jobs } = await makeJobQueue();

            const { id } = await queue.enqueue(context, jobs.succeeds, null, { delaySeconds: HOUR_SECONDS });
            const job = await queue.get(context, id);

            assertJobFields(job);
            assertEqual('pending', job.status);
            assertEqual(0, job.attempt);
            assertEqual(null, job.finishedAt);
            assertEqual(null, job.lastError);
        });
    });

    describe('contract: retry()', ({ it }) => {
        it('runs a failed job again, from its first attempt', async () => {
            const { queue, context, jobs, settle } = await makeJobQueue();

            const { id } = await queue.enqueue(context, jobs.fails, { n: 1 });
            await settle(id);
            const failed = await queue.get(context, id);

            const retried = await queue.retry(context, id);

            assertJobFields(retried);
            assertEqual(id, retried.id);
            assertEqual(1, retried.payload.n);
            assert(retried.status !== 'failed', 'the job is active again');
            assertEqual(0, retried.attempt);
            assertEqual(null, retried.finishedAt);
            assert(retried.runAt >= failed.finishedAt, 'the job is due from the time of the retry');

            await settle(id);
            const again = await queue.get(context, id);

            assertEqual('failed', again.status);
            assertEqual(1, again.attempt);
            assert(again.finishedAt >= retried.runAt, 'the job ran after the retry');
        });

        it('refuses an unknown id with NotFoundError', async () => {
            const { queue, context } = await makeJobQueue();

            const error = await catchAsyncError(() => queue.retry(context, crypto.randomUUID()));

            assertExpectedError('NotFoundError', 404, error);
        });

        it('refuses a job that isn\'t failed with ConflictError, and leaves it as it was', async () => {
            const { queue, context, jobs, settle } = await makeJobQueue();

            const pending = await queue.enqueue(context, jobs.succeeds, null, { delaySeconds: HOUR_SECONDS });
            const completed = await queue.enqueue(context, jobs.succeeds, null);
            await settle(completed.id);

            for (const { id } of [ pending, completed ]) {
                const before = await queue.get(context, id);
                const error = await catchAsyncError(() => queue.retry(context, id));

                assertExpectedError('ConflictError', 409, error);
                assertEqual(JSON.stringify(before), JSON.stringify(await queue.get(context, id)));
            }
        });

        it('refuses a job whose key an active job holds with ConflictError, and leaves it as it was', async () => {
            const { queue, context, jobs, settle } = await makeJobQueue();
            const key = makeKey('retry');

            const { id } = await queue.enqueue(context, jobs.fails, null, { key });
            await settle(id);
            await queue.enqueue(context, jobs.succeeds, null, { key, delaySeconds: HOUR_SECONDS });

            const before = await queue.get(context, id);
            const error = await catchAsyncError(() => queue.retry(context, id));

            assertExpectedError('ConflictError', 409, error);
            assertEqual('failed', before.status);
            assertEqual(JSON.stringify(before), JSON.stringify(await queue.get(context, id)));
        });
    });

    describe('contract: list()', ({ it }) => {
        it('lists the same record that get() returns', async () => {
            const { queue, context, jobs } = await makeJobQueue();

            const { id } = await queue.enqueue(context, jobs.succeeds, { n: 1 }, { delaySeconds: HOUR_SECONDS });
            const [ job ] = await findJobs({ queue, context }, { name: jobs.succeeds }, [ id ]);

            assertEqual(JSON.stringify(await queue.get(context, id)), JSON.stringify(job));
        });

        it('filters by status and by name', async () => {
            const { queue, context, jobs, settle } = await makeJobQueue();

            const pending = await queue.enqueue(context, jobs.succeeds, null, { delaySeconds: HOUR_SECONDS });
            const completed = await queue.enqueue(context, jobs.succeeds, null);
            const failed = await queue.enqueue(context, jobs.fails, null);
            await settle(completed.id);
            await settle(failed.id);

            await findJobs({ queue, context }, { status: 'pending' }, [ pending.id ]);
            await findJobs({ queue, context }, { name: jobs.succeeds }, [ pending.id, completed.id ]);
            await findJobs({ queue, context }, { name: jobs.succeeds, status: 'completed' }, [ completed.id ]);
            await findJobs({ queue, context }, { name: jobs.fails, status: 'failed' }, [ failed.id ]);
        });

        it('is empty, with no cursor, when nothing matches', async () => {
            const { queue, context } = await makeJobQueue();

            const { jobs, cursor } = await queue.list(context, { name: makeKey('no-such-job') });

            assertEqual(0, jobs.length);
            assertEqual(null, cursor);
        });

        it('walks pages newest first, with each job once', async () => {
            const { queue, context, jobs } = await makeJobQueue();
            const ids = [];

            for (let i = 0; i < 3; i += 1) {
                const { id } = await queue.enqueue(context, jobs.succeeds, null, { delaySeconds: HOUR_SECONDS });
                ids.push(id);
            }

            const filter = { name: jobs.succeeds, status: 'pending', limit: 2 };
            const found = await findJobs({ queue, context }, filter, ids);

            assertEqual(3, found.length);
        });

        it('has 50 jobs on a page unless told otherwise, and at most 200', async () => {
            const { queue, context } = await makeJobQueue();

            for (const [ options, limit ] of [ [ undefined, 50 ], [ { limit: 200 }, 200 ] ]) {
                const { jobs, cursor } = await queue.list(context, options);

                assert(jobs.length === limit || (cursor === null && jobs.length < limit), `a page holds ${ limit } jobs`);
            }
        });

        it('refuses a bad status, limit, or cursor with ValidationError', async () => {
            const { queue, context } = await makeJobQueue();

            const refused = [
                { status: 'done' },
                { limit: 0 },
                { limit: 201 },
                { limit: 1.5 },
                { limit: '10' },
                { cursor: 'not a cursor' },
                { cursor: '' },
            ];

            for (const options of refused) {
                const error = await catchAsyncError(() => queue.list(context, options));
                assertExpectedError('ValidationError', 422, error);
            }
        });
    });

    describe('contract: listSchedules()', ({ it }) => {
        it('lists the declared schedules by name', async () => {
            const { queue, context } = await makeJobQueue();

            const schedules = await queue.listSchedules(context);
            const names = schedules.map(({ name }) => name);

            assert(schedules.length > 0, 'a job in the registry has a schedule');
            assertEqual([ ...names ].sort().join(','), names.join(','));

            for (const schedule of schedules) {
                assertEqual('cron,lastEnqueuedAt,lastJobId,name,nextRunAt', Object.keys(schedule).sort().join(','));
                assertEqual(5, schedule.cron.split(' ').length);
                assertIsoTime(schedule.nextRunAt);

                // Both are set when an occurrence is enqueued.
                assertEqual(schedule.lastEnqueuedAt === null, schedule.lastJobId === null);

                if (schedule.lastEnqueuedAt !== null) {
                    assertIsoTime(schedule.lastEnqueuedAt);
                }
            }
        });
    });
}


// Walks the pages until it has seen every id, and returns those jobs. Other
// jobs may lie between them, or be added while it walks. On the way it checks
// what list() promises of every page.
async function findJobs({ queue, context }, filter, ids) {
    const { limit = 50 } = filter;
    const seen = new Set();
    const found = [];

    let previous = null;
    let cursor;

    while (cursor !== null) {
        const page = await queue.list(context, { ...filter, cursor });

        assert(page.jobs.length <= limit, 'a page holds at most `limit` jobs');
        assert(page.cursor === null || page.jobs.length === limit, 'only the last page may be short');

        for (const job of page.jobs) {
            assert(!seen.has(job.id), 'a job is listed once');
            assert(!previous || previous.createdAt >= job.createdAt, 'jobs are listed newest first');
            assertEqual(filter.name ?? job.name, job.name);
            assertEqual(filter.status ?? job.status, job.status);

            seen.add(job.id);
            previous = job;

            if (ids.includes(job.id)) {
                found.push(job);
            }
        }

        if (found.length === ids.length) {
            return found;
        }

        cursor = page.cursor;
    }

    assert(false, `every job is listed; found ${ found.length } of ${ ids.length }`);
}

// A refused enqueue() that had recorded a job would leave its key taken.
async function assertKeyIsFree({ queue, context, jobs }, key) {
    const { created } = await queue.enqueue(context, jobs.succeeds, null, { key, delaySeconds: HOUR_SECONDS });
    assertEqual(true, created, 'nothing was recorded');
}

function assertJobFields(job) {
    assertEqual(JOB_FIELDS.join(','), Object.keys(job).sort().join(','));
}

function assertExpectedError(name, httpStatusCode, error) {
    assertEqual(name, error?.name);
    assertEqual(true, error.expected);
    assertEqual(httpStatusCode, error.httpStatusCode);
}

function assertIsoTime(value) {
    assertEqual(value, new Date(value).toISOString());
}

function makeKey(label) {
    return `conformance-${ label }-${ crypto.randomUUID() }`;
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
