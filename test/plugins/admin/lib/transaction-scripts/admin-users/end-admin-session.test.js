import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { endAdminSession } from '../../../../../../plugins/admin/lib/transaction-scripts/admin-users/end-admin-session.js';
import {
    MALFORMED_IDS,
    UNKNOWN_ID,
    breakCollection,
    catchRejection,
    createUntouchableContext,
    useAdmin,
} from '../../../helpers/admin-context.js';


describe('endAdminSession', ({ it }) => {

    it('deletes the session, and only that one', async () => {
        await useAdmin(async (context) => {
            const sessions = context.getCollection('UserSession');
            const ended = await sessions.createForUser(context, 'user-id', 3600);
            const other = await sessions.createForUser(context, 'user-id', 3600);

            await endAdminSession(context, ended.id);

            assertEqual(null, await sessions.get(context, ended.id));
            assertEqual(other.id, (await sessions.get(context, other.id)).id);
        });
    });

    it('does nothing for a session that is already gone', async () => {
        await useAdmin(async (context) => {
            assertEqual(null, await catchRejection(endAdminSession(context, UNKNOWN_ID)));
        });
    });

    it('does nothing for a malformed id, and never uses the store', async () => {
        for (const id of MALFORMED_IDS) {
            assertEqual(null, await catchRejection(endAdminSession(createUntouchableContext(), id)), JSON.stringify(id));
        }
    });

    it('reports a storage failure as unexpected', async () => {
        await useAdmin(async (context) => {
            const cause = breakCollection(context, 'UserSession', 'delete');
            const error = await catchRejection(endAdminSession(context, UNKNOWN_ID));

            assertEqual('AssertionError', error?.name);
            assertEqual(cause, error.cause);
        });
    });
});
