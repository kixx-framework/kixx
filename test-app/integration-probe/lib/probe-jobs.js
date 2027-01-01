// The jobs the plugin's manifest declares, by name, and what the job queue
// conformance suite is given on every target.
import { OperationalError } from '../../../kixx/errors/mod.js';


export const SUCCEEDS_JOB = 'integration-probe-succeeds';
export const FAILS_JOB = 'integration-probe-fails';
export const TIMES_OUT_JOB = 'integration-probe-times-out';
export const SLOW_JOB = 'integration-probe-slow';

// The jobs a request may enqueue. The scheduled one runs on its schedule only.
export const PROBE_JOBS = Object.freeze([ SUCCEEDS_JOB, FAILS_JOB, TIMES_OUT_JOB, SLOW_JOB ]);

// Each wait reads the job once, and a Worker may make only so many calls a
// request. The limit leaves room in the runner's 10 seconds for a failure
// that says what happened.
const SETTLE_WAIT_MS = 200;
const SETTLE_MAX_WAITS = 40;

/**
 * The app's own queue, as the conformance suite's factory returns it. The
 * queue runs its jobs by itself, so settle() only watches.
 *
 * @param {Object} context - The request's context
 * @param {Object} options
 * @param {function(number): Promise<void>} options.wait - Resolves after a number of milliseconds
 * @returns {import('../../../test/plugins/job-queue/lib/job-queue-conformance.js').JobQueueSubject}
 */
export function createJobQueueSubject(context, { wait }) {
    const queue = context.getService('JobQueue');

    return {
        queue,
        context,
        jobs: { succeeds: SUCCEEDS_JOB, fails: FAILS_JOB },

        async settle(id) {
            let status;

            for (let waits = 0; waits <= SETTLE_MAX_WAITS; waits += 1) {
                if (waits > 0) {
                    // eslint-disable-next-line no-await-in-loop
                    await wait(SETTLE_WAIT_MS);
                }

                // eslint-disable-next-line no-await-in-loop
                status = (await queue.get(context, id))?.status;

                if (status === 'completed' || status === 'failed') {
                    return;
                }
            }

            throw new OperationalError(`The job ${ id } is still ${ status } after ${ SETTLE_WAIT_MS * SETTLE_MAX_WAITS } ms`);
        },
    };
}
