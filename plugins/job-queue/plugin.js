import { buildJobRegistry } from './lib/declared-jobs.js';


/**
 * Checks every job the app and the plugins declare, and hands them to the
 * queue. A project with no jobs gets an empty registry. The platform's adapter
 * registers the JobQueue service.
 * @param {import('../../kixx/context/application-context.js').default} context
 * @throws {AssertionError} When a job module is invalid; the message names the job and its owner
 */
export function initialize(context) {
    context.getService('JobQueue').setRegistry(buildJobRegistry(context.jobs));
}
