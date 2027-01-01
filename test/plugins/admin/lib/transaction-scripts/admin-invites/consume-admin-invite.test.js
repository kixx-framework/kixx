import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import { consumeAdminInvite } from '../../../../../../plugins/admin/lib/transaction-scripts/admin-invites/consume-admin-invite.js';
import { ROLE_ROOT_ADMIN } from '../../../../../../plugins/admin/lib/permissions/roles.js';
import { breakCollection, catchRejection, expireInvite, useAdmin } from '../../../helpers/admin-context.js';


const BOOTSTRAP_TOKEN = 'bootstrap-token-value';

// Stands in for a stored invite record: consumeAdminInvite() reads only its
// status and its roles.
function createInviteRecord(roles) {
    return {
        getStatus: () => 'pending',
        get: (name) => (name === 'roles' ? roles : null),
    };
}

function createContext(record) {
    const calls = { markConsumed: 0, bootstrapMarkers: [] };

    const invites = {
        getByTokenHash: () => Promise.resolve(record),
        markConsumed: () => {
            calls.markConsumed += 1;
            return Promise.resolve(record);
        },
        createConsumedBootstrapMarker: (_context, tokenHash) => {
            calls.bootstrapMarkers.push(tokenHash);
            return Promise.resolve({});
        },
    };

    return {
        calls,
        getCollection: () => invites,
        getEnvString: (key) => (key === 'ADMIN_BOOTSTRAP_TOKEN' ? BOOTSTRAP_TOKEN : null),
    };
}

describe('consumeAdminInvite', ({ it }) => {

    it('confers the Root Admin id on the bootstrap path', async () => {
        const context = createContext(null);
        const result = await consumeAdminInvite(context, BOOTSTRAP_TOKEN);

        assertEqual(JSON.stringify([ ROLE_ROOT_ADMIN ]), JSON.stringify(result.roles));
        assertEqual(1, context.calls.bootstrapMarkers.length);
        assertEqual(0, context.calls.markConsumed);
    });

    // The ids come back verbatim so createAdminUserAccount() writes exactly what
    // the invite recorded onto the new admin user.
    it('returns the stored invite role ids verbatim', async () => {
        const context = createContext(createInviteRecord([ 'developer' ]));
        const result = await consumeAdminInvite(context, 'stored-invite-token');

        assertEqual(JSON.stringify([ 'developer' ]), JSON.stringify(result.roles));
        assertEqual(1, context.calls.markConsumed);
        assertEqual(0, context.calls.bootstrapMarkers.length);
    });

    it('refuses a token matching no invite and no bootstrap value', async () => {
        const context = createContext(null);

        try {
            await consumeAdminInvite(context, 'unknown-token');
        } catch (error) {
            assertEqual('InvalidInvite', error.code);
            assertEqual(0, context.calls.bootstrapMarkers.length);
            return;
        }

        assert(false, 'expected an unknown token to be refused');
    });

    it('redeems a stored invite once (ADM-6)', async () => {
        await useAdmin(async (context) => {
            const { token } = await context.getCollection('AdminInvite').createInvite(context, { createdBy: 'user-id', roles: [ 'editor' ] });

            assertEqual('editor', (await consumeAdminInvite(context, token)).roles.join());
            assertEqual('InvalidInvite', (await catchRejection(consumeAdminInvite(context, token)))?.code);
        });
    });

    it('lets one of two simultaneous redemptions through', async () => {
        for (const options of [ undefined, { env: { ADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN } } ]) {
            await useAdmin(async (context) => {
                const token = options
                    ? BOOTSTRAP_TOKEN
                    : (await context.getCollection('AdminInvite').createInvite(context, { createdBy: 'user-id' })).token;

                const results = await Promise.allSettled([
                    consumeAdminInvite(context, token),
                    consumeAdminInvite(context, token),
                ]);
                const refused = results.filter(({ status }) => status === 'rejected');

                assertEqual(1, refused.length);
                assertEqual('InvalidInvite', refused[0].reason.code);
            }, options);
        }
    });

    it('refuses an expired invite and a revoked one (ADM-6)', async () => {
        await useAdmin(async (context) => {
            const invites = context.getCollection('AdminInvite');
            const expired = await invites.createInvite(context, { createdBy: 'user-id' });
            const revoked = await invites.createInvite(context, { createdBy: 'user-id' });

            await expireInvite(context, expired.record.id);
            await invites.revoke(context, revoked.record);

            for (const { token } of [ expired, revoked ]) {
                const error = await catchRejection(consumeAdminInvite(context, token));

                assertEqual('ForbiddenError', error?.name);
                assertEqual('InvalidInvite', error.code);
                assertEqual(false, error.message.includes(token));
            }
        });
    });

    it('redeems the bootstrap token once', async () => {
        await useAdmin(async (context) => {
            assertEqual(ROLE_ROOT_ADMIN, (await consumeAdminInvite(context, BOOTSTRAP_TOKEN)).roles.join());
            assertEqual('InvalidInvite', (await catchRejection(consumeAdminInvite(context, BOOTSTRAP_TOKEN)))?.code);
        }, { env: { ADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN } });
    });

    it('reports a storage failure as unexpected, on either path', async () => {
        await useAdmin(async (context) => {
            const { token } = await context.getCollection('AdminInvite').createInvite(context, { createdBy: 'user-id' });

            for (const [ method, presented ] of [ [ 'markConsumed', token ], [ 'createConsumedBootstrapMarker', BOOTSTRAP_TOKEN ] ]) {
                const cause = breakCollection(context, 'AdminInvite', method);
                const error = await catchRejection(consumeAdminInvite(context, presented));

                assertEqual('AssertionError', error?.name);
                assertEqual(cause, error.cause);
            }
        }, { env: { ADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN } });
    });
});
