import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import { CONFORMANCE_JOBS, createTickingClock, makeBusyQueue } from './conformance-queues.js';


// Holds jobs in memory. runDueJobs() finishes each that has no delay.
function makeMemoryQueue() {
    const jobs = [];

    return {
        jobs,

        async runDueJobs() {
            for (const job of jobs) {
                job.status = job.delaySeconds ? 'pending' : 'completed';
            }
        },

        async enqueue(_context, name, _payload, options) {
            jobs.push({ name, status: 'pending', delaySeconds: options?.delaySeconds });
            return { id: jobs.length - 1, status: 'pending' };
        },

        async retry(_context, id) {
            jobs[id].status = 'pending';
            return { ...jobs[id] };
        },
    };
}


describe('conformance queue helpers', ({ it }) => {
    it('fills a busy queue, and runs due jobs before a call returns', async () => {
        const queue = makeMemoryQueue();
        const busy = await makeBusyQueue(queue, {}, queue.runDueJobs);

        const count = queue.jobs.length;
        assert(count > 100);
        assert(queue.jobs.some(({ status }) => status === 'pending'));

        const { id, status } = await busy.enqueue({}, CONFORMANCE_JOBS.succeeds, null);

        assertEqual('pending', status);
        assertEqual('completed', queue.jobs[id].status);
        assertEqual(count + 2, queue.jobs.length, 'somebody else enqueued a job too');

        assertEqual('pending', (await busy.retry({}, id)).status);
        assertEqual('completed', queue.jobs[id].status);
    });

    it('moves its clock on at each reading', () => {
        const now = createTickingClock();

        const first = now().getTime();

        assertEqual(first + 1, now().getTime());
    });
});
