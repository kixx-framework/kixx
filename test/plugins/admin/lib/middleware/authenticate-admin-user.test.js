import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy } from 'kixx-assert';

import authenticateAdminUser from '../../../../../plugins/admin/lib/middleware/authenticate-admin-user.js';
import { MALFORMED_IDS, UNKNOWN_ID, breakCollection, catchRejection, useAdmin } from '../../helpers/admin-context.js';


function makeRequest(sessionId) {
    return {
        getCookie(name) {
            assertEqual('kixx_admin_session', name);
            return sessionId;
        },
    };
}


describe('authenticateAdminUser middleware', ({ it }) => {
    it('sets the session\'s user on the context, with the grants of their roles', async () => {
        await useAdmin(async (context) => {
            const user = await context.getCollection('AdminUser').createNewAdminUser(context, {
                emailAddress: 'first@example.com',
                passwordHash: 'a-password-hash',
                roles: [ 'editor' ],
            });
            const session = await context.getCollection('UserSession').createForUser(context, user.id, 3600);
            const response = {};

            assertEqual(response, await authenticateAdminUser(context, makeRequest(session.id), response));

            assertEqual(user.id, context.user.id);
            assertEqual('first@example.com', context.user.emailAddress);
            assertEqual(
                JSON.stringify(context.getService('AdminRoles').derivePermissions([ 'editor' ])),
                JSON.stringify(context.user.permissions),
            );
            assert(context.user.permissions.length > 0);
            assertFalsy(JSON.stringify(context.user).includes('a-password-hash'));
        });
    });

    it('refuses a request with no session, and one whose session id is unknown', async () => {
        await useAdmin(async (context) => {
            for (const id of [ undefined, null, '', UNKNOWN_ID ]) {
                const error = await catchRejection(authenticateAdminUser(context, makeRequest(id), {}));

                assertEqual('UnauthenticatedError', error?.name);
                assertEqual(true, error.expected);
                assertFalsy(context.user);
            }
        });
    });

    it('never looks up a malformed session id', async () => {
        await useAdmin(async (context) => {
            breakCollection(context, 'UserSession', 'get');

            for (const id of MALFORMED_IDS) {
                const error = await catchRejection(authenticateAdminUser(context, makeRequest(id), {}));

                assertEqual('UnauthenticatedError', error?.name, JSON.stringify(id));
            }
        });
    });
});
