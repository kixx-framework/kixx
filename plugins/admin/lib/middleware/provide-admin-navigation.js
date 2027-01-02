/**
 * Adds the panel's navigation for the signed-in user, which the base template
 * and the dashboard render.
 *
 * Runs after authenticateAdminUser, so context.user is set. It runs for every
 * method, because a rejected or one-time POST renders a page too.
 *
 * @param {import('../../../../kixx/context/request-context.js').default} context - Active request context
 * @param {import('../../../../kixx/http-router/server-request-interface.js').ServerRequestInterface} request - Incoming request
 * @param {import('../../../../kixx/http-router/server-response.js').default} response - Current response state
 * @returns {import('../../../../kixx/http-router/server-response.js').default} Response carrying `adminNav` props
 */
export default function provideAdminNavigation(context, request, response) {
    return response.updateProps({
        adminNav: context.getService('AdminNavigation').forUser(context.user, request.url.pathname),
    });
}
