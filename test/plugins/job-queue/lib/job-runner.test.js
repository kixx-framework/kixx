import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import JobRunner from '../../../../plugins/job-queue/lib/job-runner.js';
import JobStateStore from '../../../../plugins/job-queue/lib/job-state-store.js';
import { validateJobRegistry } from '../../../../plugins/job-queue/lib/job-registry.js';
import { createDurableObjectSqlExecutor } from '../../../../plugins/job-queue/adapters/cloudflare/lib/durable-object-sql-executor.js';
import { createFakeDurableObjectStorage } from '../../../fakes/durable-object-storage.js';
import { createManualTimers, settlePromises } from '../helpers/manual-timers.js';
import { OperationalError, ValidationError } from '../../../../kixx/errors/mod.js';


const RETENTION = { completedMaxAgeDays: 7, failedMaxAgeDays: 30 };
const T0 = Date.UTC(2026, 2, 10, 0, 0, 0);
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Unlike every job timeout and lease here, so a test can tell the timers apart.
const REFILL_MS = 1234;


describe('JobRunner', ({ describe }) => {

    describe('runDueJobs()', ({ it }) => {
        it('runs a due job and completes it', async () => {
            const calls = [];
            const h = makeHarness({
                entries: [ { name: 'one', handler: async (context, job) => calls.push({ context, job }) } ],
            });

            const { id } = h.enqueue('one', { a: 1 });
            const result = await h.run();

            assertEqual(1, result.ran);
            assertEqual(null, result.unexpectedError);
            assertEqual('completed', h.store.get(id).status);
            assertEqual(1, calls.length);
            assertEqual(id, calls[0].job.id);
            assertEqual('one', calls[0].job.name);
            assertEqual(1, calls[0].job.payload.a);
            assertEqual(1, calls[0].job.attempt);
            assertEqual(5, calls[0].job.maxAttempts);
            assertEqual(null, calls[0].job.scheduledFor);
            assert(calls[0].job.signal instanceof AbortSignal);
            assert(Object.isFrozen(calls[0].job));
            assertEqual(id, calls[0].context.claimed.id);
            assert(h.logs.some((l) => l.message === 'Job completed' && l.info.jobId === id));
        });

        it('returns immediately when nothing is due', async () => {
            const h = makeHarness({ entries: [ { name: 'one', handler: async () => {} } ] });

            assertEqual(0, (await h.run()).ran);
        });

        it('refills a slot as soon as a job settles without waiting for the slow one', async () => {
            const slow = deferred();
            const started = [];
            const h = makeHarness({
                concurrency: 2,
                entries: [
                    {
                        name: 'one',
                        handler: async (_context, job) => {
                            started.push(job.payload.n);

                            if (job.payload.n === 1) {
                                await slow.promise;
                            }
                        },
                    },
                ],
            });

            const ids = [ 1, 2, 3 ].map((n) => h.enqueue('one', { n }, n).id);

            const running = h.run();

            await settlePromises();

            // Job 1 is still blocked; job 3 ran in the slot job 2 freed.
            assertEqual('1,2,3', started.join(','));
            assertEqual('running', h.store.get(ids[0]).status);
            assertEqual('completed', h.store.get(ids[1]).status);
            assertEqual('completed', h.store.get(ids[2]).status);

            slow.resolve();

            assertEqual(3, (await running).ran);
            assertEqual('completed', h.store.get(ids[0]).status);
        });

        it('never runs more jobs at once than the concurrency', async () => {
            let active = 0;
            let peak = 0;
            const h = makeHarness({
                concurrency: 2,
                entries: [ {
                    name: 'one',
                    handler: async () => {
                        active += 1;
                        peak = Math.max(peak, active);
                        await settlePromises();
                        active -= 1;
                    },
                } ],
            });

            for (let i = 0; i < 6; i += 1) {
                h.enqueue('one', null, i);
            }

            assertEqual(6, (await h.run()).ran);
            assertEqual(2, peak);
        });

        it('stops claiming at the deadline while in-flight jobs finish', async () => {
            const h = makeHarness({
                concurrency: 1,
                entries: [ { name: 'one', handler: async () => h.clock.advance(5000) } ],
            });

            const ids = [ 1, 2, 3 ].map((n) => h.enqueue('one', null, n).id);

            const result = await h.run({ deadline: new Date(T0 + 4000) });

            assertEqual(1, result.ran);
            assertEqual('completed', h.store.get(ids[0]).status);
            assertEqual('pending', h.store.get(ids[1]).status);
            assertEqual('pending', h.store.get(ids[2]).status);
        });

        it('stops claiming once shouldStop returns true while in-flight jobs finish', async () => {
            let stop = false;
            const h = makeHarness({
                concurrency: 1,
                entries: [ { name: 'one', handler: async () => {
                    stop = true;
                } } ],
            });

            const ids = [ 1, 2 ].map((n) => h.enqueue('one', null, n).id);

            const result = await h.run({ shouldStop: () => stop });

            assertEqual(1, result.ran);
            assertEqual('completed', h.store.get(ids[0]).status);
            assertEqual('pending', h.store.get(ids[1]).status);
        });

        it('does not claim anything when the deadline has already passed', async () => {
            const h = makeHarness({ entries: [ { name: 'one', handler: async () => {} } ] });

            h.enqueue('one');

            assertEqual(0, (await h.run({ deadline: new Date(T0) })).ran);
        });

        it('materializes due schedules and runs the occurrence', async () => {
            const jobs = [];
            const h = makeHarness({
                entries: [ { name: 'sweep', schedule: { cron: '*/15 * * * *' }, handler: async (_c, job) => jobs.push(job) } ],
            });

            h.store.reconcileSchedules(new Date(T0), h.registry);

            assertEqual(0, (await h.run()).ran);

            h.clock.advance(15 * 60 * 1000);

            assertEqual(1, (await h.run()).ran);
            assertEqual(new Date(T0 + (15 * 60 * 1000)).toISOString(), jobs[0].scheduledFor);
        });

        it('purges expired jobs after running', async () => {
            const h = makeHarness({ entries: [ { name: 'one', handler: async () => {} } ] });
            const { id } = h.enqueue('one');

            await h.run();
            assert(h.store.get(id));

            h.clock.advance(8 * DAY_MS);
            await h.run();

            assertEqual(null, h.store.get(id));
        });

        it('rejects a missing createContext', async () => {
            const h = makeHarness({ entries: [] });
            let caught = null;

            try {
                await h.runner.runDueJobs({});
            } catch (error) {
                caught = error;
            }

            assertEqual('AssertionError', caught?.name);
        });
    });

    describe('timeouts', ({ it }) => {
        it('aborts the signal at timeoutSeconds and clears the timer on completion', async () => {
            let signal;
            const h = makeHarness({
                entries: [ {
                    name: 'slow',
                    timeoutSeconds: 2,
                    handler: async (_context, job) => {
                        signal = job.signal;

                        await new Promise((resolve) => {
                            job.signal.addEventListener('abort', resolve);
                        });

                        throw new OperationalError('timed out');
                    },
                }, {
                    name: 'quick',
                    handler: async () => {},
                } ],
            });

            const slow = h.enqueue('slow', null, 0);

            const running = h.run();
            const timer = await h.timers.next(2000);

            assertEqual(false, signal.aborted);

            timer.fire();

            await running;

            assertEqual(true, signal.aborted);
            assertEqual('TimeoutError', signal.reason.name);
            assertEqual('pending', h.store.get(slow.id).status);
            assertEqual('timed out', h.store.get(slow.id).lastError.message);

            // A job that finishes normally clears its timers.
            h.enqueue('quick', null, 1);
            await h.run();

            assertEqual(0, h.timers.pending.length);
            assert(h.timers.cleared.some(({ ms }) => ms === 60000));
        });

        it('retries a handler that obeys its signal, whichever way the abort reaches it (DATA-4)', async () => {
            const cases = [
                [ 'the reason', (reason) => reason ],
                [ 'an AbortError', () => new DOMException('The operation was aborted', 'AbortError') ],
                [ 'a TimeoutError', () => new DOMException('Too slow', 'TimeoutError') ],
                [ 'an error caused by the reason', (reason) => new TypeError('fetch failed', { cause: reason }) ],
                [ 'a cause five links deep', (reason) => nestCause(reason, 5) ],
            ];

            for (const [ label, toError ] of cases) {
                const { h, id, thrown, result } = await runUntilTimeout(toError);
                const job = h.store.get(id);

                assertEqual(null, result.unexpectedError, label);
                assertEqual('pending', job.status, label);
                assertEqual('JobTimeoutError', job.lastError.name, label);
                assertEqual('Job timed out after 2s', job.lastError.message, label);
                assertEqual(true, job.lastError.expected, label);
                assertEqual(thrown.stack ?? null, job.lastError.stack, label);
                assert(h.logs.some((l) => l.level === 'warn' && l.message === 'Job attempt timed out; retry scheduled'), label);
                assertEqual(false, h.logs.some((l) => l.level === 'error'), label);
            }
        });

        it('fails with JobTimeoutError when attempts run out, without an unexpected error (DATA-4)', async () => {
            const { h, id, result } = await runUntilTimeout((reason) => reason, { maxAttempts: 1 });
            const job = h.store.get(id);

            assertEqual(null, result.unexpectedError);
            assertEqual('failed', job.status);
            assertEqual('JobTimeoutError', job.lastError.name);
            assert(h.logs.some((l) => l.level === 'warn' && l.message === 'Job timed out; attempts exhausted'));
        });

        it('still treats any other error after the timeout as unexpected', async () => {
            const cases = [
                () => new TypeError('bug while cleaning up'),
                (reason) => nestCause(reason, 6),
            ];

            for (const toError of cases) {
                const { h, id, thrown, result } = await runUntilTimeout(toError);

                assertEqual(thrown, result.unexpectedError);
                assertEqual('failed', h.store.get(id).status);
                assertEqual(false, h.store.get(id).lastError.expected);
            }
        });

        it('lets an expected error keep its name and its own retryable after the timeout', async () => {
            const cases = [
                [ 'pending', (cause) => new OperationalError('gave up', { cause }) ],
                [ 'failed', (cause) => Object.assign(new OperationalError('gave up', { cause }), { retryable: false }) ],
                [ 'failed', (cause) => new ValidationError('gave up', { cause }) ],
                [ 'failed', (cause) => new ValidationError('gave up', { cause, name: 'AbortError' }) ],
            ];

            for (const [ status, toError ] of cases) {
                const { h, id, thrown, result } = await runUntilTimeout(toError);

                assertEqual(null, result.unexpectedError);
                assertEqual(status, h.store.get(id).status);
                assertEqual(thrown.name, h.store.get(id).lastError.name);
                assertEqual('gave up', h.store.get(id).lastError.message);
            }
        });

        it('treats a timeout of the handler\'s own, before the job\'s, as unexpected', async () => {
            for (const name of [ 'TimeoutError', 'AbortError' ]) {
                const error = new DOMException('The API took too long', name);
                const h = makeHarness({ entries: [ { name: 'one', handler: failWith(error) } ] });
                const { id } = h.enqueue('one');

                assertEqual(error, (await h.run()).unexpectedError);
                assertEqual('failed', h.store.get(id).status);
                assertEqual(name, h.store.get(id).lastError.name);
            }
        });

        it('sets each lease to the job timeout plus a margin', async () => {
            const h = makeHarness({
                entries: [ { name: 'one', timeoutSeconds: 10, handler: async () => {} } ],
            });

            let leaseMs;
            const claimNext = h.store.claimNext.bind(h.store);

            h.store.claimNext = (now, options) => {
                leaseMs = leaseMs ?? options.leaseMs('one');
                return claimNext(now, options);
            };

            h.enqueue('one');
            await h.run();

            assertEqual(40000, leaseMs);
        });
    });

    describe('rounds', ({ it }) => {
        it('starts a job enqueued while a slow one runs within one refill interval (DATA-4)', async () => {
            const slow = deferred();
            const h = makeHarness({
                concurrency: 2,
                entries: [
                    { name: 'slow', handler: () => slow.promise },
                    { name: 'one', handler: async () => {} },
                ],
            });

            h.enqueue('slow');
            const running = h.run();
            await settlePromises();

            const { id } = h.enqueue('one');
            h.timers.pending.find(({ ms }) => ms === REFILL_MS)?.fire();
            await settlePromises();

            assertEqual('completed', h.store.get(id).status);

            slow.resolve();
            await running;

            assertEqual(0, h.timers.pending.length);
        });

        it('sets no refill timer while every slot is full, or once it may not claim', async () => {
            const refills = (h) => h.timers.pending.filter(({ ms }) => ms === REFILL_MS).length;
            const slow = deferred();
            const entries = [ { name: 'slow', handler: () => slow.promise } ];

            const full = makeHarness({ concurrency: 1, entries });
            full.enqueue('slow');
            const running = [ full.run() ];
            await settlePromises();

            assertEqual(0, refills(full), 'every slot is full');

            let isStopping = false;
            const stopping = makeHarness({ concurrency: 2, entries });
            stopping.enqueue('slow');
            running.push(stopping.run({ shouldStop: () => isStopping }));
            const refill = await stopping.timers.next(REFILL_MS);

            assertEqual(1, refills(stopping), 'a slot is free');

            isStopping = true;
            refill.fire();
            await settlePromises();

            assertEqual(0, refills(stopping), 'the pass is stopping');

            const late = makeHarness({ concurrency: 2, entries });
            late.enqueue('slow');
            running.push(late.run({ deadline: new Date(T0 + 1000) }));
            const lastRefill = await late.timers.next(REFILL_MS);

            late.clock.advance(1000);
            lastRefill.fire();
            await settlePromises();

            assertEqual(0, refills(late), 'the deadline has passed');

            slow.resolve();
            await Promise.all(running);

            for (const h of [ full, stopping, late ]) {
                assertEqual(0, h.timers.pending.length);
            }
        });

        it('sets no timer when nothing is due', async () => {
            const h = makeHarness({ entries: [ { name: 'one', handler: async () => {} } ] });

            await h.run();

            assertEqual(0, h.timers.pending.length + h.timers.cleared.length);
        });

        it('enqueues schedules and purges while work is always due (DATA-4)', async () => {
            const RUNS = 20;
            let runs = 0;
            let runsBeforeSweep = null;
            let runsBeforePurge = null;
            const old = { id: null };

            const h = makeHarness({
                concurrency: 1,
                entries: [
                    {
                        name: 'busy',
                        timeoutSeconds: 600,
                        handler: async () => {
                            runs += 1;
                            h.clock.advance(10 * MINUTE_MS);

                            if (runsBeforePurge === null && h.store.get(old.id) === null) {
                                runsBeforePurge = runs;
                            }

                            if (runs < RUNS) {
                                h.store.enqueue(h.clock.now(), { name: 'busy', maxAttempts: 1 });
                            }
                        },
                    },
                    {
                        name: 'sweep',
                        schedule: { cron: '*/15 * * * *' },
                        handler: async () => {
                            runsBeforeSweep = runs > 0 ? runsBeforeSweep ?? runs : null;
                        },
                    },
                    { name: 'old', handler: async () => {} },
                ],
            });

            h.store.reconcileSchedules(new Date(T0), h.registry);
            old.id = h.enqueue('old').id;
            await h.run();

            // Half an hour before the finished job is old enough to purge. This
            // pass catches the schedule up, and purges, which opens the next
            // purge an hour later.
            h.clock.advance((7 * DAY_MS) - (30 * MINUTE_MS));
            await h.run();
            assert(h.store.get(old.id));

            h.enqueue('busy');
            await h.run();

            assertEqual(RUNS, runs);
            assert(runsBeforeSweep !== null && runsBeforeSweep < RUNS, `the schedule ran after ${ runsBeforeSweep } runs`);
            assert(runsBeforePurge !== null && runsBeforePurge < RUNS, `the purge ran after ${ runsBeforePurge } runs`);
        });

        it('tries to purge at most once a minute during a pass, and once at its end', async () => {
            let runs = 0;
            let purges = 0;
            const h = makeHarness({
                concurrency: 1,
                entries: [ {
                    name: 'busy',
                    handler: async () => {
                        runs += 1;
                        h.clock.advance(MINUTE_MS / 4);

                        if (runs < 8) {
                            h.enqueue('busy');
                        }
                    },
                } ],
            });

            h.store.purgeExpired = () => {
                purges += 1;
            };

            h.enqueue('busy');
            await h.run();

            // Two minutes of work: at 1:00, at 2:00, and at the end.
            assertEqual(3, purges);
        });

        it('waits for running jobs before it throws a store error', async () => {
            const slow = deferred();
            const broken = new Error('disk full');
            const h = makeHarness({ concurrency: 2, entries: [ { name: 'slow', handler: () => slow.promise } ] });
            const { id } = h.enqueue('slow');

            let error = null;
            const running = h.run().catch((caught) => {
                error = caught;
            });

            const refill = await h.timers.next(REFILL_MS);

            h.store.materializeDueSchedules = () => {
                throw broken;
            };
            refill.fire();
            await settlePromises();

            assertEqual(null, error);
            assert(h.logs.some((l) => l.level === 'error' && l.error === broken));

            slow.resolve();
            await running;

            assertEqual(broken, error);
            assertEqual('completed', h.store.get(id).status);
            assertEqual(0, h.timers.pending.length);
        });
    });

    describe('error handling', ({ it }) => {
        it('schedules a retry with jittered backoff for a retryable error', async () => {
            const h = makeHarness({
                entries: [ { name: 'one', handler: failWith(new OperationalError('down')) } ],
            });

            const { id } = h.enqueue('one');

            const result = await h.run();
            const job = h.store.get(id);

            assertEqual(null, result.unexpectedError);
            assertEqual('pending', job.status);
            assertEqual(1, job.attempt);
            // Fixed jitter 0.5 x 10s ceiling.
            assertEqual(new Date(T0 + 5000).toISOString(), job.runAt);
            assertEqual('OperationalError', job.lastError.name);
            assertEqual('down', job.lastError.message);
            assertEqual(true, job.lastError.expected);
            assert(h.logs.some((l) => l.level === 'warn' && l.message === 'Job attempt failed; retry scheduled'));
        });

        it('retries until attempts are exhausted, then fails', async () => {
            const h = makeHarness({
                entries: [ { name: 'one', maxAttempts: 2, handler: failWith(new OperationalError('down')) } ],
            });

            const { id } = h.enqueue('one');

            await h.run();
            h.clock.advance(5000);
            await h.run();

            const job = h.store.get(id);

            assertEqual('failed', job.status);
            assertEqual(2, job.attempt);
            assert(h.logs.some((l) => l.message === 'Job failed; attempts exhausted'));
        });

        it('fails an expected non-retryable error immediately', async () => {
            const h = makeHarness({
                entries: [ { name: 'one', handler: failWith(new ValidationError('bad payload')) } ],
            });

            const { id } = h.enqueue('one');

            const result = await h.run();

            assertEqual(null, result.unexpectedError);
            assertEqual('failed', h.store.get(id).status);
            assertEqual(1, h.store.get(id).attempt);
        });

        it('honors retryable overrides in both directions', async () => {
            const h = makeHarness({
                entries: [
                    {
                        name: 'stop',
                        handler: failWith(Object.assign(new OperationalError('no'), { retryable: false })),
                    },
                    {
                        name: 'go',
                        handler: failWith(Object.assign(new ValidationError('yes'), { retryable: true })),
                    },
                ],
            });

            const stop = h.enqueue('stop', null, 0);
            const go = h.enqueue('go', null, 1);

            await h.run();

            assertEqual('failed', h.store.get(stop.id).status);
            assertEqual('pending', h.store.get(go.id).status);
        });

        it('fails an unexpected error at once, stops claiming, and returns the error', async () => {
            const boom = new TypeError('boom');
            const h = makeHarness({
                concurrency: 1,
                entries: [
                    { name: 'bad', handler: failWith(boom) },
                    { name: 'one', handler: async () => {} },
                ],
            });

            const bad = h.enqueue('bad', null, 0);
            const later = h.enqueue('one', null, 1);

            const result = await h.run();

            assertEqual(boom, result.unexpectedError);
            assertEqual(1, result.ran);
            assertEqual('failed', h.store.get(bad.id).status);
            assertEqual(false, h.store.get(bad.id).lastError.expected);
            assertEqual('pending', h.store.get(later.id).status);
            assert(h.logs.some((l) => l.level === 'error' && l.error === boom));
        });

        it('lets in-flight jobs finish after an unexpected error', async () => {
            const slow = deferred();
            const h = makeHarness({
                concurrency: 2,
                entries: [
                    { name: 'bad', handler: failWith(new TypeError('boom')) },
                    { name: 'slow', handler: () => slow.promise },
                ],
            });

            const slowJob = h.enqueue('slow', null, 0);

            h.enqueue('bad', null, 1);

            const running = h.run();

            await settlePromises();
            slow.resolve();

            const result = await running;

            assertEqual(2, result.ran);
            assertEqual('completed', h.store.get(slowJob.id).status);
        });

        it('treats a thrown non-Error as unexpected', async () => {
            const thrown = { message: 'oops' };
            const h = makeHarness({ entries: [ { name: 'one', handler: failWith(thrown) } ] });

            const { id } = h.enqueue('one');
            const result = await h.run();

            assertEqual(thrown, result.unexpectedError);
            assertEqual('oops', h.store.get(id).lastError.message);
            assertEqual('Error', h.store.get(id).lastError.name);
        });

        it('fails a job whose name is no longer registered without treating it as unexpected', async () => {
            const h = makeHarness({ entries: [ { name: 'one', handler: async () => {} } ] });
            const ghost = h.store.enqueue(new Date(T0), { name: 'ghost', maxAttempts: 5 });

            const result = await h.run();
            const job = h.store.get(ghost.id);

            assertEqual(null, result.unexpectedError);
            assertEqual('failed', job.status);
            assertEqual('UnknownJob', job.lastError.name);
            assert(h.logs.some((l) => l.level === 'warn' && l.info.name === 'ghost'));
        });

        it('treats a store failure while recording an outcome as unexpected', async () => {
            const h = makeHarness({ entries: [ { name: 'one', handler: async () => {} } ] });

            h.enqueue('one');
            h.store.complete = () => {
                throw new Error('disk full');
            };

            const result = await h.run();

            assertEqual('disk full', result.unexpectedError.message);
        });
    });

    describe('claim ownership', ({ it }) => {
        it('discards a completion that arrives after the lease expired', async () => {
            const h = makeHarness({
                entries: [ { name: 'one', handler: async () => h.clock.advance(100 * 1000) } ],
            });

            const { id } = h.enqueue('one');

            await h.run();

            // Lease is 60s + 30s and the handler took 100s, so the outcome was
            // refused, and the next claim attempt recovered the expired lease.
            assertEqual('pending', h.store.get(id).status);
            assertEqual('LeaseExpiredError', h.store.get(id).lastError.name);
            assert(h.logs.some((l) => l.message === 'Job finished after its claim expired; outcome discarded'));
        });

        it('leaves a newer attempt untouched when a stale run reports an outcome', async () => {
            let attempts = 0;
            const h = makeHarness({
                entries: [ {
                    name: 'one',
                    handler: async () => {
                        attempts += 1;

                        if (attempts > 1) {
                            return;
                        }

                        // While this attempt is "hung": its lease expires, recovery
                        // schedules a retry, and another worker claims attempt 2.
                        h.clock.advance(100 * 1000);
                        h.store.claimNext(h.clock.now(), { leaseMs: 90000 });
                        h.clock.advance(6000);
                        h.store.claimNext(h.clock.now(), { leaseMs: 90000 });
                    },
                } ],
            });

            const { id } = h.enqueue('one');

            await h.run();

            const job = h.store.get(id);

            assertEqual(1, attempts);
            assertEqual('running', job.status);
            assertEqual(2, job.attempt);
            assertEqual('LeaseExpiredError', job.lastError.name);
        });

        it('logs, but does not return, an unexpected error thrown after the lease expired', async () => {
            const boom = new TypeError('boom');
            const h = makeHarness({
                entries: [ {
                    name: 'one',
                    handler: async () => {
                        h.clock.advance(100 * 1000);
                        throw boom;
                    },
                } ],
            });

            const { id } = h.enqueue('one');
            const result = await h.run();

            assertEqual(null, result.unexpectedError);
            assertEqual('pending', h.store.get(id).status);
            assertEqual('LeaseExpiredError', h.store.get(id).lastError.name);
            assert(h.logs.some((l) => l.level === 'error' && l.error === boom));
        });

        it('frees the slot of a handler that never settles when its lease expires, and tries again (DATA-4)', async () => {
            const attempts = [];
            const h = makeHarness({
                concurrency: 1,
                entries: [ {
                    name: 'one',
                    timeoutSeconds: 2,
                    handler: (_context, job) => {
                        attempts.push(job.attempt);
                        return job.attempt === 1 ? new Promise(() => {}) : Promise.resolve();
                    },
                } ],
            });

            const { id } = h.enqueue('one');
            const running = h.run();

            await expireLease(h);
            const result = await running;

            assertEqual(0, result.ran);
            assertEqual(null, result.unexpectedError);
            assertEqual(0, h.timers.pending.length);
            assertEqual('pending', h.store.get(id).status);
            assertEqual('LeaseExpiredError', h.store.get(id).lastError.name);
            assert(h.logs.some((l) => l.level === 'error' && l.message.startsWith('Job lease expired') && l.info.jobId === id));

            // The retry backs off for 5 seconds.
            h.clock.advance(5000);

            assertEqual(1, (await h.run()).ran);
            assertEqual('1,2', attempts.join(','));
            assertEqual('completed', h.store.get(id).status);
        });

        it('never lets an abandoned handler touch a newer attempt or a later pass', async () => {
            const lateOutcomes = [
                [ (first) => first.resolve(), 'warn' ],
                [ (first) => first.reject(new TypeError('late bug')), 'error' ],
                [ (first) => first.reject(new OperationalError('late')), 'warn' ],
                [ (first) => first.reject(new DOMException('late', 'AbortError')), 'warn' ],
            ];

            for (const [ settle, level ] of lateOutcomes) {
                const first = deferred();
                const second = deferred();
                const h = makeHarness({
                    concurrency: 1,
                    entries: [ {
                        name: 'one',
                        timeoutSeconds: 2,
                        handler: (_context, job) => (job.attempt === 1 ? first.promise : second.promise),
                    } ],
                });

                const { id } = h.enqueue('one');
                const firstPass = h.run();

                await expireLease(h);
                const firstResult = await firstPass;

                h.clock.advance(5000);
                const secondPass = h.run();
                await settlePromises();

                assertEqual(2, h.store.get(id).attempt);

                // The late outcome writes nothing at all.
                const { complete, failAttempt, failTerminal } = h.store;
                let writes = 0;
                const countWrite = () => {
                    writes += 1;
                    return false;
                };

                Object.assign(h.store, { complete: countWrite, failAttempt: countWrite, failTerminal: countWrite });

                const logCount = h.logs.length;
                settle(first);
                await settlePromises();

                assertEqual(0, writes);
                Object.assign(h.store, { complete, failAttempt, failTerminal });

                assertEqual('running', h.store.get(id).status);
                assertEqual(1, h.logs.length - logCount);
                assertEqual(level, h.logs.at(-1).level);
                assert(h.logs.at(-1).message.includes('after its claim expired; outcome discarded'));
                assertEqual(0, firstResult.ran);
                assertEqual(null, firstResult.unexpectedError);

                second.resolve();
                const secondResult = await secondPass;

                assertEqual(1, secondResult.ran);
                assertEqual(null, secondResult.unexpectedError);
                assertEqual('completed', h.store.get(id).status);
            }
        });
    });

    describe('close()', ({ it }) => {
        it('ends the pass, clears its timers, and discards the outcome of a job that settles later', async () => {
            const cases = [
                (slow) => slow.resolve(),
                (slow) => slow.reject(new TypeError('its store was closed')),
            ];

            for (const settle of cases) {
                const slow = deferred();
                const h = makeHarness({ concurrency: 2, entries: [ { name: 'slow', handler: () => slow.promise } ] });

                h.enqueue('slow');
                const running = h.run();
                await h.timers.next(REFILL_MS);

                h.runner.close();
                breakStore(h.store);
                const result = await running;

                assertEqual(0, result.ran);
                assertEqual(null, result.unexpectedError);
                assertEqual(0, h.timers.pending.length);

                settle(slow);
                await settlePromises();

                assertEqual(false, h.logs.some((l) => l.level === 'error'));
                assertEqual('Job settled after the queue closed; outcome discarded', h.logs.at(-1).message);
            }
        });

        it('writes nothing for a handler that settled just before', async () => {
            const slow = deferred();
            const h = makeHarness({ entries: [ { name: 'slow', handler: () => slow.promise } ] });

            h.enqueue('slow');
            const running = h.run();
            await settlePromises();

            slow.resolve();
            h.runner.close();
            breakStore(h.store);

            assertEqual(null, (await running).unexpectedError);
            assertEqual(false, h.logs.some((l) => l.level === 'error'));
        });
    });
});

function makeHarness(options) {
    const { entries, concurrency = 4, random = () => 0.5 } = options;

    const clock = {
        ms: T0,
        now() {
            return new Date(this.ms);
        },
        advance(ms) {
            this.ms += ms;
        },
    };

    const sql = createDurableObjectSqlExecutor(createFakeDurableObjectStorage());
    const timers = createManualTimers();
    const logs = [];
    const record = (level) => (message, info, error) => logs.push({ level, message, info, error });
    const logger = { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };

    const store = new JobStateStore({ sql, logger, random });

    store.migrate();

    const registry = validateJobRegistry(new Map(entries.map((entry) => [
        entry.name,
        { description: `Runs ${ entry.name }`, ...entry },
    ])));

    const runner = new JobRunner({ store, registry, logger, concurrency, retention: RETENTION, refillIntervalMs: REFILL_MS, random, ...timers });

    return {
        store,
        registry,
        runner,
        clock,
        logs,
        timers,
        // Distinct created_at values give a deterministic claim order.
        enqueue: (name, payload, offsetMs = 0) => store.enqueue(new Date(T0 + offsetMs), {
            name,
            payload,
            maxAttempts: registry.get(name).maxAttempts,
            runAt: new Date(T0),
        }),
        run: (runOptions) => runner.runDueJobs({
            now: () => clock.now(),
            createContext: (claimed) => ({ claimed }),
            ...runOptions,
        }),
    };
}

// Runs one job, times it out, and has its handler reject with the error that
// `toError` makes from the signal's reason.
async function runUntilTimeout(toError, extra = {}) {
    let thrown;
    const h = makeHarness({
        entries: [ {
            name: 'slow',
            timeoutSeconds: 2,
            handler: (_context, job) => new Promise((_resolve, reject) => {
                job.signal.addEventListener('abort', () => {
                    thrown = toError(job.signal.reason);
                    reject(thrown);
                });
            }),
            ...extra,
        } ],
    });

    const { id } = h.enqueue('slow');
    const running = h.run();

    (await h.timers.next(2000)).fire();

    return { h, id, result: await running, thrown };
}

// An error with `reason` at the end of a chain of `depth` causes.
function nestCause(reason, depth) {
    let error = reason;

    for (let i = 0; i < depth; i += 1) {
        error = new Error(`link ${ i }`, { cause: error });
    }

    return error;
}

// Moves the clock and the timers past the lease of a job with a 2 s timeout.
async function expireLease(h) {
    await settlePromises();
    h.clock.advance(2000);
    h.timers.pending.find(({ ms }) => ms === 2000).fire();
    h.clock.advance(30 * 1000);

    const lease = h.timers.pending.find(({ ms }) => ms === 32 * 1000);
    assert(lease, 'the lease has a timer');
    lease.fire();
}

// Fails every use of the store, as a closed database does.
function breakStore(store) {
    for (const name of Object.getOwnPropertyNames(JobStateStore.prototype)) {
        store[name] = () => {
            throw new Error('database is not open');
        };
    }
}

function failWith(error) {
    return async () => {
        throw error;
    };
}

function deferred() {
    const result = {};

    result.promise = new Promise((resolve, reject) => {
        result.resolve = resolve;
        result.reject = reject;
    });

    return result;
}
