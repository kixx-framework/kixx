import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { createAdminUserAccount } from '../../../../../../plugins/admin/lib/transaction-scripts/admin-users/create-admin-user-account.js';
import { verifyPassword } from '../../../../../../plugins/admin/lib/password-hashing.js';
import { TEST_ITERATIONS, breakCollection, catchRejection, useAdmin } from '../../../helpers/admin-context.js';


const PASSWORD = 'correct horse battery staple';
const BOOTSTRAP_TOKEN = 'bootstrap-token-value';

function makeForm(inviteToken, overrides) {
    return { email_address: 'ada@example.com', password: PASSWORD, invite_token: inviteToken, ...overrides };
}

function createInvite(context, roles = [ 'editor' ]) {
    return context.getCollection('AdminInvite').createInvite(context, { createdBy: 'user-id', roles });
}

async function getInviteStatus(context, { record }) {
    return (await context.getCollection('AdminInvite').get(context, record.id)).getStatus();
}


describe('createAdminUserAccount', ({ it }) => {

    it('creates a user with the invite\'s roles, and spends the invite (ADM-6)', async () => {
        await useAdmin(async (context) => {
            const invite = await createInvite(context);
            const { user } = await createAdminUserAccount(context, makeForm(invite.token));
            const stored = await context.getCollection('AdminUser').get(context, user.id);
            const passwordHash = stored.get('passwordHash');

            assertEqual('ada@example.com', user.emailAddress);
            assertEqual('editor', user.roles.join());
            assertEqual(false, Object.hasOwn(user, 'passwordHash'));
            assertEqual(String(TEST_ITERATIONS), /i=(\d+)/.exec(passwordHash)[1], 'hashed with the configured iterations');
            assertEqual(true, await verifyPassword(PASSWORD, passwordHash));
            assertEqual('consumed', await getInviteStatus(context, invite));

            const error = await catchRejection(createAdminUserAccount(context, makeForm(invite.token, { email_address: 'grace@example.com' })));

            assertEqual('InvalidInvite', error?.code);
            assertEqual(1, (await context.getCollection('AdminUser').scan(context)).items.length);
        });
    });

    it('makes the first administrator from the bootstrap token, once', async () => {
        await useAdmin(async (context) => {
            const { user } = await createAdminUserAccount(context, makeForm(BOOTSTRAP_TOKEN));

            assertEqual('root-admin', user.roles.join());

            const error = await catchRejection(createAdminUserAccount(context, makeForm(BOOTSTRAP_TOKEN, { email_address: 'grace@example.com' })));

            assertEqual('InvalidInvite', error?.code);
        }, { env: { ADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN } });
    });

    it('refuses an address that is taken, and leaves the invite usable', async () => {
        await useAdmin(async (context) => {
            const second = await createInvite(context);

            await createAdminUserAccount(context, makeForm((await createInvite(context)).token));

            const error = await catchRejection(createAdminUserAccount(context, makeForm(second.token)));

            assertEqual('ConflictError', error?.name);
            assertEqual('NewUserConflictError', error.code);
            assertEqual('pending', await getInviteStatus(context, second));
        });
    });

    // Two signups can pass the check for an existing user together. The unique
    // index then refuses the second, whose invite is already spent.
    it('refuses the loser of a race for one address through the unique index', async () => {
        await useAdmin(async (context) => {
            const second = await createInvite(context);

            await createAdminUserAccount(context, makeForm((await createInvite(context)).token));

            context.getCollection('AdminUser').getByEmailAddress = () => Promise.resolve(null);

            const error = await catchRejection(createAdminUserAccount(context, makeForm(second.token)));

            assertEqual('ConflictError', error?.name);
            assertEqual('InviteSpentInEmailRace', error.code);
            assertEqual('DocumentUniqueIndexViolationError', error.cause.name);
            assertEqual('consumed', await getInviteStatus(context, second));
            assertEqual(1, (await context.getCollection('AdminUser').scan(context)).items.length);
        });
    });

    it('creates no user for an invite that isn\'t redeemable', async () => {
        await useAdmin(async (context) => {
            for (const token of [ 'unknown-token', '', undefined ]) {
                assertEqual('InvalidInvite', (await catchRejection(createAdminUserAccount(context, makeForm(token))))?.code);
            }

            assertEqual(0, (await context.getCollection('AdminUser').scan(context)).items.length);
        });
    });

    it('reports a storage failure as unexpected', async () => {
        for (const method of [ 'getByEmailAddress', 'createNewAdminUser' ]) {
            await useAdmin(async (context) => {
                const { token } = await createInvite(context);
                const cause = breakCollection(context, 'AdminUser', method);
                const error = await catchRejection(createAdminUserAccount(context, makeForm(token)));

                assertEqual('AssertionError', error?.name);
                assertEqual(cause, error.cause);
                assertEqual(false, error.message.includes(PASSWORD));
                assertEqual(false, error.message.includes(token));
            });
        }
    });
});
