import JobQueue from './lib/job-queue.js';
import defaultHost from './lib/job-queue-host.js';
import { assertValidJobQueueConfig } from '../../lib/job-queue-config.js';
import { createContextForJob } from '../../lib/job-context.js';
import { assert, assertNonEmptyString } from '../../../../kixx/assertions/mod.js';


export function register(context) {
    const { config, logger } = context;
    const queueConfig = assertValidJobQueueConfig(config?.env);

    assertNonEmptyString(
        queueConfig.durableObject?.bindingName,
        'job-queue cloudflare adapter requires context.config.env.JOB_QUEUE.durableObject.bindingName',
    );
    assert(
        Number.isFinite(queueConfig.softDeadlineSeconds) && queueConfig.softDeadlineSeconds > 0,
        'job-queue cloudflare adapter requires context.config.env.JOB_QUEUE.softDeadlineSeconds to be a positive number',
    );

    // The Durable Object is built by the runtime, so it reads these from the host.
    defaultHost.logger = logger;
    defaultHost.config = {
        enabled: queueConfig.enabled,
        concurrency: queueConfig.concurrency,
        softDeadlineSeconds: queueConfig.softDeadlineSeconds,
        retention: {
            completedMaxAgeDays: queueConfig.retention.completedMaxAgeDays,
            failedMaxAgeDays: queueConfig.retention.failedMaxAgeDays,
        },
    };
    defaultHost.createContext = (env, job) => createContextForJob(context, env, job);

    context.registerService('JobQueue', new JobQueue({
        host: defaultHost,
        bindingName: queueConfig.durableObject.bindingName,
    }));
}

// A deploy creates no Durable Object. The first call to it does, and its
// constructor then reads the schedules and sets the alarm.
export async function wake(context) {
    await context.getService('JobQueue').wake(context);
}
