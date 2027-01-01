import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { verifyAdminCredentials } from '../../../../../../plugins/admin/lib/transaction-scripts/admin-users/verify-admin-credentials.js';
import { pbkdf2HashPassword } from '../../../../../../plugins/admin/lib/password-hashing.js';
import { TEST_ITERATIONS, breakCollection, catchRejection, useAdmin } from '../../../helpers/admin-context.js';


const PASSWORD = 'correct horse battery staple';

async function createUser(context, iterations) {
    return context.getCollection('AdminUser').createNewAdminUser(context, {
        emailAddress: 'ada@example.com',
        passwordHash: await pbkdf2HashPassword(PASSWORD, iterations),
        roles: [ 'admin' ],
    });
}


describe('verifyAdminCredentials', ({ it }) => {

    it('returns the user for the right password', async () => {
        await useAdmin(async (context) => {
            const user = await createUser(context, TEST_ITERATIONS);
            const verified = await verifyAdminCredentials(context, { emailAddress: 'ada@example.com', password: PASSWORD });

            assertEqual(JSON.stringify(user.toAuthenticatedUser()), JSON.stringify(verified));
        });
    });

    it('trims and lowercases the email address', async () => {
        await useAdmin(async (context) => {
            const { id } = await createUser(context, TEST_ITERATIONS);

            assertEqual(id, (await verifyAdminCredentials(context, { emailAddress: ' Ada@Example.COM ', password: PASSWORD })).id);
        });
    });

    it('uses the iterations the stored hash was made with, not the configured ones', async () => {
        await useAdmin(async (context) => {
            const { id } = await createUser(context, TEST_ITERATIONS + 3);

            assertEqual(id, (await verifyAdminCredentials(context, { emailAddress: 'ada@example.com', password: PASSWORD })).id);
        });
    });

    it('gives one answer for an unknown address, a wrong password, and a missing value', async () => {
        await useAdmin(async (context) => {
            await createUser(context, TEST_ITERATIONS);

            const attempts = [
                { emailAddress: 'grace@example.com', password: PASSWORD },
                { emailAddress: 'ada@example.com', password: 'wrong' },
                { emailAddress: 'ada@example.com', password: '' },
                { password: PASSWORD },
                undefined,
            ];

            for (const credentials of attempts) {
                const error = await catchRejection(verifyAdminCredentials(context, credentials));

                assertEqual('UnauthorizedError', error?.name);
                assertEqual('InvalidCredentials', error.code);
                assertEqual('Invalid email or password.', error.message);
            }
        });
    });

    it('reports a storage failure as unexpected', async () => {
        await useAdmin(async (context) => {
            const cause = breakCollection(context, 'AdminUser', 'getByEmailAddress');
            const error = await catchRejection(verifyAdminCredentials(context, { emailAddress: 'ada@example.com', password: PASSWORD }));

            assertEqual('AssertionError', error?.name);
            assertEqual(cause, error.cause);
            assertEqual(false, error.message.includes(PASSWORD));
        });
    });
});
