import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { authenticateAdminCredentials } from '../../../../../../plugins/admin/lib/transaction-scripts/admin-users/authenticate-admin-credentials.js';
import { pbkdf2HashPassword } from '../../../../../../plugins/admin/lib/password-hashing.js';
import { TEST_ITERATIONS, breakCollection, catchRejection, useAdmin } from '../../../helpers/admin-context.js';


const FORM = { email_address: 'ada@example.com', password: 'correct horse battery staple' };

async function createUser(context) {
    return context.getCollection('AdminUser').createNewAdminUser(context, {
        emailAddress: FORM.email_address,
        passwordHash: await pbkdf2HashPassword(FORM.password, TEST_ITERATIONS),
    });
}


describe('authenticateAdminCredentials', ({ it }) => {

    it('returns the user and a stored session of three days', async () => {
        await useAdmin(async (context) => {
            const { id } = await createUser(context);
            const { user, sessionId } = await authenticateAdminCredentials(context, FORM);
            const session = await context.getCollection('UserSession').get(context, sessionId);
            const secondsLeft = (new Date(session.get('sessionExpirationDate')) - Date.now()) / 1000;

            assertEqual(id, user.id);
            assertEqual(id, session.get('userId'));
            assertEqual(true, secondsLeft > 259190 && secondsLeft <= 259200);
        });
    });

    it('makes no session for bad credentials', async () => {
        await useAdmin(async (context) => {
            await createUser(context);
            breakCollection(context, 'UserSession', 'createForUser');

            const error = await catchRejection(authenticateAdminCredentials(context, { ...FORM, password: 'wrong' }));

            assertEqual('InvalidCredentials', error?.code);
        });
    });

    it('reports a failure to store the session as unexpected', async () => {
        await useAdmin(async (context) => {
            await createUser(context);

            const cause = breakCollection(context, 'UserSession', 'createForUser');
            const error = await catchRejection(authenticateAdminCredentials(context, FORM));

            assertEqual('AssertionError', error?.name);
            assertEqual(cause, error.cause);
        });
    });
});
