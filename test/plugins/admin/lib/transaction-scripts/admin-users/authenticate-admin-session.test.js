import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { authenticateAdminSession } from '../../../../../../plugins/admin/lib/transaction-scripts/admin-users/authenticate-admin-session.js';
import {
    MALFORMED_IDS,
    UNKNOWN_ID,
    breakCollection,
    catchRejection,
    createUntouchableContext,
    useAdmin,
} from '../../../helpers/admin-context.js';


async function signIn(context) {
    const user = await context.getCollection('AdminUser').createNewAdminUser(context, {
        emailAddress: 'ada@example.com',
        passwordHash: 'a-password-hash',
        roles: [ 'developer' ],
    });
    const session = await context.getCollection('UserSession').createForUser(context, user.id, 3600);

    return { user, session };
}


describe('authenticateAdminSession', ({ it }) => {

    it('returns the session\'s user, without the password hash', async () => {
        await useAdmin(async (context) => {
            const { user, session } = await signIn(context);
            const authenticated = await authenticateAdminSession(context, session.id);

            assertEqual(JSON.stringify(user.toAuthenticatedUser()), JSON.stringify(authenticated));
            assertEqual(false, JSON.stringify(authenticated).includes('a-password-hash'));
        });
    });

    it('refuses an unknown, expired, or orphaned session with one answer', async () => {
        await useAdmin(async (context) => {
            const sessions = context.getCollection('UserSession');
            const { user } = await signIn(context);

            const expired = await sessions.put(context, {
                userId: user.id,
                sessionCreationDate: '2026-01-01T00:00:00.000Z',
                sessionExpirationDate: '2026-01-04T00:00:00.000Z',
            });
            const orphaned = await sessions.createForUser(context, 'a-deleted-user', 3600);

            const messages = new Set();

            for (const id of [ UNKNOWN_ID, expired.id, orphaned.id ]) {
                const error = await catchRejection(authenticateAdminSession(context, id));

                assertEqual('UnauthenticatedError', error?.name);
                assertEqual(401, error.httpStatusCode);
                messages.add(error.message);
            }

            assertEqual(1, messages.size);
        });
    });

    it('refuses a malformed id with the same answer, and never uses a store', async () => {
        for (const id of MALFORMED_IDS) {
            const error = await catchRejection(authenticateAdminSession(createUntouchableContext(), id));

            assertEqual('UnauthenticatedError', error?.name, JSON.stringify(id));
            assertEqual('Admin authentication is required.', error.message);
        }
    });

    it('reports a storage failure as unexpected', async () => {
        for (const collection of [ 'UserSession', 'AdminUser' ]) {
            await useAdmin(async (context) => {
                const { session } = await signIn(context);
                const cause = breakCollection(context, collection, 'get');
                const error = await catchRejection(authenticateAdminSession(context, session.id));

                assertEqual('AssertionError', error?.name);
                assertEqual(cause, error.cause);
            });
        }
    });
});
