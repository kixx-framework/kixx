import { OperationalError } from '../../../../kixx/errors/mod.js';


// What the conformance suite's factory returns as `jobs`.
export const CONFORMANCE_JOBS = { succeeds: 'conformance-succeeds', fails: 'conformance-fails' };

// More than a page of `list()` holds by default.
const OTHER_JOBS = 60;

/**
 * Builds the unvalidated registry the conformance suite needs: its two jobs, and one with
 * a schedule.
 * @returns {Map<string, Object>}
 */
export function createConformanceRegistry() {
    const entries = [
        { name: CONFORMANCE_JOBS.succeeds, handler: async () => {} },
        {
            name: CONFORMANCE_JOBS.fails,
            handler: async () => {
                throw Object.assign(new OperationalError('This job always fails'), { retryable: false });
            },
        },
        { name: 'conformance-scheduled', handler: async () => {}, schedule: { cron: '*/15 * * * *' } },
    ];

    return new Map(entries.map((entry) => [ entry.name, { description: 'Test job.', ...entry } ]));
}

/**
 * A clock that starts at the real time, because the suite reads that too, and
 * moves on one millisecond each time it is read, so jobs have an order.
 * @returns {function(): Date}
 */
export function createTickingClock() {
    let time = Date.now();

    return () => {
        time += 1;
        return new Date(time);
    };
}

/**
 * Makes a queue behave as a live one that others use. It holds finished,
 * failed, and pending jobs already, each `enqueue()` is followed by one from
 * somebody else, and whatever is due has run before a call returns.
 * @param {import('../../../../plugins/job-queue/lib/job-queue-interface.js').JobQueueInterface} queue
 * @param {Object} context
 * @param {function(): Promise<void>} runDueJobs - Runs everything that is due.
 * @returns {Promise<import('../../../../plugins/job-queue/lib/job-queue-interface.js').JobQueueInterface>}
 */
export async function makeBusyQueue(queue, context, runDueJobs) {
    for (let i = 0; i < OTHER_JOBS; i += 1) {
        await queue.enqueue(context, CONFORMANCE_JOBS.succeeds, { other: i });
        await queue.enqueue(context, CONFORMANCE_JOBS.succeeds, { other: i }, { delaySeconds: 1800 });
        await queue.enqueue(context, CONFORMANCE_JOBS.fails, { other: i });
    }

    await runDueJobs();

    async function callThenRun(method, args) {
        try {
            return await queue[method](...args);
        } finally {
            await runDueJobs();
        }
    }

    return {
        async enqueue(...args) {
            const result = await callThenRun('enqueue', args);

            await queue.enqueue(context, CONFORMANCE_JOBS.succeeds, { other: true }, { delaySeconds: 1800 });
            return result;
        },
        get: (...args) => callThenRun('get', args),
        list: (...args) => callThenRun('list', args),
        retry: (...args) => callThenRun('retry', args),
        listSchedules: (...args) => callThenRun('listSchedules', args),
    };
}
