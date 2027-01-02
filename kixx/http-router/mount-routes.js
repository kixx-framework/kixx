import {
    AssertionError,
    assert,
    assertNonEmptyString,
    isPlainObject,
    isUndefined,
} from '../assertions/mod.js';


// The lists a routes module may put on its mount, beside `routes`.
const MOUNT_LIST_KEYS = [ 'inboundMiddleware', 'outboundMiddleware', 'errorHandlers' ];


/**
 * Shapes the default export of a plugin's routes module into route
 * specifications a virtual host can hold. Generated route registries call it
 * once for each routes module a plugin manifest lists.
 *
 * Without a mount, the module must export an Array of route specifications,
 * which is returned as it is.
 *
 * With a mount, the module's routes are nested under one route whose pattern
 * is the mount, so each child's pattern is appended to it and each child's name
 * is joined to the mount's name. The module may export an Array of route
 * specifications, or an Object holding that Array as `routes` beside any of
 * `inboundMiddleware`, `outboundMiddleware`, and `errorHandlers`, which then
 * apply to every route under the mount.
 *
 * `children` are routes of other modules, nested under the same mount. They go
 * before the module's own routes, so a catch-all there never hides one of them,
 * and the mount's middleware and error handlers apply to them too.
 *
 * This function only shapes. Patterns, middleware, and targets are validated
 * when the router is built. It never mutates the module's export.
 *
 * @param {Object} options
 * @param {string} options.plugin - Name of the plugin that owns the routes module, for error messages
 * @param {string} options.module - Path of the routes module as its manifest lists it, for error messages
 * @param {string} [options.mount] - Pathname pattern to nest the routes under
 * @param {string} [options.name] - Name of the mounted route; used only with a mount
 * @param {Array<Object>|Object} options.routes - The routes module's default export
 * @param {Array<Object>} [options.children] - Route specifications, each with a pattern relative to the mount, to put before the module's own; used only with a mount
 * @returns {Array<Object>} Route specifications to spread into a virtual host's routes
 * @throws {AssertionError} When the default export doesn't have one of the shapes above, or `children` is not an Array or comes without a mount
 */
export function mountRoutes(options) {
    const {
        plugin,
        module,
        mount,
        name,
        routes,
        children,
    } = options ?? {};

    assertNonEmptyString(plugin, 'options.plugin must be a non-empty string');
    assertNonEmptyString(module, 'options.module must be a non-empty string');

    const subject = `plugin "${ plugin }" routes module ${ module }`;

    assert(isUndefined(children) || Array.isArray(children), `${ subject } children must be an Array`);

    if (isUndefined(mount)) {
        assert(isUndefined(children), `${ subject } can't take children without a mount`);

        if (!Array.isArray(routes)) {
            throw new AssertionError(`${ subject } must export default an Array of route specifications`);
        }

        return routes;
    }

    if (Array.isArray(routes)) {
        return [ { pattern: mount, name, routes: prependChildren(children, routes) } ];
    }

    if (!isPlainObject(routes)) {
        throw new AssertionError(
            `${ subject } must export default an Array of route specifications, or an Object with a routes Array`,
        );
    }

    // A pattern, name, or targets list on the export would be dropped without
    // a word, since the mount supplies the route's own. Reject them instead.
    for (const key of Object.keys(routes)) {
        if (key !== 'routes' && !MOUNT_LIST_KEYS.includes(key)) {
            throw new AssertionError(`${ subject } default export has an unexpected key "${ key }"`);
        }
    }

    if (!Array.isArray(routes.routes)) {
        throw new AssertionError(`${ subject } default export must have a routes Array`);
    }

    const mounted = { pattern: mount, name, routes: prependChildren(children, routes.routes) };

    for (const key of MOUNT_LIST_KEYS) {
        if (!isUndefined(routes[key])) {
            mounted[key] = routes[key];
        }
    }

    return [ mounted ];
}

function prependChildren(children, routes) {
    return isUndefined(children) ? routes : children.concat(routes);
}
