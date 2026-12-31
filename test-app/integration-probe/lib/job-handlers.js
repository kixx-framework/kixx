// The probe's job route. The queue has no HTTP enqueue of its own, so this
// one puts the plugin's own jobs on it for the integration suite.
import { BadRequestError } from '../../../kixx/errors/mod.js';
import { PROBE_JOBS } from './probe-jobs.js';


/**
 * Enqueues one of the plugin's jobs from a JSON body, `{ name, payload, key,
 * delaySeconds }`, and answers what the queue recorded. Any other job's name
 * is a 400: a request here must not run the app's work.
 */
export async function postJob(context, request, response) {
    const { name, payload = null, key, delaySeconds } = await request.json() ?? {};

    if (!PROBE_JOBS.includes(name)) {
        throw new BadRequestError(`name must be one of ${ PROBE_JOBS.join(', ') }`);
    }

    const job = await context.getService('JobQueue').enqueue(context, name, payload, { key, delaySeconds });

    return response.respondWithJSON(201, job);
}
