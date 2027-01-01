import { classifyError, isJobTimeout, nextRetryDelayMs } from './retry-policy.js';
import { DEFAULT_TIMEOUT_SECONDS } from './job-registry.js';
import { assert, assertFunction, isUndefined } from '../../../kixx/assertions/mod.js';


// Added to a job's timeout so a handler that aborts right at its timeout still
// has time to record its outcome before the lease expires.
const LEASE_MARGIN_MS = 30 * 1000;

// A pass that stays busy tries to purge this often. The store decides whether
// a purge is due, but opens a write transaction to find out.
const PURGE_ATTEMPT_INTERVAL_MS = 60 * 1000;

// Why a slot stopped waiting for a handler that hasn't settled.
const LEASE_EXPIRED = Symbol('lease expired');
const RUNNER_CLOSED = Symbol('runner closed');


/**
 * Runs claimed jobs through their registered handlers with a slot pool, a
 * soft deadline, per-job timeouts and leases, and error classification. Platform
 * neutral: adapters supply the store, the clock, the deadline, and the
 * context factory, and decide what to do with an unexpected error.
 */
export default class JobRunner {

    #store;
    #registry;
    #logger;
    #concurrency;
    #retention;
    #refillIntervalMs;
    #random;
    #setTimeout;
    #clearTimeout;

    // One callback per running handler; each frees its slot.
    #releases = new Set();
    #isClosed = false;

    /**
     * @param {Object} options
     * @param {import('./job-state-store.js').default} options.store
     * @param {Map<string, import('./job-registry.js').ResolvedJobEntry>} options.registry - Output of `validateJobRegistry()`.
     * @param {Object} options.logger
     * @param {number} options.concurrency - Maximum jobs running at once; a positive integer.
     * @param {import('./job-state-store.js').JobRetention} options.retention
     * @param {number} options.refillIntervalMs - While jobs run and a slot is free, how often to look for new work.
     * @param {function(): number} [options.random=Math.random] - Backoff jitter source; injectable for tests.
     * @param {function(function(): void, number): *} [options.setTimeout] - Starts a job's timeout, its lease, and the refill wait. Defaults to the global.
     * @param {function(*): void} [options.clearTimeout] - Clears one. Defaults to the global.
     */
    constructor(options) {
        const {
            store,
            registry,
            logger,
            concurrency,
            retention,
            refillIntervalMs,
            random = Math.random,
            // Wrapped, because a Worker's timers can't be called as methods of this object.
            setTimeout: startTimer = (callback, ms) => globalThis.setTimeout(callback, ms),
            clearTimeout: stopTimer = (timer) => globalThis.clearTimeout(timer),
        } = options ?? {};

        assert(store, 'JobRunner requires a store');
        assert(registry instanceof Map, 'JobRunner requires a registry Map');
        assert(logger, 'JobRunner requires a logger');
        assert(Number.isInteger(concurrency) && concurrency > 0, 'JobRunner concurrency must be a positive integer');
        assert(retention, 'JobRunner requires retention settings');
        assert(
            Number.isFinite(refillIntervalMs) && refillIntervalMs > 0,
            'JobRunner refillIntervalMs must be a positive number',
        );

        this.#store = store;
        this.#registry = registry;
        this.#logger = logger;
        this.#concurrency = concurrency;
        this.#retention = retention;
        this.#refillIntervalMs = refillIntervalMs;
        this.#random = random;
        this.#setTimeout = startTimer;
        this.#clearTimeout = stopTimer;
    }

    /**
     * Runs every job that is due, then returns.
     *
     * Works in rounds. While it may claim, each round enqueues the schedules
     * that came due, purges when a minute has passed since the last try, and
     * claims jobs until every slot is full or nothing is due. A new round
     * starts when a job settles, or, while a slot is free, after the refill
     * interval, so one slow job doesn't keep the other slots empty.
     *
     * Claiming stops at the deadline, when `shouldStop()` says so, or when a
     * handler raises an unexpected error. In-flight jobs are then awaited, but
     * never past their lease: the deadline bounds new work, not running work.
     * Retention purge runs last.
     * @param {Object} [options]
     * @param {function(): Date} [options.now] - Clock; a function so tests can advance time. Defaults to the system clock.
     * @param {Date} [options.deadline] - Stop claiming once `now()` reaches this time. No deadline when omitted.
     * @param {function(Object): Object} options.createContext - Builds the handler context from the claimed job record.
     * @param {function(): boolean} [options.shouldStop] - Polled before each claim; once true, no further jobs are claimed
     *   (in-flight jobs still finish). Lets an adapter drain on shutdown.
     * @returns {Promise<{ran: number, unexpectedError: (Error|null)}>} Jobs whose handler settled within its lease, and
     *   the first unexpected error if any. The caller owns the platform's fatal-error policy.
     * @throws {Error} When the store fails between jobs. In-flight jobs are awaited first.
     */
    async runDueJobs(options) {
        const { now = () => new Date(), deadline, createContext, shouldStop } = options ?? {};

        assertFunction(createContext, 'JobRunner#runDueJobs() options.createContext');

        const inFlight = new Set();
        const result = { ran: 0, unexpectedError: null };

        let storeFailure = null;
        let lastPurgeAttempt = now().getTime();
        let startNextRound = () => {};

        const mayClaim = () => {
            return !this.#isClosed
                && storeFailure === null
                && result.unexpectedError === null
                && !(shouldStop?.() === true)
                && (isUndefined(deadline) || now().getTime() < deadline.getTime());
        };

        const hasFreeSlot = () => inFlight.size < this.#concurrency;

        const startJob = (claimed) => {
            inFlight.add(claimed);

            this.#runJob(claimed, now, createContext).then(({ isSettled, unexpectedError }) => {
                inFlight.delete(claimed);
                result.ran += isSettled ? 1 : 0;

                // Keep the first one; later failures are still logged where they occur.
                result.unexpectedError = result.unexpectedError ?? unexpectedError;
                startNextRound();
            });
        };

        const startRound = () => {
            this.#store.materializeDueSchedules(now(), this.#registry);

            const nowMs = now().getTime();

            if (nowMs - lastPurgeAttempt >= PURGE_ATTEMPT_INTERVAL_MS) {
                lastPurgeAttempt = nowMs;
                this.#store.purgeExpired(now(), this.#retention);
            }

            while (hasFreeSlot() && mayClaim()) {
                const claimed = this.#store.claimNext(now(), { leaseMs: (name) => this.#leaseMs(name) });

                if (!claimed) {
                    break;
                }

                startJob(claimed);
            }
        };

        // Until a job gives its slot back or, when a free slot could be filled
        // now, the refill interval passes. With every slot full, nothing polls.
        const waitForNextRound = async () => {
            let refillTimer = null;

            await new Promise((resolve) => {
                startNextRound = resolve;

                if (hasFreeSlot() && mayClaim()) {
                    refillTimer = this.#setTimeout(resolve, this.#refillIntervalMs);
                }
            });

            if (refillTimer !== null) {
                this.#clearTimeout(refillTimer);
            }
        };

        for (;;) {
            if (mayClaim()) {
                try {
                    startRound();
                } catch (error) {
                    // Thrown once the running jobs are done, so that no job
                    // outlives its pass. That can take minutes, so log it now.
                    storeFailure = { error };

                    if (inFlight.size > 0) {
                        this.#logger.error('Job queue store failed; waiting for running jobs', null, error);
                    }
                }
            }

            if (inFlight.size === 0) {
                break;
            }

            await waitForNextRound();
        }

        if (storeFailure) {
            throw storeFailure.error;
        }

        if (result.unexpectedError === null && !this.#isClosed) {
            this.#store.purgeExpired(now(), this.#retention);
        }

        return result;
    }

    /**
     * Ends every pass at once and never uses the store again. Call it before
     * closing the store's database. A handler that still runs isn't stopped,
     * but its outcome is discarded.
     */
    close() {
        this.#isClosed = true;

        for (const release of this.#releases) {
            release(RUNNER_CLOSED);
        }
    }

    #leaseMs(name) {
        const timeoutSeconds = this.#registry.get(name)?.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
        return (timeoutSeconds * 1000) + LEASE_MARGIN_MS;
    }

    // Resolves once the job gives its slot back, and never rejects.
    // `isSettled` is false when the handler was left running. A failure outside
    // the handler (a store write, for instance) is an unexpected error too.
    async #runJob(claimed, now, createContext) {
        const logInfo = { jobId: claimed.id, name: claimed.name, attempt: claimed.attempt };

        try {
            this.#logger.info('Job claimed', logInfo);

            const entry = this.#registry.get(claimed.name);

            // Deploy drift: the job was enqueued by a version that knew the name.
            if (!entry) {
                const error = { name: 'UnknownJob', message: `No job is registered under "${ claimed.name }"`, expected: true };

                this.#store.failTerminal(now(), claimed.id, claimed.claimToken, error);
                this.#logger.warn('Job failed; its name is not registered', logInfo);
                return { isSettled: true, unexpectedError: null };
            }

            return await this.#runHandler(claimed, entry, now, createContext, logInfo);
        } catch (error) {
            this.#logger.error('Job runner failed unexpectedly', logInfo, error);
            return { isSettled: true, unexpectedError: error };
        }
    }

    async #runHandler(claimed, entry, now, createContext, logInfo) {
        const controller = new AbortController();
        const { signal } = controller;

        // Abort is cooperative: the handler is still awaited until its lease expires.
        const timeoutTimer = this.#setTimeout(() => {
            controller.abort(new DOMException(`Job timed out after ${ entry.timeoutSeconds }s`, 'TimeoutError'));
        }, entry.timeoutSeconds * 1000);

        const job = Object.freeze({
            id: claimed.id,
            name: claimed.name,
            payload: claimed.payload,
            attempt: claimed.attempt,
            maxAttempts: claimed.maxAttempts,
            scheduledFor: claimed.scheduledFor,
            signal,
        });

        const settled = settleHandler(() => entry.handler(createContext(claimed), job));

        let leaseTimer;
        let release;

        const outcome = await new Promise((resolve) => {
            release = resolve;
            this.#releases.add(release);
            leaseTimer = this.#setTimeout(() => resolve(LEASE_EXPIRED), this.#leaseMs(claimed.name));
            settled.then(resolve);
        });

        this.#releases.delete(release);
        this.#clearTimeout(timeoutTimer);
        this.#clearTimeout(leaseTimer);

        if (outcome === LEASE_EXPIRED || outcome === RUNNER_CLOSED) {
            if (outcome === LEASE_EXPIRED) {
                this.#logger.error('Job lease expired while its handler was running; its slot is free again', logInfo);
            }

            // Only logged. The job belongs to a newer attempt by now, and this
            // pass may be over or the database closed.
            settled.then((lateOutcome) => this.#logDiscardedOutcome(lateOutcome, signal, logInfo));

            return { isSettled: false, unexpectedError: null };
        }

        // The runner can close between the handler settling and this line.
        if (this.#isClosed) {
            this.#logDiscardedOutcome(outcome, signal, logInfo);
            return { isSettled: true, unexpectedError: null };
        }

        if (outcome.isRejected) {
            return {
                isSettled: true,
                unexpectedError: this.#recordFailure(claimed, entry, outcome, signal, now, logInfo),
            };
        }

        // The claim token guards the write: false means the lease expired or
        // the job was reclaimed, so a newer attempt owns it now.
        if (this.#store.complete(now(), claimed.id, claimed.claimToken)) {
            this.#logger.info('Job completed', logInfo);
        } else {
            this.#logDiscardedOutcome(outcome, signal, logInfo);
        }

        return { isSettled: true, unexpectedError: null };
    }

    // Returns the error when it must reach the platform's fatal-error policy, or null.
    #recordFailure(claimed, entry, outcome, signal, now, logInfo) {
        const { error } = outcome;
        const { id, claimToken } = claimed;
        const kind = classifyError(error, signal);
        const isTimeout = isJobTimeout(error, signal);
        const failure = isTimeout ? 'timed out' : 'failed';

        const errorRecord = {
            name: isTimeout ? 'JobTimeoutError' : error?.name ?? 'Error',
            message: isTimeout ? `Job timed out after ${ entry.timeoutSeconds }s` : error?.message ?? String(error),
            stack: error?.stack,
            expected: isTimeout || error?.expected === true,
        };

        let isApplied;
        let message;

        if (kind === 'retryable' && claimed.attempt < claimed.maxAttempts) {
            const delayMs = nextRetryDelayMs(claimed.attempt, this.#random);
            const retryAt = new Date(now().getTime() + delayMs);

            isApplied = this.#store.failAttempt(now(), id, claimToken, errorRecord, retryAt);
            message = `Job attempt ${ failure }; retry scheduled`;
            logInfo = { ...logInfo, retryAt: retryAt.toISOString() };
        } else {
            isApplied = this.#store.failTerminal(now(), id, claimToken, errorRecord);
            message = kind === 'retryable' ? `Job ${ failure }; attempts exhausted` : 'Job failed';
        }

        // Refused: the lease has expired by the clock, though its timer hasn't fired.
        if (!isApplied) {
            this.#logDiscardedOutcome(outcome, signal, logInfo);
            return null;
        }

        if (kind === 'unexpected') {
            this.#logger.error(message, logInfo, error);
            return error;
        }

        this.#logger.warn(message, logInfo, error);
        return null;
    }

    // For a handler that settled after its attempt was over. It never uses the store.
    #logDiscardedOutcome({ isRejected, error }, signal, logInfo) {
        // Services may be closed too, so an error here says little about the job.
        if (this.#isClosed) {
            this.#logger.warn('Job settled after the queue closed; outcome discarded', logInfo, error);
        } else if (!isRejected) {
            this.#logger.warn('Job finished after its claim expired; outcome discarded', logInfo);
        } else if (classifyError(error, signal) === 'unexpected') {
            this.#logger.error('Job failed after its claim expired; outcome discarded', logInfo, error);
        } else {
            this.#logger.warn('Job failed after its claim expired; outcome discarded', logInfo, error);
        }
    }
}

// Runs a handler and resolves to how it settled. Never rejects.
async function settleHandler(callHandler) {
    try {
        await callHandler();
        return { isRejected: false };
    } catch (error) {
        return { isRejected: true, error };
    }
}
