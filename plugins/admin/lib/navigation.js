import { assert, assertArray } from '../../../kixx/assertions/mod.js';
import deepFreeze from '../../../kixx/utils/deep-freeze.js';
import { evaluatePermissions } from './permissions/permission-validation.js';


// Where this plugin's manifest mounts the panel.
const PANEL_PATHNAME = '/admin';

// In the order the navigation shows them. A manifest's navigation item names
// one of these, and can't add another.
const NAVIGATION_GROUPS = deepFreeze([
    { id: 'content', title: 'Content' },
    { id: 'reference', title: 'Reference' },
    { id: 'access', title: 'Access' },
    { id: 'developers', title: 'Developers' },
]);


/**
 * @typedef {Object} AdminNavigationItem
 * @property {string} label
 * @property {string} description
 * @property {string} href - Full pathname of the page
 * @property {boolean} current - True when the request is for the page, or for one under it
 */

/**
 * The pages of the admin panel, as every installed manifest declares them.
 * Registered as the `AdminNavigation` service.
 */
export class AdminNavigation {

    // Each group's title and its items, an empty group included.
    #groups;

    /**
     * @param {Array<{title: string, items: Object[]}>} groups - In display order; each item has `label`,
     *   `description`, `href`, and, when it is not for everyone, `permission`
     */
    constructor(groups) {
        this.#groups = groups;
    }

    /**
     * Lists the pages a user may open. This only decides what is shown: the
     * page's own route decides who gets in.
     * @param {Object} user - The signed-in user, with the grants of their roles as `permissions`
     * @param {string} pathname - Pathname of the request, which marks the current item
     * @returns {{ groups: Array<{title: string, items: AdminNavigationItem[]}> }} Fresh objects, without an empty group
     */
    forUser(user, pathname) {
        const currentPathname = normalizePathname(pathname);
        const groups = [];

        for (const group of this.#groups) {
            const items = group.items
                .filter(({ permission }) => !permission || evaluatePermissions(user.permissions, permission))
                .map(({ label, description, href }) => {
                    return { label, description, href, current: isCurrent(href, currentPathname) };
                });

            if (items.length > 0) {
                groups.push({ title: group.title, items });
            }
        }

        return { groups };
    }
}

/**
 * Builds the AdminNavigation service from the items the manifests declare.
 * @param {import('../../../kixx/context/application-context.js').DeclaredNavigationItem[]} declaredItems - `context.adminPanel.navigation`
 * @returns {AdminNavigation}
 * @throws {AssertionError} When an item names an unknown group; the message names the item's owner and the group
 */
export function buildAdminNavigation(declaredItems) {
    assertArray(declaredItems, 'buildAdminNavigation: declaredItems');

    const groups = new Map(NAVIGATION_GROUPS.map(({ id, title }) => [ id, { title, items: [] } ]));

    for (const { owner, group: groupId, label, description, path, permission } of declaredItems) {
        const group = groups.get(groupId);

        assert(
            group,
            `The navigation item "${ label }" declared by ${ owner } names the group "${ groupId }", which is not one of: ${ Array.from(groups.keys()).join(', ') }`,
        );

        group.items.push({
            label,
            description,
            href: trimTrailingSlashes(`${ PANEL_PATHNAME }${ path }`),
            permission,
        });
    }

    return new AdminNavigation(Array.from(groups.values()));
}

// Every page is under the panel's own start page, so a link to that one is
// current only there.
function isCurrent(href, currentPathname) {
    const pathname = normalizePathname(href);

    return currentPathname === pathname
        || (pathname !== PANEL_PATHNAME && currentPathname.startsWith(`${ pathname }/`));
}

// Routes match any case, and with or without a trailing slash.
function normalizePathname(pathname) {
    return trimTrailingSlashes(pathname).toLowerCase();
}

function trimTrailingSlashes(pathname) {
    return pathname.replace(/\/+$/, '');
}
