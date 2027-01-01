import JobLogger from './job-logger.js';


/**
 * Creates the context a job handler runs with: a background context, with no
 * request and no user, whose logger stamps every entry with `jobId` and
 * `jobName`.
 * @param {import('../../../kixx/context/application-context.js').default} context - The application context
 * @param {Object} env - Environment variables, secrets, and bindings for this run
 * @param {{id: string, name: string}} job - The claimed job
 * @returns {import('../../../kixx/context/request-context.js').default}
 */
export function createContextForJob(context, env, job) {
    return context.createBackgroundContext(env, {
        logger: new JobLogger(context.logger, { jobId: job.id, jobName: job.name }),
    });
}
