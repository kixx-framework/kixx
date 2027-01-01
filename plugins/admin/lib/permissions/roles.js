import { assert, assertArray, assertNonEmptyString, isString } from '../../../../kixx/assertions/mod.js';
import deepFreeze from '../../../../kixx/utils/deep-freeze.js';


const EDITOR_CATEGORY = 'editor';
const PUBLISHING_URN_PREFIX = 'urn:kixx:publishing:';
const EDITOR_ACTIONS = new Set([ 'urn:kixx:get', 'urn:kixx:create' ]);

// The Build resource is the one place a publishing-capable role may update
// rather than only get/create: it moves an existing, already-published
// pointer and can never create new content. Scoping the extra action to this
// exact resource (not a wildcard) keeps Editor from gaining general update
// authority over the rest of the publishing domain.
const PUBLISHING_BUILD_RESOURCE = 'urn:kixx:publishing:builds';
const EDITOR_BUILD_ACTIONS = new Set([ 'urn:kixx:get', 'urn:kixx:update' ]);
const FILE_RESOURCE = 'urn:kixx:publishing:files';
const FILE_ACTIONS = new Set([
    'urn:kixx:get',
    'urn:kixx:list',
    'urn:kixx:create',
    'urn:kixx:update',
    'urn:kixx:delete',
]);

/** @type {string} */
export const ROLE_ROOT_ADMIN = 'root-admin';

/** @type {string} */
export const ROLE_EDITOR = 'editor';

// Most capable first. A role's grants are not here: every installed manifest
// declares some under `permissions`, this plugin's own included.
const ROLE_DEFINITIONS = deepFreeze([
    { id: ROLE_ROOT_ADMIN, name: 'Root Admin', categories: [] },
    { id: 'developer', name: 'Developer', categories: [ 'admin' ] },
    { id: 'admin', name: 'Admin', categories: [ 'admin' ] },
    { id: ROLE_EDITOR, name: 'Editor', categories: [ 'admin', EDITOR_CATEGORY ] },
]);


/**
 * The roles a principal may hold, and what each one grants. Registered as the
 * `AdminRoles` service.
 */
export class AdminRoles {

    // Role definitions by id, each with its merged `permissions`.
    #roles;

    /**
     * @param {Map<string, Object>} roles - Role definitions by id, each with its `permissions`
     */
    constructor(roles) {
        this.#roles = roles;
    }

    /**
     * Derives grants for role ids, skipping ids the registry does not recognize.
     * @param {string[]} roleIds - Role ids held by a principal.
     * @returns {Object[]} Fresh grants without effect fields.
     */
    derivePermissions(roleIds) {
        if (!Array.isArray(roleIds)) {
            return [];
        }

        const permissions = [];

        for (const id of roleIds) {
            const role = this.#roles.get(id);

            if (!role) {
                continue;
            }

            for (const grant of role.permissions) {
                permissions.push(cloneGrant(grant));
            }
        }

        return permissions;
    }

    /**
     * Reports whether an id belongs to a registered role in a category.
     * @param {string} id - Candidate role id.
     * @param {string} category - Required attachment category.
     * @returns {boolean} True when the role exists and carries the category.
     */
    isRoleId(id, category) {
        assertNonEmptyString(category, 'isRoleId: category');

        const role = this.#roles.get(id);
        return Boolean(role) && role.categories.includes(category);
    }

    /**
     * Lists roles attachable in a category, most capable first.
     * @param {string} category - Required attachment category.
     * @returns {Object[]} Fresh objects exposing each role's id and display name.
     */
    listAttachableRoles(category) {
        assertNonEmptyString(category, 'listAttachableRoles: category');

        return Array.from(this.#roles.values())
            .filter((role) => role.categories.includes(category))
            .map((role) => ({ id: role.id, name: role.name }));
    }
}

/**
 * Builds the AdminRoles service from the grants the manifests declare.
 * @param {import('../../../../kixx/context/application-context.js').DeclaredPermission[]} declaredPermissions - `context.permissions`
 * @returns {AdminRoles}
 * @throws {AssertionError} When an entry names an unknown role, or grants an
 *   editor role something outside the publishing domain; the message names the
 *   entry's owner and role
 */
export function buildAdminRoles(declaredPermissions) {
    assertArray(declaredPermissions, 'buildAdminRoles: declaredPermissions');

    const roles = new Map(ROLE_DEFINITIONS.map((role) => [ role.id, { ...role, permissions: [] } ]));

    for (const { owner, role: roleId, grants } of declaredPermissions) {
        const role = roles.get(roleId);

        assert(
            role,
            `The permissions declared by ${ owner } name the role "${ roleId }", which is not one of: ${ Array.from(roles.keys()).join(', ') }`,
        );

        if (role.categories.includes(EDITOR_CATEGORY)) {
            assertPublishingGrants(owner, roleId, grants);
        }

        role.permissions.push(...grants);
    }

    return new AdminRoles(roles);
}

function assertPublishingGrants(owner, roleId, grants) {
    for (const grant of grants) {
        const actions = Array.isArray(grant.action) ? grant.action : [ grant.action ];
        // Only the exact Build resource may carry the update action; every
        // other publishing grant stays within get/create so Editor never
        // gains general update authority through a wildcard resource.
        let allowedActions = EDITOR_ACTIONS;
        if (grant.resource === PUBLISHING_BUILD_RESOURCE) {
            allowedActions = EDITOR_BUILD_ACTIONS;
        } else if (grant.resource === FILE_RESOURCE) {
            allowedActions = FILE_ACTIONS;
        }
        const actionsArePublishing = actions.every((action) => allowedActions.has(action));

        assert(
            actionsArePublishing && isString(grant.resource) && grant.resource.startsWith(PUBLISHING_URN_PREFIX),
            `The permissions declared by ${ owner } for the editor role "${ roleId }" must stay within the publishing URN domain`,
        );
    }
}

function cloneGrant(grant) {
    return {
        action: Array.isArray(grant.action) ? grant.action.slice() : grant.action,
        resource: grant.resource,
    };
}
