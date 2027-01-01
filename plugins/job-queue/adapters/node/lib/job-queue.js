import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import JobStateStore from '../../../lib/job-state-store.js';
import JobRunner from '../../../lib/job-runner.js';
import { resolveEnqueue } from '../../../lib/enqueue-options.js';
import { createSqliteExecutor } from './sqlite-executor.js';
import {
    AssertionError,
    assert,
    assertFunction,
    assertNonEmptyString,
} from '../../../../../kixx/assertions/mod.js';


// How long a write waits for another process's lock before SQLite raises
// SQLITE_BUSY, e.g. when two app processes briefly share one file during a restart.
const BUSY_TIMEOUT_MS = 5000;


/**
 * Node.js SQLite-backed JobQueue service with an in-process runner loop.
 *
 * All queue semantics live in the shared JobStateStore and JobRunner; this
 * adapter supplies the SQLite file, the loop, and lifecycle. The loop runs one
 * pass at a time: a pass keeps filling slots while work is due, and when a
 * pass finds nothing the loop waits a fixed polling interval. A pass that waits
 * for running jobs with a slot free looks for new work at the same interval.
 * There is no enqueue nudge, so newly due work waits up to one interval.
 *
 * @implements {import('../../../lib/job-queue-interface.js').JobQueueInterface}
 */
export default class JobQueue {

    #logger;
    #path;
    #sqliteOptions;
    #enabled;
    #pollIntervalMs;
    #concurrency;
    #drainTimeoutMs;
    #retention;
    #createContext;
    #now;
    #setTimeout;
    #clearTimeout;

    #database = null;
    #store = null;
    #runner = null;
    #registry = new Map();
    #isReconciled = false;
    #isClosed = false;

    #isStopping = false;
    #loopPromise = null;
    #sleepTimer = null;
    #wakeSleep = null;

    /**
     * @param {Object} options
     * @param {Object} options.logger
     * @param {string} options.path - Resolved SQLite file path.
     * @param {boolean} options.enabled - When false, jobs are recorded but never run.
     * @param {number} options.pollIntervalSeconds - Idle wait between passes, and how often a busy pass with a free slot looks for work.
     * @param {number} options.concurrency - Maximum jobs running at once.
     * @param {number} options.drainTimeoutSeconds - Longest stop() waits for in-flight jobs.
     * @param {import('../../../lib/job-state-store.js').JobRetention} options.retention
     * @param {function(Object): Object} options.createContext - Builds a handler context from a claimed job.
     * @param {Object} [options.sqliteOptions] - Forwarded to the `DatabaseSync` constructor.
     * @param {function(): Date} [options.now] - Clock. Defaults to the system clock.
     * @param {function(function(): void, number): *} [options.setTimeout] - Defaults to the global.
     * @param {function(*): void} [options.clearTimeout] - Defaults to the global.
     */
    constructor(options) {
        const {
            logger,
            path: filepath,
            enabled,
            pollIntervalSeconds,
            concurrency,
            drainTimeoutSeconds,
            retention,
            createContext,
            sqliteOptions = {},
            now = () => new Date(),
            setTimeout: startTimer = (callback, ms) => globalThis.setTimeout(callback, ms),
            clearTimeout: stopTimer = (timer) => globalThis.clearTimeout(timer),
        } = options ?? {};

        assert(logger, 'JobQueue requires a logger');
        assertNonEmptyString(filepath, 'JobQueue options.path');
        assertFunction(createContext, 'JobQueue options.createContext');

        this.#logger = logger;
        this.#path = filepath;
        this.#sqliteOptions = sqliteOptions;
        this.#enabled = enabled === true;
        this.#pollIntervalMs = pollIntervalSeconds * 1000;
        this.#concurrency = concurrency;
        this.#drainTimeoutMs = drainTimeoutSeconds * 1000;
        this.#retention = retention;
        this.#createContext = createContext;
        this.#now = now;
        this.#setTimeout = startTimer;
        this.#clearTimeout = stopTimer;
    }

    /**
     * Installs the job registry. Called once, by the plugin's `initialize()`.
     * @param {Map<string, import('../../../lib/job-registry.js').ResolvedJobEntry>} registry - Output of `validateJobRegistry()`.
     */
    setRegistry(registry) {
        assert(registry instanceof Map, 'JobQueue#setRegistry() registry must be a Map');

        this.#registry = registry;
        this.#runner = null;
        this.#isReconciled = false;
    }

    /**
     * Records a job to run as soon as possible, at `runAt`, or after `delaySeconds`.
     * @param {Object} _context - Request or job context; unused by this adapter.
     * @param {string} name - Registered job name.
     * @param {*} payload - JSON-serializable payload.
     * @param {import('../../../lib/job-queue-interface.js').JobEnqueueOptions} [options]
     * @returns {Promise<import('../../../lib/job-queue-interface.js').JobEnqueueResult>}
     */
    async enqueue(_context, name, payload, options) {
        const now = this.#now();
        const { entry, runAt, key } = resolveEnqueue(this.#registry, name, options, now);

        return this.#getStore().enqueue(now, {
            name,
            payload,
            runAt,
            key,
            maxAttempts: entry.maxAttempts,
        });
    }

    async get(_context, id) {
        return this.#getStore().get(id);
    }

    async list(_context, options) {
        return this.#getStore().list(options);
    }

    async retry(_context, id) {
        return this.#getStore().retry(this.#now(), id);
    }

    async listSchedules(_context) {
        return this.#getStore().listSchedules();
    }

    /**
     * Migrates, reconciles schedules, and starts the runner loop. A no-op when
     * the queue is disabled, already started, or stopped.
     * @param {Object} options
     * @param {function(Error): void} options.onUnexpectedError - Called once with the first unexpected job error;
     *   the loop has stopped by then. The caller owns the fatal-error policy.
     */
    start(options) {
        const { onUnexpectedError } = options ?? {};

        assertFunction(onUnexpectedError, 'JobQueue#start() options.onUnexpectedError');

        // A shutdown that begins during startup can stop the queue first.
        if (this.#isStopping) {
            return;
        }

        if (!this.#enabled) {
            this.#logger.info('Job queue is disabled; jobs are recorded but not run');
            return;
        }

        if (this.#loopPromise) {
            return;
        }

        this.#prepare(this.#now());
        this.#loopPromise = this.#loop(onUnexpectedError);
        this.#logger.info('Job queue started', { concurrency: this.#concurrency });
    }

    /**
     * Stops claiming new jobs and waits for in-flight jobs, up to the drain
     * timeout. A job still running after that keeps its lease and is retried
     * once the lease expires. Returns at once when the loop never ran. The
     * queue can't be started again, but still records and lists jobs.
     * @returns {Promise<void>}
     */
    async stop() {
        this.#isStopping = true;
        this.#wakeSleep?.();

        const loopPromise = this.#loopPromise;

        if (!loopPromise) {
            return;
        }

        let timer;
        const timeout = new Promise((resolve) => {
            timer = this.#setTimeout(() => {
                this.#logger.warn('Job queue drain timed out; in-flight jobs will be retried after their lease expires');
                resolve();
            }, this.#drainTimeoutMs);
        });

        await Promise.race([ loopPromise, timeout ]);
        this.#clearTimeout(timer);
        this.#loopPromise = null;
    }

    /**
     * Runs one runner pass: due schedules, then due jobs until none is claimable.
     * Used by the loop and by tests. A no-op when the queue is disabled.
     * @param {Object} [options]
     * @param {(Date|function(): Date)} [options.now] - Clock override for tests.
     * @returns {Promise<{ran: number, unexpectedError: (Error|null)}>}
     */
    async processDueJobs(options) {
        const { now } = options ?? {};

        if (!this.#enabled) {
            return { ran: 0, unexpectedError: null };
        }

        let clock = this.#now;

        if (now instanceof Date) {
            clock = () => now;
        } else if (typeof now === 'function') {
            clock = now;
        }

        this.#prepare(clock());

        return this.#getRunner().runDueJobs({
            now: clock,
            createContext: this.#createContext,
            shouldStop: () => this.#isStopping,
        });
    }

    /**
     * Closes the database. Idempotent. Call stop() first to drain in-flight jobs.
     * The outcome of a job that still runs is discarded.
     */
    close() {
        if (this.#isClosed) {
            return;
        }

        this.#isClosed = true;
        this.#isStopping = true;
        this.#wakeSleep?.();
        this.#runner?.close();
        this.#database?.close();
        this.#database = null;
        this.#store = null;
        this.#runner = null;
    }

    async #loop(onUnexpectedError) {
        while (!this.#isStopping) {
            let result;

            try {
                result = await this.processDueJobs();
            } catch (error) {
                // The runner reports job failures in its result; a throw here
                // means the queue itself (the database) is broken.
                this.#logger.error('Job queue pass failed', null, error);
                onUnexpectedError(error);
                return;
            }

            if (result.unexpectedError) {
                onUnexpectedError(result.unexpectedError);
                return;
            }

            // A pass that ran jobs may have made more work due (chained jobs).
            // A stop during the pass had no sleep to wake.
            if (result.ran === 0 && !this.#isStopping) {
                await this.#sleep(this.#pollIntervalMs);
            }
        }
    }

    #sleep(ms) {
        return new Promise((resolve) => {
            const done = () => {
                this.#clearTimeout(this.#sleepTimer);
                this.#sleepTimer = null;
                this.#wakeSleep = null;
                resolve();
            };

            this.#wakeSleep = done;
            this.#sleepTimer = this.#setTimeout(done, ms);
            this.#sleepTimer.unref();
        });
    }

    #getStore() {
        if (this.#isClosed) {
            throw new AssertionError('JobQueue has been closed');
        }

        if (!this.#store) {
            if (this.#path !== ':memory:') {
                fs.mkdirSync(path.dirname(this.#path), { recursive: true });
            }

            this.#database = new DatabaseSync(this.#path, this.#sqliteOptions);

            // The busy timeout makes a contended write from another process wait
            // rather than fail. It comes first, because switching to WAL takes a
            // lock too. WAL lets readers proceed during a write.
            this.#database.exec(`PRAGMA busy_timeout = ${ BUSY_TIMEOUT_MS }`);
            this.#database.exec('PRAGMA journal_mode = WAL');

            this.#store = new JobStateStore({
                sql: createSqliteExecutor(this.#database),
                logger: this.#logger,
            });
            this.#store.migrate();
        }

        return this.#store;
    }

    // Reconciles declared schedules into the store once per registry.
    #prepare(now) {
        const store = this.#getStore();

        if (!this.#isReconciled) {
            store.reconcileSchedules(now, this.#registry);
            this.#isReconciled = true;
        }
    }

    #getRunner() {
        if (!this.#runner) {
            this.#runner = new JobRunner({
                store: this.#getStore(),
                registry: this.#registry,
                logger: this.#logger,
                concurrency: this.#concurrency,
                retention: this.#retention,
                refillIntervalMs: this.#pollIntervalMs,
                setTimeout: this.#setTimeout,
                clearTimeout: this.#clearTimeout,
            });
        }

        return this.#runner;
    }
}
