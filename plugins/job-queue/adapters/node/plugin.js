import JobQueue from './lib/job-queue.js';
import { assertValidJobQueueConfig } from '../../lib/job-queue-config.js';
import { createContextForJob } from '../../lib/job-context.js';
import {
    assert,
    assertFunction,
    assertNonEmptyString,
} from '../../../../kixx/assertions/mod.js';


// Together with the server's own 10-second shutdown limit, this leaves time to
// close every service cleanly.
const MAX_DRAIN_TIMEOUT_SECONDS = 8;


// Opens no database: tools that never call start() boot the app too.
export function register(context) {
    const { config, logger } = context;
    const queueConfig = assertValidJobQueueConfig(config?.env);

    assertNonEmptyString(
        queueConfig.path,
        'job-queue node adapter requires context.config.env.JOB_QUEUE.path',
    );
    assertFunction(
        config?.resolveFilepath,
        'job-queue node adapter requires context.config.resolveFilepath',
    );
    assert(
        Number.isFinite(queueConfig.pollIntervalSeconds) && queueConfig.pollIntervalSeconds > 0,
        'job-queue node adapter requires context.config.env.JOB_QUEUE.pollIntervalSeconds to be a positive number',
    );
    assert(
        Number.isFinite(queueConfig.drainTimeoutSeconds)
            && queueConfig.drainTimeoutSeconds > 0
            && queueConfig.drainTimeoutSeconds <= MAX_DRAIN_TIMEOUT_SECONDS,
        `job-queue node adapter requires context.config.env.JOB_QUEUE.drainTimeoutSeconds to be a positive number of at most ${ MAX_DRAIN_TIMEOUT_SECONDS }`,
    );

    const storePath = config.resolveFilepath(queueConfig.path);
    assertNonEmptyString(
        storePath,
        'job-queue node adapter context.config.resolveFilepath() must return a non-empty string',
    );

    context.registerService('JobQueue', new JobQueue({
        logger,
        path: storePath,
        enabled: queueConfig.enabled,
        pollIntervalSeconds: queueConfig.pollIntervalSeconds,
        concurrency: queueConfig.concurrency,
        drainTimeoutSeconds: queueConfig.drainTimeoutSeconds,
        retention: {
            completedMaxAgeDays: queueConfig.retention.completedMaxAgeDays,
            failedMaxAgeDays: queueConfig.retention.failedMaxAgeDays,
        },
        // Handlers run with the application's shared services and the boot environment.
        createContext: (job) => createContextForJob(context, context.env, job),
    }));
}

// Launches the loop and returns while it runs.
export function start(context, { onUnexpectedError }) {
    context.getService('JobQueue').start({ onUnexpectedError });
}

export async function stop(context) {
    await context.getService('JobQueue').stop();
}
