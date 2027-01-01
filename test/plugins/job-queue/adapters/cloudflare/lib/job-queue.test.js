import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import JobQueue from '../../../../../../plugins/job-queue/adapters/cloudflare/lib/job-queue.js';
import { JobQueueHost } from '../../../../../../plugins/job-queue/adapters/cloudflare/lib/job-queue-host.js';
import JobQueueStoreCore from '../../../../../../plugins/job-queue/adapters/cloudflare/lib/job-queue-store-core.js';
import { validateJobRegistry } from '../../../../../../plugins/job-queue/lib/job-registry.js';
import Logger from '../../../../../../kixx/logger/logger.js';
import { NotFoundError } from '../../../../../../kixx/errors/mod.js';
import { createFakeDurableObjectNamespace, fireFakeAlarm } from '../../../../../fakes/durable-object.js';
import jobQueueConformance from '../../../lib/job-queue-conformance.js';
import {
    CONFORMANCE_JOBS,
    createConformanceRegistry,
    createTickingClock,
    makeBusyQueue,
} from '../../../helpers/conformance-queues.js';
import { createManualTimers } from '../../../helpers/manual-timers.js';
import { createRecurringTestRegistry } from '../../../helpers/example-noop-heartbeat.js';


const T0 = Date.UTC(2026, 2, 10, 0, 0, 0);

const standingClock = () => new Date(T0);


// The service over a fake namespace whose stubs behave like RPC. `names` holds
// each name a stub was asked for, and `objects` each object created.
function makeService({ registry, now = standingClock } = {}) {
    const host = new JobQueueHost();
    const timers = createManualTimers();

    host.logger = new Logger({ name: 'Test', level: 'NONE' });
    host.config = {
        enabled: true,
        concurrency: 2,
        softDeadlineSeconds: 20,
        retention: { completedMaxAgeDays: 7, failedMaxAgeDays: 30 },
    };
    host.createContext = (env, job) => ({ env, job });

    const service = new JobQueue({ host, bindingName: 'JOBS', now });

    service.setRegistry(validateJobRegistry(registry ?? new Map([
        [ 'one', { name: 'one', description: 'Test job one.', handler: async () => {} } ],
    ])));

    const names = [];
    const objects = [];

    const namespace = createFakeDurableObjectNamespace((state) => {
        const object = new JobQueueStoreCore({
            ctx: state,
            env: {},
            host,
            now,
            setTimeout: timers.setTimeout,
            clearTimeout: timers.clearTimeout,
        });

        objects.push({ object, state });
        return object;
    });

    const context = {
        env: {
            JOBS: {
                getByName(name) {
                    names.push(name);
                    return namespace.getByName(name);
                },
            },
        },
    };

    return { host, service, names, objects, context };
}

// What the conformance suite asks for. The test fires the alarm.
function makeConformanceSubject() {
    const now = createTickingClock();
    const { service, objects, context } = makeService({ registry: createConformanceRegistry(), now });

    // An alarm that ran jobs is due again at once, until one finds nothing.
    async function runDueJobs() {
        const [ { object, state } ] = objects;
        let fired;

        do {
            fired = await fireFakeAlarm({ state, object, now: () => now().getTime() });

            if (fired?.error) {
                throw fired.error;
            }
        } while (fired);
    }

    return { queue: service, context, jobs: CONFORMANCE_JOBS, settle: runDueJobs, runDueJobs };
}

function catchAsync(promise) {
    return promise.then(() => null, (error) => error);
}


describe('job-queue Cloudflare JobQueue', ({ describe, it }) => {

    describe('with a queue of its own', ({ describe }) => {
        jobQueueConformance(describe, makeConformanceSubject);
    });

    describe('with a busy queue that already holds jobs', ({ describe }) => {
        let shared;

        jobQueueConformance(describe, () => {
            shared ??= (async () => {
                const subject = makeConformanceSubject();
                return { ...subject, queue: await makeBusyQueue(subject.queue, subject.context, subject.runDueJobs) };
            })();

            return shared;
        });
    });

    it('resolves the stub from context.env on every call', async () => {
        const { service, names, context } = makeService();

        const { id } = await service.enqueue(context, 'one', { a: 1 }, { key: 'k', delaySeconds: 60 });
        const job = await service.get(context, id);

        assertEqual('default,default', names.join(','));
        assertEqual('one', job.name);
        assertEqual('k', job.key);
        assertEqual(1, job.payload.a);
        assertEqual(new Date(T0 + 60000).toISOString(), job.runAt);
    });

    it('rejects unregistered names locally as an AssertionError', async () => {
        const { service, names, context } = makeService();
        const error = await catchAsync(service.enqueue(context, 'nope', null));

        assertEqual('AssertionError', error.name);
        assertEqual(0, names.length);
    });

    it('enqueues straight into the Durable Object from a job context, never through a stub', async () => {
        const { host, service } = makeService();
        const direct = { enqueue: async () => ({ id: 'direct' }) };
        const jobContext = { env: {} };

        host.directQueues.set(jobContext, direct);

        assertEqual('direct', (await service.enqueue(jobContext, 'one', null)).id);
    });

    it('restores application error classes thrown over RPC', async () => {
        const { service, context } = makeService();
        const error = await catchAsync(service.retry(context, 'missing'));

        assert(error instanceof NotFoundError);
        assertEqual(true, error.cause.remote);
        assertMatches('missing', error.message);
    });

    it('creates the Durable Object on wake(), which reads the schedules and sets the first alarm (PLUG-2)', async () => {
        const { service, objects, context } = makeService({ registry: createRecurringTestRegistry() });

        assertEqual(0, objects.length);
        assertEqual(true, await service.wake(context));
        assertEqual(1, objects.length);

        const [ { object, state } ] = objects;
        const [ schedule ] = await object.listSchedules();

        assertEqual('2026-03-10T00:15:00.000Z', schedule.nextRunAt);
        assert(await state.storage.getAlarm() !== null);
    });

    it('fails when the binding is missing', async () => {
        const { service } = makeService();
        const error = await catchAsync(service.get({ env: {} }, 'id'));

        assertMatches('JOBS', error.message);
    });
});
