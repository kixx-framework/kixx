import { AssertionError } from '../../../../../kixx/errors/mod.js';
import { isAdminSessionId } from '../../admin-session.js';


/**
 * Deletes a stored admin session so its cookie no longer authenticates.
 *
 * A missing, malformed, expired, or already-deleted session is not an error:
 * the browser ends up logged out either way.
 *
 * @param {import('../../../../../kixx/context/request-context.js').default} context - Active request context
 * @param {string|null} sessionId - UserSession record id read from the admin session cookie
 * @returns {Promise<void>}
 * @throws {AssertionError} When an unexpected storage failure occurs while deleting the session
 */
export async function endAdminSession(context, sessionId) {
    // The id comes from a cookie. The store refuses some keys with an unexpected
    // error, so an id this plugin never generated doesn't reach it.
    if (!isAdminSessionId(sessionId)) {
        return;
    }

    const sessions = context.getCollection('UserSession');

    try {
        await sessions.delete(context, sessionId);
    } catch (cause) {
        throw new AssertionError('Unexpected error while deleting an admin session', { cause });
    }
}
