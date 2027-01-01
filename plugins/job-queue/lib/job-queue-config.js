import { assert, isBoolean, isPlainObject } from '../../../kixx/assertions/mod.js';


/**
 * Checks the JOB_QUEUE settings every platform reads. Each adapter checks its
 * own beside them.
 * @param {Object} env - The environment's config, `context.config.env`
 * @returns {Object} The JOB_QUEUE block
 * @throws {AssertionError} When a setting is missing or invalid; the message names its path
 */
export function assertValidJobQueueConfig(env) {
    const queueConfig = env?.JOB_QUEUE;

    assert(isPlainObject(queueConfig), 'job-queue plugin requires context.config.env.JOB_QUEUE');
    assert(
        isBoolean(queueConfig.enabled),
        'job-queue plugin requires context.config.env.JOB_QUEUE.enabled to be a boolean',
    );
    assert(
        Number.isInteger(queueConfig.concurrency) && queueConfig.concurrency > 0,
        'job-queue plugin requires context.config.env.JOB_QUEUE.concurrency to be a positive integer',
    );

    const { retention } = queueConfig;

    assert(isPlainObject(retention), 'job-queue plugin requires context.config.env.JOB_QUEUE.retention');
    assert(
        Number.isInteger(retention.completedMaxAgeDays) && retention.completedMaxAgeDays > 0,
        'job-queue plugin requires context.config.env.JOB_QUEUE.retention.completedMaxAgeDays to be a positive integer',
    );
    assert(
        Number.isInteger(retention.failedMaxAgeDays) && retention.failedMaxAgeDays > 0,
        'job-queue plugin requires context.config.env.JOB_QUEUE.retention.failedMaxAgeDays to be a positive integer',
    );

    return queueConfig;
}
