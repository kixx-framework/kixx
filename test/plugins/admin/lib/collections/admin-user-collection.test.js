import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import AdminUserRecord from '../../../../../plugins/admin/lib/collections/admin-user-record.js';
import { catchRejection, useAdmin } from '../../helpers/admin-context.js';


const ATTRIBUTES = {
    emailAddress: 'ada@example.com',
    passwordHash: 'a-password-hash',
    roles: [ 'developer' ],
};

function makeRecord(overrides) {
    return AdminUserRecord.forWrite({
        type: 'AdminUser',
        id: 'user-id',
        attributes: { ...ATTRIBUTES, userCreationDate: '2027-01-01T00:00:00.000Z', ...overrides },
    });
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('AdminUser', ({ describe }) => {

    describe('collection', ({ it }) => {
        it('creates a user with a short id and its creation time', async () => {
            await useAdmin(async (context) => {
                const users = context.getCollection('AdminUser');
                const before = Date.now();
                const user = await users.createNewAdminUser(context, ATTRIBUTES);
                const createdAt = new Date(user.get('userCreationDate')).getTime();

                assertEqual(true, /^[0-9A-Za-z]{22}$/.test(user.id));
                assertEqual(user.get('userCreationDate'), user.sortKey);
                assert(createdAt >= before && createdAt <= Date.now());

                const stored = await users.get(context, user.id);

                assertEqual('a-password-hash', stored.get('passwordHash'));
                assertEqual('developer', stored.get('roles').join());
            });
        });

        it('gives a user with no roles an empty list', async () => {
            await useAdmin(async (context) => {
                const { roles: _roles, ...attributes } = ATTRIBUTES;
                const user = await context.getCollection('AdminUser').createNewAdminUser(context, attributes);

                assertEqual('[]', JSON.stringify(user.get('roles')));
            });
        });

        it('finds a user by exact email address', async () => {
            await useAdmin(async (context) => {
                const users = context.getCollection('AdminUser');
                const { id } = await users.createNewAdminUser(context, ATTRIBUTES);

                assertEqual(id, (await users.getByEmailAddress(context, 'ada@example.com')).id);
                assertEqual(null, await users.getByEmailAddress(context, 'ADA@example.com'));
                assertEqual(null, await users.getByEmailAddress(context, 'grace@example.com'));
            });
        });

        it('refuses a second user with the same email address', async () => {
            await useAdmin(async (context) => {
                const users = context.getCollection('AdminUser');

                await users.createNewAdminUser(context, ATTRIBUTES);

                const error = await catchRejection(users.createNewAdminUser(context, ATTRIBUTES));

                assertEqual('DocumentUniqueIndexViolationError', error?.name);
                assertEqual(1, (await users.scan(context)).items.length);
            });
        });
    });

    describe('record', ({ it }) => {
        it('accepts a complete user, and one whose role is unknown or missing', () => {
            makeRecord().validate();
            makeRecord({ roles: [] }).validate();
            makeRecord({ roles: [ 'a-retired-role' ] }).validate();
        });

        it('names every invalid attribute', () => {
            const error = catchError(() => makeRecord({
                emailAddress: '',
                passwordHash: null,
                userCreationDate: undefined,
                roles: [ '' ],
            }).validate());

            assertEqual('ValidationError', error?.name);
            assertEqual(
                'emailAddress,passwordHash,userCreationDate,roles',
                error.errors.map(({ source }) => source).join(),
            );
            assertEqual('roles', catchError(() => makeRecord({ roles: 'admin' }).validate()).errors[0].source);
        });

        it('never projects the password hash', () => {
            const record = makeRecord();
            const object = record.toObject();

            assertEqual('ada@example.com', object.emailAddress);
            assertEqual(false, Object.hasOwn(object, 'passwordHash'));
            assertEqual(false, JSON.stringify(object).includes('a-password-hash'));
            assertEqual('a-password-hash', record.get('passwordHash'), 'the record itself keeps it');
        });

        it('projects the authenticated user with its five fields', () => {
            assertEqual(JSON.stringify({
                id: 'user-id',
                type: 'AdminUser',
                emailAddress: 'ada@example.com',
                userCreationDate: '2027-01-01T00:00:00.000Z',
                roles: [ 'developer' ],
            }), JSON.stringify(makeRecord().toAuthenticatedUser()));
        });
    });
});
