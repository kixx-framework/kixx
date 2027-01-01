import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import { register, wake } from '../../../../../plugins/job-queue/adapters/cloudflare/plugin.js';
import JobQueue from '../../../../../plugins/job-queue/adapters/cloudflare/lib/job-queue.js';
import JobQueueStoreCore from '../../../../../plugins/job-queue/adapters/cloudflare/lib/job-queue-store-core.js';
import { validateJobRegistry } from '../../../../../plugins/job-queue/lib/job-registry.js';
import ApplicationContext from '../../../../../kixx/context/application-context.js';
import Logger from '../../../../../kixx/logger/logger.js';
import { createFakeDurableObjectNamespace, fireFakeAlarm } from '../../../../fakes/durable-object.js';


const T0 = Date.UTC(2026, 2, 10, 0, 0, 0);

function makeContext(overrides = {}) {
    return new ApplicationContext({
        runtime: {},
        env: {},
        logger: new Logger({ name: 'Test', level: 'NONE' }),
        config: {
            env: {
                JOB_QUEUE: {
                    enabled: true,
                    concurrency: 4,
                    softDeadlineSeconds: 20,
                    durableObject: { bindingName: 'JOBS' },
                    retention: { completedMaxAgeDays: 7, failedMaxAgeDays: 30 },
                    ...overrides,
                },
            },
        },
    });
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('job-queue Cloudflare adapter', ({ it }) => {
    it('registers the JobQueue service', () => {
        const context = makeContext();

        register(context);

        assert(context.getService('JobQueue') instanceof JobQueue);
    });

    it('names the path of an invalid setting', () => {
        const cases = [
            [ 'concurrency', { concurrency: 0 } ],
            [ 'softDeadlineSeconds', { softDeadlineSeconds: 0 } ],
            [ 'softDeadlineSeconds', { softDeadlineSeconds: 121 } ],
            [ 'retention.failedMaxAgeDays', { retention: { completedMaxAgeDays: 7, failedMaxAgeDays: 1.5 } } ],
            [ 'durableObject.bindingName', { durableObject: {} } ],
            // The v6 key isn't read.
            [ 'durableObject.bindingName', { durableObject: undefined, durableObjectBindingName: 'JOBS' } ],
        ];

        for (const [ name, overrides ] of cases) {
            const error = catchError(() => register(makeContext(overrides)));

            assertMatches(`context.config.env.JOB_QUEUE.${ name }`, error?.message);
        }
    });

    // The Durable Object is given no host here, as the runtime gives it none.
    it('wakes the Durable Object, which runs jobs with a context that reaches services (DATA-4)', async () => {
        const context = makeContext();
        const objects = [];
        const clock = { ms: T0 };
        const seen = {};

        const mailer = {};
        context.registerService('Mailer', mailer);
        register(context);

        const handler = async (jobContext) => {
            seen.mailer = jobContext.getService('Mailer');
            seen.env = jobContext.env;

            // Writes to its own object, and not through the binding.
            seen.chained = await jobContext.getService('JobQueue').enqueue(jobContext, 'two', null, { delaySeconds: 3600 });
        };

        context.getService('JobQueue').setRegistry(validateJobRegistry(new Map([
            [ 'one', { name: 'one', description: 'One.', handler, schedule: { cron: '*/15 * * * *' } } ],
            [ 'two', { name: 'two', description: 'Two.', handler } ],
        ])));

        // What the runtime gives the object. It holds no JOBS binding, so an
        // enqueue that used it would fail.
        const objectEnv = { OBJECT_ENV: 'yes' };

        const env = {
            JOBS: createFakeDurableObjectNamespace((state) => {
                const object = new JobQueueStoreCore({ ctx: state, env: objectEnv, now: () => new Date(clock.ms) });
                objects.push({ state, object });
                return object;
            }),
        };

        await wake(context.createBackgroundContext(env));

        assertEqual(1, objects.length);

        clock.ms += 15 * 60 * 1000;
        const fired = await fireFakeAlarm({ ...objects[0], now: () => clock.ms });

        assertEqual(null, fired.error);
        assertEqual(mailer, seen.mailer);
        assertEqual(objectEnv, seen.env);
        assertEqual('pending', (await objects[0].object.get(seen.chained.id)).status);
    });
});
