import JobStateStore from '../../../lib/job-state-store.js';
import JobRunner from '../../../lib/job-runner.js';
import { resolveEnqueue } from '../../../lib/enqueue-options.js';
import { assert } from '../../../../../kixx/assertions/mod.js';
import { createDurableObjectSqlExecutor } from './durable-object-sql-executor.js';
import defaultHost from './job-queue-host.js';


// When a pass ran nothing, never re-arm sooner than this, so a wake time that
// stays in the past cannot spin the alarm in a hot loop.
const MIN_IDLE_REARM_MS = 1000;

// While jobs run and a slot is free, how often a pass looks for new work.
const REFILL_INTERVAL_MS = 1000;

// How long to wait after a pass that failed, such as on a storage error.
const FAILED_PASS_REARM_MS = 60 * 1000;


/**
 * The behaviour of the JobQueueStore Durable Object, kept free of the
 * `cloudflare:workers` import so it can be tested with a fake `ctx`.
 *
 * The constructor migrates the schema, reconciles declared schedules, and
 * arms the alarm under `blockConcurrencyWhile`, so a deploy's registry
 * changes are picked up as soon as the object is instantiated. When an alarm
 * is already set, it may move that alarm earlier, never later.
 *
 * `alarm()` runs due jobs inside one invocation with a soft deadline, then
 * re-arms: immediately when work remains, otherwise at the next wake time. A
 * pass that fails is tried again a minute later, so the chain of alarms, which
 * nothing else restarts but a call to `wake()`, doesn't break.
 */
export default class JobQueueStoreCore {

    #ctx;
    #env;
    #host;
    #now;
    #store;
    #runner;

    /**
     * @param {Object} options
     * @param {Object} options.ctx - Durable Object state.
     * @param {Object} options.env - Worker environment bindings; passed to job contexts.
     * @param {import('./job-queue-host.js').JobQueueHost} [options.host] - Defaults to the host the plugin fills at boot.
     * @param {function(): Date} [options.now] - Clock; injectable for tests.
     * @param {function(function(): void, number): *} [options.setTimeout] - Defaults to the global.
     * @param {function(*): void} [options.clearTimeout] - Defaults to the global.
     */
    constructor(options) {
        const { ctx, env, host = defaultHost, now = () => new Date() } = options;

        assert(host.registry, 'JobQueueStore requires the application to have installed a job registry');
        assert(host.config, 'JobQueueStore requires the job queue plugin to have been registered');

        this.#ctx = ctx;
        this.#env = env;
        this.#host = host;
        this.#now = now;

        this.#store = new JobStateStore({
            sql: createDurableObjectSqlExecutor(ctx.storage),
            logger: host.logger,
        });

        this.#runner = new JobRunner({
            store: this.#store,
            registry: host.registry,
            logger: host.logger,
            concurrency: host.config.concurrency,
            retention: host.config.retention,
            refillIntervalMs: REFILL_INTERVAL_MS,
            setTimeout: options.setTimeout,
            clearTimeout: options.clearTimeout,
        });

        // Requests must not observe a partially initialized schema or stale schedules.
        this.ready = ctx.blockConcurrencyWhile(async () => {
            this.#store.migrate();

            if (host.config.enabled) {
                const now = this.#now();

                this.#store.reconcileSchedules(now, host.registry);
                await this.#armNoLaterThan(this.#nextAlarmTime(now, 0));
            }
        });
    }

    /**
     * Called by the Worker once per isolate. The call instantiates the object,
     * so a deploy's schedule changes are picked up without waiting for a job.
     * An object that is already alive sets an alarm if it has none.
     * @returns {Promise<boolean>}
     */
    async wake() {
        if (this.#host.config.enabled && await this.#ctx.storage.getAlarm() === null) {
            await this.#ctx.storage.setAlarm(this.#nextAlarmTime(this.#now(), 0));
        }

        return true;
    }

    async enqueue(name, payload, options) {
        const now = this.#now();
        const { entry, runAt, key } = resolveEnqueue(this.#host.registry, name, options, now);

        const result = this.#store.enqueue(now, {
            name,
            payload,
            runAt,
            key,
            maxAttempts: entry.maxAttempts,
        });

        if (result.created) {
            await this.#armNoLaterThan(Math.max(runAt.getTime(), now.getTime()));
        }

        return result;
    }

    async get(id) {
        return this.#store.get(id);
    }

    async list(options) {
        return this.#store.list(options);
    }

    async retry(id) {
        const now = this.#now();
        const job = this.#store.retry(now, id);

        await this.#armNoLaterThan(now.getTime());
        return job;
    }

    async listSchedules() {
        return this.#store.listSchedules();
    }

    /**
     * Runs due jobs until the soft deadline, then re-arms the alarm.
     *
     * An unexpected job error is logged at error level and NOT rethrown: the
     * job is already failed terminally, and a rethrow would make the platform
     * retry the alarm, which cannot help. The alarm is re-armed first so the
     * remaining queue keeps draining.
     *
     * An error of the queue itself is logged, and the alarm is set for a minute
     * later. The platform retries a failed alarm only six times, then never.
     * @returns {Promise<void>}
     * @throws {Error} When the alarm can't be set, so that the platform retries.
     */
    async alarm() {
        const { config, logger } = this.#host;

        if (!config.enabled) {
            return;
        }

        const deadline = new Date(this.#now().getTime() + (config.softDeadlineSeconds * 1000));

        let alarmTime;
        let unexpectedError = null;

        try {
            const result = await this.#runner.runDueJobs({
                now: this.#now,
                deadline,
                createContext: (job) => this.#createContext(job),
            });

            unexpectedError = result.unexpectedError;
            alarmTime = this.#nextAlarmTime(this.#now(), result.ran);
        } catch (error) {
            logger.error('Job queue pass failed; trying again in a minute', null, error);
            alarmTime = this.#now().getTime() + FAILED_PASS_REARM_MS;
        }

        await this.#ctx.storage.setAlarm(alarmTime);

        if (unexpectedError) {
            logger.error('Unexpected job error; the job queue stopped claiming for this invocation', null, unexpectedError);
        }
    }

    #createContext(job) {
        const context = this.#host.createContext(this.#env, job);
        this.#host.directQueues.set(context, this);
        return context;
    }

    #nextAlarmTime(now, ran) {
        const wake = this.#store.nextWakeTime(now).getTime();
        const floor = now.getTime() + (ran > 0 ? 0 : MIN_IDLE_REARM_MS);

        return Math.max(wake, floor);
    }

    async #armNoLaterThan(target) {
        if (!this.#host.config.enabled) {
            return;
        }

        const current = await this.#ctx.storage.getAlarm();

        if (current === null || current > target) {
            await this.#ctx.storage.setAlarm(target);
        }
    }
}
