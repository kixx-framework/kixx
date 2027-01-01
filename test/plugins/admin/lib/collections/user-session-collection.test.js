import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import UserSessionRecord from '../../../../../plugins/admin/lib/collections/user-session-record.js';
import { ADMIN_SESSION_TTL_SECONDS, isAdminSessionId } from '../../../../../plugins/admin/lib/admin-session.js';
import { catchRejection, useAdmin } from '../../helpers/admin-context.js';


const EXPIRES = '2027-01-04T00:00:00.000Z';

function makeRecord(overrides) {
    return UserSessionRecord.forWrite({
        type: 'UserSession',
        id: 'a'.repeat(64),
        attributes: {
            userId: 'user-id',
            sessionCreationDate: '2027-01-01T00:00:00.000Z',
            sessionExpirationDate: EXPIRES,
            ...overrides,
        },
    });
}


describe('UserSession', ({ describe }) => {

    describe('collection', ({ it }) => {
        it('stores a session under an id of the form the plugin checks for', async () => {
            await useAdmin(async (context) => {
                const sessions = context.getCollection('UserSession');
                const { id } = await sessions.createForUser(context, 'user-id', ADMIN_SESSION_TTL_SECONDS);
                const stored = await sessions.get(context, id);

                assertEqual(true, isAdminSessionId(id));
                assertEqual('user-id', stored.get('userId'));
                assertEqual(false, stored.isExpired());
            });
        });

        it('is gone from the store when its lifetime is over', async () => {
            await useAdmin(async (context, clock) => {
                const sessions = context.getCollection('UserSession');
                const { id } = await sessions.createForUser(context, 'user-id', ADMIN_SESSION_TTL_SECONDS);

                clock.advance(ADMIN_SESSION_TTL_SECONDS - 60);
                assertEqual(id, (await sessions.get(context, id)).id);

                clock.advance(60);
                assertEqual(null, await sessions.get(context, id));
            });
        });

        it('requires a user, and a lifetime the store can keep', async () => {
            await useAdmin(async (context) => {
                const sessions = context.getCollection('UserSession');

                assertEqual('AssertionError', (await catchRejection(sessions.createForUser(context, '', 60)))?.name);
                assertEqual('AssertionError', (await catchRejection(sessions.createForUser(context, 'user-id', 59)))?.name);
                assertEqual('AssertionError', (await catchRejection(sessions.createForUser(context, 'user-id', 60.5)))?.name);
            });
        });
    });

    describe('record', ({ it }) => {
        it('is expired at its expiration date, and when it has no valid one', () => {
            assertEqual(false, makeRecord().isExpired(new Date('2027-01-03T23:59:59.999Z')));
            assertEqual(true, makeRecord().isExpired(new Date(EXPIRES)));
            assertEqual(true, makeRecord({ sessionExpirationDate: null }).isExpired(new Date(0)));
        });

        it('names every invalid attribute', () => {
            let error = null;

            makeRecord().validate();

            try {
                makeRecord({ userId: '', sessionCreationDate: 'x', sessionExpirationDate: null }).validate();
            } catch (caught) {
                error = caught;
            }

            assertEqual(
                'userId,sessionCreationDate,sessionExpirationDate',
                error?.errors.map(({ source }) => source).join(),
            );
        });
    });
});
