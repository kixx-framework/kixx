import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { createAdminUser } from '../../../../../../plugins/admin/lib/transaction-scripts/admin-users/create-admin-user.js';
import { breakCollection, catchRejection, useAdmin } from '../../../helpers/admin-context.js';


async function makeForm(context) {
    const { token } = await context.getCollection('AdminInvite').createInvite(context, {
        createdBy: 'user-id',
        roles: [ 'editor' ],
    });

    return { email_address: 'ada@example.com', password: 'correct horse battery staple', invite_token: token };
}


describe('createAdminUser', ({ it }) => {

    it('creates the account and a session for it', async () => {
        await useAdmin(async (context) => {
            const { user, sessionId } = await createAdminUser(context, await makeForm(context));
            const session = await context.getCollection('UserSession').get(context, sessionId);

            assertEqual('ada@example.com', user.emailAddress);
            assertEqual(user.id, session.get('userId'));
        });
    });

    it('makes no session when the account is refused', async () => {
        await useAdmin(async (context) => {
            breakCollection(context, 'UserSession', 'createForUser');

            const form = { ...await makeForm(context), invite_token: 'unknown-token' };

            assertEqual('InvalidInvite', (await catchRejection(createAdminUser(context, form)))?.code);
        });
    });

    it('keeps the account when its session can\'t be stored, and says so', async () => {
        await useAdmin(async (context) => {
            const cause = breakCollection(context, 'UserSession', 'createForUser');
            const error = await catchRejection(createAdminUser(context, await makeForm(context)));

            assertEqual('OperationalError', error?.name);
            assertEqual('SignupSessionFailed', error.code);
            assertEqual(cause, error.cause);

            const user = await context.getCollection('AdminUser').getByEmailAddress(context, 'ada@example.com');

            assertEqual('editor', user.get('roles').join());
        });
    });
});
