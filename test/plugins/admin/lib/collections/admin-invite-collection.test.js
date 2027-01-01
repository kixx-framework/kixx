import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import AdminInviteRecord from '../../../../../plugins/admin/lib/collections/admin-invite-record.js';
import { ADMIN_INVITE_TTL_SECONDS } from '../../../../../plugins/admin/lib/collections/admin-invite-collection.js';
import { sha256Hex } from '../../../../../kixx/utils/crypto.js';
import { catchRejection, useAdmin } from '../../helpers/admin-context.js';


const CREATED = '2027-01-01T00:00:00.000Z';
const EXPIRES = '2027-01-04T00:00:00.000Z';
const LATER = '2027-01-02T00:00:00.000Z';

const BEFORE_EXPIRY = new Date('2027-01-03T23:59:59.999Z');
const AT_EXPIRY = new Date(EXPIRES);

function makeRecord(overrides) {
    return AdminInviteRecord.forWrite({
        type: 'AdminInvite',
        id: 'a'.repeat(64),
        attributes: {
            kind: 'invite',
            createdBy: 'user-id',
            inviteCreationDate: CREATED,
            inviteExpirationDate: EXPIRES,
            consumedAt: null,
            revokedAt: null,
            roles: [ 'admin' ],
            ...overrides,
        },
    });
}

function findProblems(overrides) {
    try {
        makeRecord(overrides).validate();
    } catch (error) {
        return error.errors.map(({ source }) => source).join();
    }
    return '';
}


describe('AdminInvite', ({ describe }) => {

    describe('collection', ({ it }) => {
        it('stores an invite under its token\'s hash, for 72 hours, and never the token (ADM-6)', async () => {
            await useAdmin(async (context) => {
                const invites = context.getCollection('AdminInvite');
                const { token, record } = await invites.createInvite(context, { createdBy: 'user-id', roles: [ 'editor' ] });

                assertMatches(/^[0-9a-f]{64}$/, token);
                assertEqual(await sha256Hex(token), record.id);

                const stored = await invites.getByTokenHash(context, record.id);
                const lifetime = new Date(stored.get('inviteExpirationDate')) - new Date(stored.get('inviteCreationDate'));

                assertEqual(72 * 60 * 60, ADMIN_INVITE_TTL_SECONDS);
                assertEqual(72 * 60 * 60 * 1000, lifetime);
                assertEqual('pending', stored.getStatus());
                assertEqual('editor', stored.get('roles').join());
                assertEqual(false, JSON.stringify(stored.toObject()).includes(token));
            });
        });

        it('requires an author, and a hash to look up', async () => {
            await useAdmin(async (context) => {
                const invites = context.getCollection('AdminInvite');

                assertEqual('AssertionError', (await catchRejection(invites.createInvite(context, {})))?.name);
                assertEqual('AssertionError', (await catchRejection(invites.getByTokenHash(context, '')))?.name);
            });
        });

        it('consumes and revokes under optimistic concurrency', async () => {
            await useAdmin(async (context) => {
                const invites = context.getCollection('AdminInvite');

                for (const [ method, status ] of [ [ 'markConsumed', 'consumed' ], [ 'revoke', 'revoked' ] ]) {
                    const { record } = await invites.createInvite(context, { createdBy: 'user-id' });
                    const stale = await invites.get(context, record.id);

                    await invites[method](context, await invites.get(context, record.id));

                    assertEqual(status, (await invites.get(context, record.id)).getStatus());
                    assertEqual('VersionConflictError', (await catchRejection(invites[method](context, stale)))?.name);
                }
            });
        });

        it('writes the bootstrap marker once, already consumed', async () => {
            await useAdmin(async (context) => {
                const invites = context.getCollection('AdminInvite');
                const hash = await sha256Hex('bootstrap');
                const marker = await invites.createConsumedBootstrapMarker(context, hash);

                assertEqual('bootstrap', marker.get('kind'));
                assertEqual('bootstrap', marker.get('createdBy'));
                assertEqual('consumed', marker.getStatus());
                assertEqual(0, marker.get('roles').length);

                const error = await catchRejection(invites.createConsumedBootstrapMarker(context, hash));

                assertEqual('DocumentAlreadyExistsError', error?.name);
            });
        });

        it('pages newest first', async () => {
            await useAdmin(async (context) => {
                const invites = context.getCollection('AdminInvite');
                const ids = [];

                for (let day = 1; day <= 3; day += 1) {
                    const id = String(day).repeat(64);

                    ids.unshift(id);
                    await invites.create(context, {
                        id,
                        kind: 'invite',
                        createdBy: 'user-id',
                        inviteCreationDate: `2027-01-0${ day }T00:00:00.000Z`,
                        inviteExpirationDate: `2027-01-0${ day + 3 }T00:00:00.000Z`,
                        consumedAt: null,
                        revokedAt: null,
                        roles: [],
                    });
                }

                const first = await invites.listPage(context, { limit: 2 });
                const second = await invites.listPage(context, { limit: 2, cursor: first.cursor });

                assertEqual(ids.join(), [ ...first.items, ...second.items ].map(({ id }) => id).join());
                assertEqual(2, first.items.length);
                assertEqual(null, second.cursor);
                assertEqual('InvalidCursorError', (await catchRejection(invites.listPage(context, { cursor: 'nope' })))?.name);
            });
        });
    });

    describe('record', ({ it }) => {
        it('derives its status: revoked, then consumed, then expired, then pending', () => {
            assertEqual('pending', makeRecord().getStatus(BEFORE_EXPIRY));
            assertEqual('expired', makeRecord().getStatus(AT_EXPIRY));
            assertEqual('expired', makeRecord({ inviteExpirationDate: 'not-a-date' }).getStatus(BEFORE_EXPIRY));
            assertEqual('consumed', makeRecord({ consumedAt: LATER }).getStatus(AT_EXPIRY));
            assertEqual('revoked', makeRecord({ consumedAt: LATER, revokedAt: LATER }).getStatus(AT_EXPIRY));
        });

        it('is redeemable only while it is pending (ADM-6)', () => {
            assertEqual(true, makeRecord().isRedeemable(BEFORE_EXPIRY));
            assertEqual(false, makeRecord().isRedeemable(AT_EXPIRY));
            assertEqual(false, makeRecord({ consumedAt: LATER }).isRedeemable(BEFORE_EXPIRY));
            assertEqual(false, makeRecord({ revokedAt: LATER }).isRedeemable(BEFORE_EXPIRY));
        });

        it('is revocable while it is pending or expired, and never as a bootstrap marker (ADM-6)', () => {
            assertEqual(true, makeRecord().isRevocable(BEFORE_EXPIRY));
            assertEqual(true, makeRecord().isRevocable(AT_EXPIRY));
            assertEqual(false, makeRecord({ consumedAt: LATER }).isRevocable(BEFORE_EXPIRY));
            assertEqual(false, makeRecord({ revokedAt: LATER }).isRevocable(BEFORE_EXPIRY));
            assertEqual(false, makeRecord({ kind: 'bootstrap' }).isRevocable(BEFORE_EXPIRY));
        });

        it('names every invalid attribute', () => {
            assertEqual('', findProblems());
            assertEqual('kind', findProblems({ kind: 'other' }));
            assertEqual('roles', findProblems({ roles: [ null ] }));
            assertEqual('createdBy', findProblems({ createdBy: '' }));
            assertEqual('inviteCreationDate', findProblems({ inviteCreationDate: 'yesterday' }));
            assertEqual('inviteExpirationDate', findProblems({ inviteExpirationDate: null }));
            assertEqual('consumedAt,revokedAt', findProblems({ consumedAt: 'x', revokedAt: 'y' }));
        });

        it('must expire after it is created, unless it is a bootstrap marker', () => {
            assertEqual('inviteExpirationDate', findProblems({ inviteExpirationDate: CREATED }));
            assertEqual('', findProblems({ kind: 'bootstrap', inviteExpirationDate: CREATED }));
        });
    });
});
