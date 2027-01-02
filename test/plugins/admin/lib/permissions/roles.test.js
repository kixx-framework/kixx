import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import { buildAdminRoles, ROLE_ROOT_ADMIN, ROLE_EDITOR } from '../../../../../plugins/admin/lib/permissions/roles.js';
import { evaluatePermissions } from '../../../../../plugins/admin/lib/permissions/permission-validation.js';
import { readAdminManifest } from '../../helpers/admin-manifest.js';


const BUILD_RESOURCE = 'urn:kixx:publishing:builds';
const FILE_RESOURCE = 'urn:kixx:publishing:files';

// What v6's deriveRolePermissions() gave for each role, written out here so
// that an edit to the manifest's table can't change what is expected of it.
const V6_PERMISSIONS = {
    'root-admin': [
        { action: '*', resource: '*' },
    ],
    'developer': [
        { action: 'urn:kixx:grant-role', resource: 'urn:kixx:admin:role:*' },
        { action: '*', resource: 'urn:kixx:admin:user-invites' },
        { action: [ 'urn:kixx:get', 'urn:kixx:create' ], resource: 'urn:kixx:publishing:*' },
        { action: [ 'urn:kixx:get', 'urn:kixx:update' ], resource: 'urn:kixx:publishing:builds' },
        {
            action: [ 'urn:kixx:get', 'urn:kixx:list', 'urn:kixx:create', 'urn:kixx:update', 'urn:kixx:delete' ],
            resource: 'urn:kixx:publishing:files',
        },
        { action: '*', resource: 'urn:kixx:admin:api-tokens:*' },
        { action: '*', resource: 'urn:kixx:admin:migrations' },
        { action: '*', resource: 'urn:kixx:admin:jobs' },
    ],
    'admin': [
        { action: 'urn:kixx:grant-role', resource: 'urn:kixx:admin:role:*' },
        { action: '*', resource: 'urn:kixx:admin:user-invites' },
        { action: [ 'urn:kixx:get', 'urn:kixx:create' ], resource: 'urn:kixx:publishing:*' },
        { action: [ 'urn:kixx:get', 'urn:kixx:update' ], resource: 'urn:kixx:publishing:builds' },
        {
            action: [ 'urn:kixx:get', 'urn:kixx:list', 'urn:kixx:create', 'urn:kixx:update', 'urn:kixx:delete' ],
            resource: 'urn:kixx:publishing:files',
        },
    ],
    'editor': [
        { action: [ 'urn:kixx:get', 'urn:kixx:create' ], resource: 'urn:kixx:publishing:*' },
        { action: [ 'urn:kixx:get', 'urn:kixx:update' ], resource: 'urn:kixx:publishing:builds' },
        {
            action: [ 'urn:kixx:get', 'urn:kixx:list', 'urn:kixx:create', 'urn:kixx:update', 'urn:kixx:delete' ],
            resource: 'urn:kixx:publishing:files',
        },
    ],
};

// The grants as context.permissions holds them.
const ADMIN_PERMISSIONS = readAdminManifest().permissions.map((entry) => ({ owner: 'admin', ...entry }));

const roles = buildAdminRoles(ADMIN_PERMISSIONS);

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function isAuthorized(roleId, action, resource) {
    const permissions = roles.derivePermissions([ roleId ]);
    return evaluatePermissions(permissions, { action, resource });
}


describe('admin roles', ({ describe }) => {

    describe('derivePermissions()', ({ it }) => {
        it('gives each role exactly the grants v6 gave it', () => {
            for (const [ roleId, expected ] of Object.entries(V6_PERMISSIONS)) {
                assertEqual(JSON.stringify(expected), JSON.stringify(roles.derivePermissions([ roleId ])), roleId);
            }
        });

        it('joins the grants of several roles, in the order given', () => {
            const expected = [ ...V6_PERMISSIONS.editor, ...V6_PERMISSIONS['root-admin'] ];

            assertEqual(JSON.stringify(expected), JSON.stringify(roles.derivePermissions([ 'editor', 'root-admin' ])));
        });

        it('skips an unknown role id, and answers anything but a list with no grants', () => {
            assertEqual(0, roles.derivePermissions([ 'unknown-role', null ]).length);
            assertEqual(0, roles.derivePermissions('developer').length);
            assertEqual(0, roles.derivePermissions().length);
        });

        it('returns fresh grants a caller can\'t change the registry through', () => {
            const [ grant ] = roles.derivePermissions([ 'editor' ]);

            grant.action.push('urn:kixx:delete');
            grant.resource = '*';

            assertEqual(JSON.stringify(V6_PERMISSIONS.editor), JSON.stringify(roles.derivePermissions([ 'editor' ])));
        });
    });

    describe('role ids and categories', ({ it }) => {
        it('recognizes a role only in a category it carries', () => {
            assertEqual(true, roles.isRoleId('developer', 'admin'));
            assertEqual(true, roles.isRoleId('editor', 'admin'));
            assertEqual(true, roles.isRoleId('editor', 'editor'));
            assertEqual(false, roles.isRoleId('admin', 'editor'));
            assertEqual(false, roles.isRoleId(ROLE_ROOT_ADMIN, 'admin'));
            assertEqual(false, roles.isRoleId('unknown-role', 'admin'));
        });

        it('lists the attachable roles, most capable first, without root-admin', () => {
            const expected = [
                { id: 'developer', name: 'Developer' },
                { id: 'admin', name: 'Admin' },
                { id: 'editor', name: 'Editor' },
            ];

            assertEqual(JSON.stringify(expected), JSON.stringify(roles.listAttachableRoles('admin')));
            assertEqual(JSON.stringify([ expected[2] ]), JSON.stringify(roles.listAttachableRoles('editor')));
        });

        it('requires a category', () => {
            assertEqual('AssertionError', catchError(() => roles.isRoleId('admin'))?.name);
            assertEqual('AssertionError', catchError(() => roles.listAttachableRoles())?.name);
        });
    });

    describe('grants other manifests declare', ({ it }) => {
        it('adds another owner\'s grants to the role, and to no other', () => {
            const merged = buildAdminRoles([
                ...ADMIN_PERMISSIONS,
                { owner: 'visits', role: 'admin', grants: [ { action: 'list', resource: 'urn:visits:counts' } ] },
            ]);

            const request = { action: 'list', resource: 'urn:visits:counts' };

            assertEqual(true, evaluatePermissions(merged.derivePermissions([ 'admin' ]), request));
            assertEqual(false, evaluatePermissions(merged.derivePermissions([ 'developer' ]), request));
            assertEqual(V6_PERMISSIONS.admin.length + 1, merged.derivePermissions([ 'admin' ]).length);
        });

        it('refuses an unknown role, naming the owner and the role', () => {
            const error = catchError(() => buildAdminRoles([
                { owner: 'visits', role: 'visitor', grants: [ { action: '*', resource: 'urn:visits:counts' } ] },
            ]));

            assertEqual('AssertionError', error?.name);
            assertMatches('visits', error.message);
            assertMatches('"visitor"', error.message);
        });

        it('keeps the editor role inside the publishing domain, whoever declares the grant', () => {
            const refused = [
                { action: 'urn:kixx:get', resource: 'urn:kixx:admin:jobs' },
                { action: '*', resource: 'urn:kixx:publishing:*' },
                { action: 'urn:kixx:update', resource: 'urn:kixx:publishing:releases' },
                { action: [ 'urn:kixx:get', 'urn:kixx:delete' ], resource: 'urn:kixx:publishing:builds' },
            ];

            for (const grant of refused) {
                const error = catchError(() => buildAdminRoles([ { owner: 'visits', role: 'editor', grants: [ grant ] } ]));

                assertEqual('AssertionError', error?.name);
                assertMatches('visits', error.message);
                assertMatches('"editor"', error.message);
            }

            const grants = [ { action: 'urn:kixx:get', resource: 'urn:kixx:publishing:releases' } ];

            assert(buildAdminRoles([ { owner: 'visits', role: 'editor', grants } ]));
        });
    });

    describe('Build resource grants', ({ it }) => {
        it('authorizes get and update on the Build resource for publishing-capable roles', () => {
            for (const roleId of [ 'developer', 'admin', ROLE_EDITOR ]) {
                assertEqual(true, isAuthorized(roleId, 'urn:kixx:get', BUILD_RESOURCE), `${ roleId } get`);
                assertEqual(true, isAuthorized(roleId, 'urn:kixx:update', BUILD_RESOURCE), `${ roleId } update`);
            }
        });

        it('authorizes Root Admin through its global wildcard', () => {
            assertEqual(true, isAuthorized(ROLE_ROOT_ADMIN, 'urn:kixx:get', BUILD_RESOURCE));
            assertEqual(true, isAuthorized(ROLE_ROOT_ADMIN, 'urn:kixx:update', BUILD_RESOURCE));
        });

        it('does not authorize an unrelated role or an unknown role id', () => {
            assertEqual(false, isAuthorized('unknown-role', 'urn:kixx:get', BUILD_RESOURCE));
            assertEqual(false, isAuthorized('unknown-role', 'urn:kixx:update', BUILD_RESOURCE));
        });

        it('does not extend the Editor role wildcard grant to update actions on other publishing resources', () => {
            // Editor's `urn:kixx:publishing:*` grant only lists get/create
            // actions; the Build resource's update grant must not broaden it.
            assertEqual(false, isAuthorized(ROLE_EDITOR, 'urn:kixx:update', 'urn:kixx:publishing:releases'));
            assertEqual(false, isAuthorized(ROLE_EDITOR, 'urn:kixx:delete', BUILD_RESOURCE));
        });

        it('still authorizes Editor for get/create on the rest of the publishing domain', () => {
            assertEqual(true, isAuthorized(ROLE_EDITOR, 'urn:kixx:get', 'urn:kixx:publishing:releases'));
            assertEqual(true, isAuthorized(ROLE_EDITOR, 'urn:kixx:create', 'urn:kixx:publishing:objects'));
        });
    });

    describe('File resource grants', ({ it }) => {
        it('authorizes every admin role for exact file management actions', () => {
            for (const roleId of [ ROLE_ROOT_ADMIN, 'developer', 'admin', ROLE_EDITOR ]) {
                for (const action of [ 'get', 'list', 'create', 'update', 'delete' ]) {
                    assertEqual(true, isAuthorized(roleId, `urn:kixx:${ action }`, FILE_RESOURCE));
                }
            }
        });

        it('does not broaden Editor file grants to other resources', () => {
            assertEqual(false, isAuthorized(ROLE_EDITOR, 'urn:kixx:delete', 'urn:kixx:publishing:releases'));
        });
    });
});
