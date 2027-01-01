import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { listAdminInvites } from '../../../../../../plugins/admin/lib/transaction-scripts/admin-invites/list-admin-invites.js';
import { breakCollection, catchRejection, useAdmin } from '../../../helpers/admin-context.js';


function createUser(context) {
    return context.getCollection('AdminUser').createNewAdminUser(context, {
        emailAddress: 'ada@example.com',
        passwordHash: 'a-password-hash',
    });
}


describe('listAdminInvites', ({ it }) => {

    it('describes an invite for display, with no token (ADM-6)', async () => {
        await useAdmin(async (context) => {
            const user = await createUser(context);
            const { token, record } = await context.getCollection('AdminInvite').createInvite(context, {
                createdBy: user.id,
                roles: [ 'developer', 'a-retired-role' ],
            });

            const { items, cursor } = await listAdminInvites(context);

            assertEqual(null, cursor);
            assertEqual(JSON.stringify([ {
                id: record.id,
                kind: 'invite',
                status: 'pending',
                createdBy: 'ada@example.com',
                roles: 'Developer, a-retired-role',
                createdAt: record.get('inviteCreationDate'),
                expiresAt: record.get('inviteExpirationDate'),
                consumedAt: null,
                revokedAt: null,
            } ]), JSON.stringify(items));
            assertEqual(false, JSON.stringify(items).includes(token));
        });
    });

    it('shows the author\'s id when the user is gone, and no roles when there are none', async () => {
        await useAdmin(async (context) => {
            await context.getCollection('AdminInvite').createInvite(context, { createdBy: 'a-deleted-user' });

            const { items } = await listAdminInvites(context);

            assertEqual('a-deleted-user', items[0].createdBy);
            assertEqual(null, items[0].roles);
        });
    });

    it('pages ten at a time', async () => {
        await useAdmin(async (context) => {
            const invites = context.getCollection('AdminInvite');
            const ids = new Set();

            for (let i = 0; i < 11; i += 1) {
                await invites.createInvite(context, { createdBy: 'user-id' });
            }

            const first = await listAdminInvites(context);
            const second = await listAdminInvites(context, { cursor: first.cursor });

            assertEqual(10, first.items.length);
            assertEqual(1, second.items.length);
            assertEqual(null, second.cursor);

            for (const { id } of [ ...first.items, ...second.items ]) {
                ids.add(id);
            }
            assertEqual(11, ids.size);
        });
    });

    it('passes a bad cursor on as the 400 it is, and reports any other failure as unexpected', async () => {
        await useAdmin(async (context) => {
            const badCursor = await catchRejection(listAdminInvites(context, { cursor: 'nope' }));

            assertEqual('InvalidCursorError', badCursor?.name);
            assertEqual(400, badCursor.httpStatusCode);

            const cause = breakCollection(context, 'AdminInvite', 'listPage');
            const error = await catchRejection(listAdminInvites(context));

            assertEqual('AssertionError', error?.name);
            assertEqual(cause, error.cause);
        });
    });
});
