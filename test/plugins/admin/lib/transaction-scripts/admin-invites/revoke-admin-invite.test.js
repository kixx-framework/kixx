import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import { revokeAdminInvite } from '../../../../../../plugins/admin/lib/transaction-scripts/admin-invites/revoke-admin-invite.js';
import { resolveAdminInvite } from '../../../../../../plugins/admin/lib/transaction-scripts/admin-invites/resolve-admin-invite.js';
import {
    MALFORMED_IDS,
    UNKNOWN_ID,
    breakCollection,
    catchRejection,
    createUntouchableContext,
    expireInvite,
    useAdmin,
} from '../../../helpers/admin-context.js';


describe('revokeAdminInvite', ({ it }) => {

    it('revokes a pending invite, which then can\'t be redeemed (ADM-6)', async () => {
        await useAdmin(async (context) => {
            const { token, record } = await context.getCollection('AdminInvite').createInvite(context, { createdBy: 'user-id' });

            await revokeAdminInvite(context, record.id);

            const resolution = await resolveAdminInvite(context, token);

            assertEqual('revoked', resolution.status);
            assertEqual(false, resolution.redeemable);
        });
    });

    it('revokes an expired invite', async () => {
        await useAdmin(async (context) => {
            const invites = context.getCollection('AdminInvite');
            const { record } = await invites.createInvite(context, { createdBy: 'user-id' });

            await expireInvite(context, record.id);
            await revokeAdminInvite(context, record.id);

            assertEqual('revoked', (await invites.get(context, record.id)).getStatus());
        });
    });

    it('refuses an invite that is consumed, already revoked, or a bootstrap marker', async () => {
        await useAdmin(async (context) => {
            const invites = context.getCollection('AdminInvite');
            const consumed = await invites.createInvite(context, { createdBy: 'user-id' });
            const revoked = await invites.createInvite(context, { createdBy: 'user-id' });
            const marker = await invites.createConsumedBootstrapMarker(context, 'b'.repeat(64));

            await invites.markConsumed(context, consumed.record);
            await invites.revoke(context, revoked.record);

            for (const id of [ consumed.record.id, revoked.record.id, marker.id ]) {
                const before = (await invites.get(context, id)).version;
                const error = await catchRejection(revokeAdminInvite(context, id));

                assertEqual('ConflictError', error?.name);
                assertEqual('AdminInviteNotRevocable', error.code);
                assertEqual(before, (await invites.get(context, id)).version, 'the invite is unchanged');
            }
        });
    });

    it('answers a malformed id as it does an unknown one, without reading the store', async () => {
        await useAdmin(async (context) => {
            const unknown = await catchRejection(revokeAdminInvite(context, UNKNOWN_ID));

            assertEqual('NotFoundError', unknown?.name);
            assertEqual('AdminInviteNotFound', unknown.code);

            for (const id of MALFORMED_IDS) {
                const error = await catchRejection(revokeAdminInvite(createUntouchableContext(), id));

                assertEqual(unknown.name, error?.name, JSON.stringify(id));
                assertEqual(unknown.code, error.code);
                assertEqual(unknown.message, error.message);
            }
        });
    });

    it('translates a concurrent change, and reports any other failure as unexpected', async () => {
        await useAdmin(async (context) => {
            const invites = context.getCollection('AdminInvite');
            const { record } = await invites.createInvite(context, { createdBy: 'user-id' });

            for (const [ name, code ] of [
                [ 'VersionConflictError', 'AdminInviteConflict' ],
                [ 'DocumentNotFoundError', 'AdminInviteNotFound' ],
            ]) {
                breakCollection(context, 'AdminInvite', 'revoke').name = name;
                assertEqual(code, (await catchRejection(revokeAdminInvite(context, record.id)))?.code);
            }

            for (const [ method, message ] of [ [ 'revoke', /revoking/ ], [ 'getByTokenHash', /loading/ ] ]) {
                const cause = breakCollection(context, 'AdminInvite', method);
                const error = await catchRejection(revokeAdminInvite(context, record.id));

                assertEqual('AssertionError', error?.name);
                assertMatches(message, error.message);
                assertEqual(cause, error.cause);
            }
        });
    });
});
