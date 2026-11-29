import * as PathToRegexp from '../vendor/path-to-regexp/dist/index.js';
import { ValidationError } from '../errors/mod.js';
import { isNonEmptyString } from '../assertions/mod.js';
import VirtualHost, { flattenRoutes, resolveVirtualHostName } from './virtual-host.js';
import { resolveRouteName } from './http-route.js';
import { expandTargetMethods, qualifyTargetName } from './http-target.js';


const ANONYMOUS_FUNCTION_NAME = '(anonymous)';


/**
 * @typedef {Object} TargetDescription
 * @property {string} name - The target's own name
 * @property {string} qualifiedName - `routeName/targetName`, the name logs and errors show
 * @property {Array<string>} methods - HTTP methods, with `'*'` expanded
 * @property {Array<string>} tags
 * @property {Array<string>} requestHandlers - Function names, in the order they run
 * @property {Array<string>} errorHandlers - Function names, in the order they are tried
 */

/**
 * @typedef {Object} RouteDescription
 * @property {string} name - The flattened name (`parent/child`)
 * @property {string} pattern - The flattened pathname pattern
 * @property {Array<string>} inboundMiddleware - Function names, in the order they run
 * @property {Array<string>} outboundMiddleware - Function names, in the order they run
 * @property {Array<string>} errorHandlers - Function names, in the order they are tried
 * @property {Array<TargetDescription>} targets
 */

/**
 * @typedef {Object} VirtualHostDescription
 * @property {string} name - The specification's name, else its hostname or pattern
 * @property {string|null} hostname - As the specification wrote it
 * @property {string|null} pattern - As the specification wrote it
 * @property {Array<RouteDescription>} routes - Leaf routes, in matching order
 */

/**
 * Describes a project's route table as plain data, without building a router
 * or calling a handler.
 *
 * It applies the router's own validation and flattening, and compiles every
 * pattern as the router does, so a table described here is one the router
 * accepts, and a route is named and patterned exactly as the router names and
 * matches it. Hosts and
 * routes keep the order of the specification, which is the matching order. A
 * function with no name is reported as `'(anonymous)'`. The result survives
 * `JSON.stringify()` unchanged, and the specifications are not changed.
 *
 * @param {Array<Object>} virtualHosts - The virtual host specifications a project's `virtual-hosts.js` exports
 * @returns {Array<VirtualHostDescription>}
 * @throws {ValidationError} When `virtualHosts` is not a non-empty Array, a specification is invalid, or a pattern doesn't compile
 */
export function describeVirtualHosts(virtualHosts) {
    if (!Array.isArray(virtualHosts)) {
        throw new ValidationError('virtual hosts must be an Array of virtual host specifications');
    }
    if (virtualHosts.length === 0) {
        throw new ValidationError('virtual hosts must not be empty');
    }

    return virtualHosts.map(describeVirtualHost);
}

function describeVirtualHost(spec) {
    spec = spec || {};

    VirtualHost.validateSpecification(spec);

    const name = resolveVirtualHostName(spec);

    if (isNonEmptyString(spec.pattern)) {
        // The router matches hostnames reversed, so it compiles the reversed pattern.
        const reversed = spec.pattern.split('.').reverse().join('.');
        compilePattern(reversed, `virtual host "${ name }" pattern "${ spec.pattern }"`);
    }

    return {
        name,
        hostname: isNonEmptyString(spec.hostname) ? spec.hostname : null,
        pattern: isNonEmptyString(spec.pattern) ? spec.pattern : null,
        routes: flattenRoutes(spec.routes).map(describeRoute),
    };
}

function describeRoute(routeSpec) {
    const name = resolveRouteName(routeSpec);

    // The router matches "*" without compiling it.
    if (routeSpec.pattern !== '*') {
        compilePattern(routeSpec.pattern, `route "${ name }" pattern "${ routeSpec.pattern }"`);
    }

    return {
        name,
        pattern: routeSpec.pattern,
        inboundMiddleware: listFunctionNames(routeSpec.inboundMiddleware),
        outboundMiddleware: listFunctionNames(routeSpec.outboundMiddleware),
        errorHandlers: listFunctionNames(routeSpec.errorHandlers),
        targets: routeSpec.targets.map((targetSpec) => describeTarget(name, targetSpec)),
    };
}

function describeTarget(routeName, targetSpec) {
    return {
        name: targetSpec.name,
        qualifiedName: qualifyTargetName(routeName, targetSpec.name),
        methods: expandTargetMethods(targetSpec.methods).slice(),
        tags: Array.isArray(targetSpec.tags) ? targetSpec.tags.slice() : [],
        requestHandlers: listFunctionNames(targetSpec.requestHandlers),
        errorHandlers: listFunctionNames(targetSpec.errorHandlers),
    };
}

function compilePattern(pattern, label) {
    try {
        PathToRegexp.match(pattern);
    } catch (cause) {
        throw new ValidationError(`${ label } is invalid: ${ cause.message }`, { cause });
    }
}

function listFunctionNames(functions) {
    return (functions ?? []).map((fn) => {
        return isNonEmptyString(fn.name) ? fn.name : ANONYMOUS_FUNCTION_NAME;
    });
}
