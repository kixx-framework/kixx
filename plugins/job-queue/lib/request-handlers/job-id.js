import { NotFoundError } from '../../../../kixx/errors/mod.js';


const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;


/**
 * Reads the job id in a request's path. Every job's id is a UUID, so any other
 * text names no job, and never reaches the queue.
 * @param {import('../../../../kixx/http-router/server-request-interface.js').ServerRequestInterface} request - Incoming request.
 * @returns {string}
 * @throws {NotFoundError} When the id isn't a UUID.
 */
export function readJobId(request) {
    const { id } = request.pathnameParams;

    if (!UUID_PATTERN.test(id)) {
        throw new NotFoundError('No job has this id: a job id is a UUID.');
    }

    return id;
}
