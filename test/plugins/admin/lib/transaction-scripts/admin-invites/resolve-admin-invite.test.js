import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { resolveAdminInvite } from '../../../../../../plugins/admin/lib/transaction-scripts/admin-invites/resolve-admin-invite.js';
import {
    breakCollection,
    catchRejection,
    createUntouchableContext,
    expireInvite,
    useAdmin,
} from '../../../helpers/admin-context.js';


const BOOTSTRAP_TOKEN = 'bootstrap-token-value';


describe('resolveAdminInvite', ({ it }) => {

    it('resolves a pending invite to its record, and changes nothing', async () => {
        await useAdmin(async (context) => {
            const { token, record } = await context.getCollection('AdminInvite').createInvite(context, { createdBy: 'user-id' });

            for (let i = 0; i < 2; i += 1) {
                const resolution = await resolveAdminInvite(context, token);

                assertEqual(true, resolution.redeemable);
                assertEqual(false, resolution.isBootstrap);
                assertEqual('pending', resolution.status);
                assertEqual(record.id, resolution.record.id);
                assertEqual(record.version, resolution.record.version);
            }
        });
    });

    it('reports why a stored invite is not redeemable (ADM-6)', async () => {
        await useAdmin(async (context) => {
            const invites = context.getCollection('AdminInvite');
            const changes = {
                consumed: (record) => invites.markConsumed(context, record),
                revoked: (record) => invites.revoke(context, record),
                expired: (record) => expireInvite(context, record.id),
            };

            for (const [ status, change ] of Object.entries(changes)) {
                const { token, record } = await invites.createInvite(context, { createdBy: 'user-id' });
                await change(record);

                const resolution = await resolveAdminInvite(context, token);

                assertEqual(status, resolution.status);
                assertEqual(false, resolution.redeemable);
            }
        });
    });

    it('resolves the bootstrap token until it is spent', async () => {
        await useAdmin(async (context) => {
            const unused = await resolveAdminInvite(context, BOOTSTRAP_TOKEN);

            assertEqual(true, unused.redeemable);
            assertEqual(true, unused.isBootstrap);
            assertEqual(null, unused.record);

            const other = await resolveAdminInvite(context, `${ BOOTSTRAP_TOKEN }x`);

            assertEqual(false, other.redeemable);
        }, { env: { ADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN } });
    });

    it('has no bootstrap path while the secret is not set', async () => {
        for (const env of [ {}, { ADMIN_BOOTSTRAP_TOKEN: '' } ]) {
            await useAdmin(async (context) => {
                const resolution = await resolveAdminInvite(context, BOOTSTRAP_TOKEN);

                assertEqual(false, resolution.redeemable);
                assertEqual(false, resolution.isBootstrap);
            }, { env });
        }
    });

    it('refuses an empty or missing token without reading the store', async () => {
        for (const token of [ '', null, undefined ]) {
            assertEqual(false, (await resolveAdminInvite(createUntouchableContext(), token)).redeemable);
        }
    });

    it('reports a storage failure as unexpected', async () => {
        await useAdmin(async (context) => {
            const cause = breakCollection(context, 'AdminInvite', 'getByTokenHash');
            const error = await catchRejection(resolveAdminInvite(context, 'token'));

            assertEqual('AssertionError', error?.name);
            assertEqual(cause, error.cause);
        });
    });
});
