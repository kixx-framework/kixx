import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import JobQueue from '../../../../../../plugins/job-queue/adapters/node/lib/job-queue.js';
import { validateJobRegistry } from '../../../../../../plugins/job-queue/lib/job-registry.js';
import Logger from '../../../../../../kixx/logger/logger.js';
import { OperationalError } from '../../../../../../kixx/errors/mod.js';
import { createManualTimers, settlePromises } from '../../../helpers/manual-timers.js';
import {
    heartbeatRuns,
    createRecurringTestRegistry,
} from '../../../helpers/example-noop-heartbeat.js';


const T0 = Date.UTC(2026, 2, 10, 0, 0, 0);

// Unlike each other and every job timeout, so a test can tell the timers apart.
const POLL_INTERVAL_MS = 1500;
const DRAIN_TIMEOUT_MS = 8000;

const tempDirs = [];
const queues = [];

async function makeTempDir() {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-job-queue-'));
    tempDirs.push(dir);
    return dir;
}

// A queue over a clock that stands at T0 and timers the test fires by hand.
function makeQueue(directory, { registry, ...overrides } = {}) {
    const timers = createManualTimers();

    const queue = new JobQueue({
        logger: new Logger({ name: 'Test', level: 'NONE' }),
        path: path.join(directory, 'nested', 'job_queue.sqlite'),
        enabled: true,
        pollIntervalSeconds: POLL_INTERVAL_MS / 1000,
        concurrency: 2,
        drainTimeoutSeconds: DRAIN_TIMEOUT_MS / 1000,
        retention: { completedMaxAgeDays: 7, failedMaxAgeDays: 30 },
        createContext: (job) => ({ job }),
        now: () => new Date(T0),
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
        ...overrides,
    });

    queue.setRegistry(validateJobRegistry(registry ?? new Map()));
    queues.push(queue);

    return { queue, timers };
}

function entry(name, handler, extra = {}) {
    return [ name, { name, description: `Test job ${ name }.`, handler, ...extra } ];
}

function exists(filepath) {
    return fsp.access(filepath).then(() => true, () => false);
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

function makeHugeError() {
    const huge = 'x'.repeat(9 * 1024 * 1024);
    return Object.assign(new Error(huge), { stack: huge });
}


describe('job-queue Node.js JobQueue', ({ after, describe }) => {

    after(async () => {
        for (const queue of queues) {
            queue.close();
        }

        for (const dir of tempDirs) {
            await fsp.rm(dir, { recursive: true, force: true });
        }
    });

    describe('enqueue and processDueJobs()', ({ it }) => {
        it('runs an immediate job with its context and completes it', async () => {
            const directory = await makeTempDir();
            const calls = [];
            const { queue } = makeQueue(directory, {
                registry: new Map([ entry('one', async (context, job) => calls.push({ context, job })) ]),
            });

            const enqueued = await queue.enqueue({}, 'one', { a: 1 });

            assertEqual(true, enqueued.created);

            const result = await queue.processDueJobs();

            assertEqual(1, result.ran);
            assertEqual(1, calls.length);
            assertEqual(enqueued.id, calls[0].context.job.id);
            assertEqual(enqueued.id, calls[0].job.id);
            assertEqual('completed', (await queue.get({}, enqueued.id)).status);
        });

        it('holds a delayed job until it is due', async () => {
            const directory = await makeTempDir();
            const ran = [];
            const { queue } = makeQueue(directory, {
                registry: new Map([ entry('one', async (_context, job) => ran.push(job.id)) ]),
            });

            const enqueued = await queue.enqueue({}, 'one', null, { delaySeconds: 300 });
            const dueAt = new Date(Date.parse(enqueued.runAt));

            assertEqual(0, (await queue.processDueJobs({ now: new Date(dueAt.getTime() - 1000) })).ran);
            assertEqual(1, (await queue.processDueJobs({ now: new Date(dueAt.getTime() + 1000) })).ran);
            assertEqual(1, ran.length);
        });

        it('rejects unknown names and conflicting timing options', async () => {
            const directory = await makeTempDir();
            const { queue } = makeQueue(directory, { registry: new Map([ entry('one', async () => {}) ]) });

            let error = await queue.enqueue({}, 'missing', null).catch((e) => e);
            assertEqual('AssertionError', error.name);

            error = await queue.enqueue({}, 'one', null, { runAt: new Date(), delaySeconds: 1 }).catch((e) => e);
            assertEqual('AssertionError', error.name);
        });

        it('dedupes on key while the job is active', async () => {
            const directory = await makeTempDir();
            const { queue } = makeQueue(directory, { registry: new Map([ entry('one', async () => {}) ]) });

            const first = await queue.enqueue({}, 'one', null, { key: 'k' });
            const second = await queue.enqueue({}, 'one', null, { key: 'k' });

            assertEqual(false, second.created);
            assertEqual(first.id, second.id);
        });

        it('runs a UTC cron occurrence once due and lists the schedule', async () => {
            const directory = await makeTempDir();
            const { queue } = makeQueue(directory, { registry: createRecurringTestRegistry() });

            heartbeatRuns.length = 0;

            // Reconciles the schedule from T0; the next occurrence is 00:15 UTC.
            assertEqual(0, (await queue.processDueJobs({ now: new Date(T0) })).ran);

            const [ schedule ] = await queue.listSchedules({});
            assertEqual('2026-03-10T00:15:00.000Z', schedule.nextRunAt);

            const result = await queue.processDueJobs({ now: new Date(T0 + (16 * 60 * 1000)) });

            assertEqual(1, result.ran);
            assertEqual(1, heartbeatRuns.length);
            assertEqual('2026-03-10T00:15:00.000Z', heartbeatRuns[0].scheduledFor);
        });

        it('keeps jobs across a restart', async () => {
            const directory = await makeTempDir();
            const registry = new Map([ entry('one', async () => {}) ]);
            const { queue: first } = makeQueue(directory, { registry });

            const { id } = await first.enqueue({}, 'one', { n: 1 });
            first.close();

            const { queue: second } = makeQueue(directory, { registry });

            assertEqual('pending', (await second.get({}, id)).status);
            assertEqual(1, (await second.processDueJobs()).ran);
            assertEqual('completed', (await second.get({}, id)).status);
        });

        it('records jobs without running them when disabled', async () => {
            const directory = await makeTempDir();
            const calls = [];
            const { queue } = makeQueue(directory, {
                registry: new Map([ entry('one', async () => calls.push(1)) ]),
                enabled: false,
            });

            const { id } = await queue.enqueue({}, 'one', null);

            queue.start({ onUnexpectedError: () => {} });

            assertEqual(0, (await queue.processDueJobs()).ran);
            assertEqual(0, calls.length);
            assertEqual('pending', (await queue.get({}, id)).status);

            await queue.stop();
        });

        it('retries a failed job through the retry method', async () => {
            const directory = await makeTempDir();
            const { queue } = makeQueue(directory, {
                registry: new Map([ entry('one', async () => {
                    throw new OperationalError('nope', { retryable: false });
                }, { maxAttempts: 1 }) ]),
            });

            const { id } = await queue.enqueue({}, 'one', null);
            await queue.processDueJobs();

            assertEqual('failed', (await queue.get({}, id)).status);

            const retried = await queue.retry({}, id);

            assertEqual('pending', retried.status);
        });
    });

    describe('sharing one database file', ({ it }) => {
        it('never runs the same job in two queues', async () => {
            const directory = await makeTempDir();
            const seen = [];
            const registry = new Map([ entry('one', async (_context, job) => {
                seen.push(job.id);
                await settlePromises();
            }) ]);
            const { queue: a } = makeQueue(directory, { registry });
            const { queue: b } = makeQueue(directory, { registry });

            for (let i = 0; i < 20; i += 1) {
                await a.enqueue({}, 'one', { i });
            }

            const [ ra, rb ] = await Promise.all([ a.processDueJobs(), b.processDueJobs() ]);

            assertEqual(20, ra.ran + rb.ran);
            assertEqual(20, seen.length);
            assertEqual(20, new Set(seen).size);
        });

        it('retries a job abandoned by a killed process after its lease expires', async () => {
            const directory = await makeTempDir();
            const release = deferred();
            const claimed = deferred();
            const attempts = [];
            const registry = new Map([ entry('one', async (_context, job) => {
                attempts.push(job.attempt);

                if (job.attempt === 1) {
                    claimed.resolve();
                    await release.promise;
                }
            }, { timeoutSeconds: 1 }) ]);

            const { queue: a } = makeQueue(directory, { registry });
            const { queue: b } = makeQueue(directory, { registry });
            const { id } = await a.enqueue({}, 'one', null);

            // Process A claims the job and hangs, as if killed mid-run.
            const hung = a.processDueJobs();
            await claimed.promise;

            // After the lease (timeout + 30 s) and backoff (<= 10 s), B recovers it.
            const later = T0 + (5 * 60 * 1000);

            await b.processDueJobs({ now: new Date(later) });
            const result = await b.processDueJobs({ now: new Date(later + (60 * 1000)) });

            assertEqual(1, result.ran);
            assertEqual(2, attempts[1]);
            assertEqual('completed', (await b.get({}, id)).status);

            release.resolve();
            await hung;
        });
    });

    describe('opening the database', ({ it }) => {
        it('sets the busy timeout before it switches to WAL', async () => {
            const { queue } = makeQueue(await makeTempDir());
            const { exec } = DatabaseSync.prototype;
            const statements = [];

            DatabaseSync.prototype.exec = function recordExec(sql) {
                statements.push(sql);
                return exec.call(this, sql);
            };

            try {
                await queue.list({});
            } finally {
                DatabaseSync.prototype.exec = exec;
            }

            assertEqual('PRAGMA busy_timeout = 5000', statements[0]);
            assertEqual('PRAGMA journal_mode = WAL', statements[1]);
        });
    });

    describe('loop', ({ it }) => {
        it('runs a job enqueued while a slow one runs, within one poll interval (DATA-4)', async () => {
            const slow = deferred();
            const started = deferred();
            const { queue, timers } = makeQueue(await makeTempDir(), {
                registry: new Map([
                    entry('slow', () => {
                        started.resolve();
                        return slow.promise;
                    }),
                    entry('one', async () => {}),
                ]),
            });

            await queue.enqueue({}, 'slow', null);
            queue.start({ onUnexpectedError: () => {} });
            await started.promise;

            const { id } = await queue.enqueue({}, 'one', null);

            timers.pending.find(({ ms }) => ms === POLL_INTERVAL_MS)?.fire();
            await settlePromises();

            assertEqual('completed', (await queue.get({}, id)).status);

            slow.resolve();
            await queue.stop();

            assertEqual(0, timers.pending.length);
        });

        it('keeps running after a job times out (DATA-4)', async () => {
            const reported = [];
            const { queue, timers } = makeQueue(await makeTempDir(), {
                registry: new Map([ entry('one', (_context, job) => new Promise((_resolve, reject) => {
                    job.signal.addEventListener('abort', () => reject(job.signal.reason));
                }), { timeoutSeconds: 2 }) ]),
            });

            const { id } = await queue.enqueue({}, 'one', null);
            queue.start({ onUnexpectedError: (error) => reported.push(error) });

            (await timers.next(2000)).fire();
            await settlePromises();

            assertEqual(0, reported.length);
            assertEqual('pending', (await queue.get({}, id)).status);
            assertEqual('JobTimeoutError', (await queue.get({}, id)).lastError.name);
            assertEqual(1, timers.pending.length, 'the loop waits for its next pass');

            await queue.stop();
        });

        it('records the outcome of an error with a 9 MB message and stack, cut short', async () => {
            const reported = deferred();
            const { queue } = makeQueue(await makeTempDir(), {
                registry: new Map([ entry('one', async () => {
                    throw makeHugeError();
                }) ]),
            });

            const { id } = await queue.enqueue({}, 'one', null);
            queue.start({ onUnexpectedError: reported.resolve });
            await reported.promise;

            const { status, lastError } = await queue.get({}, id);

            assertEqual('failed', status);
            assertEqual(2000, lastError.message.length);
            assertEqual(8000, lastError.stack.length);
        });

        it('logs no failure and reports nothing when a job settles after the database is closed', async () => {
            const settlers = [
                (slow) => slow.resolve(),
                (slow) => slow.reject(new TypeError('its store was closed')),
            ];

            for (const settle of settlers) {
                const slow = deferred();
                const started = deferred();
                const reported = [];
                const errors = [];
                const { queue, timers } = makeQueue(await makeTempDir(), {
                    logger: { debug() {}, info() {}, warn() {}, error: (message) => errors.push(message) },
                    registry: new Map([ entry('slow', () => {
                        started.resolve();
                        return slow.promise;
                    }) ]),
                });

                await queue.enqueue({}, 'slow', null);
                queue.start({ onUnexpectedError: (error) => reported.push(error) });
                await started.promise;

                const stopped = queue.stop();
                (await timers.next(DRAIN_TIMEOUT_MS)).fire();
                await stopped;
                queue.close();

                settle(slow);
                await settlePromises();

                assertEqual('', errors.join('; '));
                assertEqual(0, reported.length);
                assertEqual(0, timers.pending.length);
            }
        });

        it('returns from start() while the loop runs, and runs a job enqueued later on the next poll (PLUG-2)', async () => {
            const directory = await makeTempDir();
            const ran = deferred();
            const { queue, timers } = makeQueue(directory, {
                registry: new Map([ entry('one', async (_context, job) => ran.resolve(job.id)) ]),
            });

            assertEqual(undefined, queue.start({ onUnexpectedError: () => {} }));

            const poll = await timers.next(POLL_INTERVAL_MS);
            const { id } = await queue.enqueue({}, 'one', null);

            assertEqual('pending', (await queue.get({}, id)).status);
            poll.fire();

            assertEqual(id, await ran.promise);

            await queue.stop();

            assertEqual('completed', (await queue.get({}, id)).status);
            assertEqual(0, timers.pending.length);
        });

        it('does not overlap passes', async () => {
            const directory = await makeTempDir();
            let active = 0;
            let peak = 0;
            let total = 0;
            const { queue, timers } = makeQueue(directory, {
                concurrency: 1,
                registry: new Map([ entry('one', async () => {
                    active += 1;
                    peak = Math.max(peak, active);
                    await settlePromises();
                    active -= 1;
                    total += 1;
                }) ]),
            });

            for (let i = 0; i < 5; i += 1) {
                await queue.enqueue({}, 'one', { i });
            }

            queue.start({ onUnexpectedError: () => {} });

            // A second start() must not add a loop beside the first.
            queue.start({ onUnexpectedError: () => {} });

            // The loop sleeps once nothing is left to run.
            await timers.next(POLL_INTERVAL_MS);
            assertEqual(1, timers.pending.length);

            await queue.stop();

            assertEqual(5, total);
            assertEqual(1, peak);
        });

        it('drains in-flight jobs on stop() and claims no more', async () => {
            const directory = await makeTempDir();
            const claimed = deferred();
            const release = deferred();
            const started = [];
            const { queue, timers } = makeQueue(directory, {
                concurrency: 1,
                registry: new Map([ entry('one', async (_context, job) => {
                    started.push(job.payload.n);
                    claimed.resolve();
                    await release.promise;
                }) ]),
            });

            // Distinct run_at values make the claim order deterministic.
            const first = await queue.enqueue({}, 'one', { n: 1 }, { runAt: new Date(T0 - 2000) });
            const second = await queue.enqueue({}, 'one', { n: 2 }, { runAt: new Date(T0 - 1000) });

            queue.start({ onUnexpectedError: () => {} });
            await claimed.promise;

            const stopped = queue.stop();
            release.resolve();
            await stopped;

            assertEqual('completed', (await queue.get({}, first.id)).status);
            assertEqual('pending', (await queue.get({}, second.id)).status);
            assertEqual(1, started.length);
            assertEqual(0, timers.pending.length, 'the drain timer is cleared');
        });

        it('stops waiting for a stuck job after the drain timeout', async () => {
            const directory = await makeTempDir();
            const claimed = deferred();
            const release = deferred();
            const { queue, timers } = makeQueue(directory, {
                registry: new Map([ entry('one', () => {
                    claimed.resolve();
                    return release.promise;
                }) ]),
            });

            const { id } = await queue.enqueue({}, 'one', null);
            queue.start({ onUnexpectedError: () => {} });
            await claimed.promise;

            let isStopped = false;
            const stopped = queue.stop().then(() => {
                isStopped = true;
            });

            await settlePromises();
            assertEqual(false, isStopped);

            (await timers.next(DRAIN_TIMEOUT_MS)).fire();
            await stopped;

            assertEqual('running', (await queue.get({}, id)).status);

            release.resolve();
            await settlePromises();
        });

        it('reports an unexpected handler error, fails the job, and stops the loop', async () => {
            const directory = await makeTempDir();
            const reported = deferred();
            const { queue, timers } = makeQueue(directory, {
                registry: new Map([ entry('one', async () => {
                    throw new TypeError('bug');
                }) ]),
            });

            const { id } = await queue.enqueue({}, 'one', null);

            queue.start({ onUnexpectedError: reported.resolve });

            assertEqual('bug', (await reported.promise).message);

            await queue.stop();

            assertEqual('failed', (await queue.get({}, id)).status);
            assertEqual(0, timers.pending.length);
        });

        it('returns at once from stop() when the loop never ran', async () => {
            const directory = await makeTempDir();
            const { queue, timers } = makeQueue(directory);

            await queue.stop();

            assertEqual(0, timers.cleared.length, 'no drain timer was set');
            assertEqual(false, await exists(path.join(directory, 'nested')), 'no database was opened');
        });

        it('starts no loop after stop(), and still records jobs', async () => {
            const directory = await makeTempDir();
            const { queue, timers } = makeQueue(directory, { registry: new Map([ entry('one', async () => {}) ]) });

            await queue.enqueue({}, 'one', null);
            await queue.stop();

            queue.start({ onUnexpectedError: () => {} });
            await settlePromises();

            const { id } = await queue.enqueue({}, 'one', null);

            assertEqual(0, timers.pending.length + timers.cleared.length);
            assertEqual('pending', (await queue.get({}, id)).status);

            // A second stop() has no loop to wait for either.
            await queue.stop();
        });
    });
});
