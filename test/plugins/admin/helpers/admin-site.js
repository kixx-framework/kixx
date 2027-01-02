// Shared setup for the tests of the admin plugin's routes. Not a test file.
//
// Builds a router from the routes the plugin's manifest lists, the Admin Panel
// among them, over the stores of admin-context.js and the real pages, and sends
// it requests the way a browser does.

import Logger from '../../../../kixx/logger/logger.js';
import HttpRouter from '../../../../kixx/http-router/http-router.js';
import ServerResponse from '../../../../kixx/http-router/server-response.js';
import ServerRequest from '../../../../kixx/adapters/cloudflare/server-request/lib/server-request.js';
import { mountRoutes } from '../../../../kixx/http-router/mount-routes.js';
import { createContentRenderer } from './admin-content.js';
import { useAdmin } from './admin-context.js';
import { readAdminManifest } from './admin-manifest.js';


export const SITE_ORIGIN = 'https://www.example.com';
export const LOGIN_PATH = '/login/admin/new';
export const SIGNUP_PATH = '/users/admin/new';
export const LOGOUT_PATH = '/logout/admin';

// What compilePathname() makes of the dashboard's pattern.
export const PANEL_PATH = '/admin/';


/**
 * Loads the routes the plugin's manifest lists, mounted as the generator mounts them.
 * @returns {Promise<Object[]>} Route specifications
 */
export async function loadAdminRoutes() {
    const routes = [];

    for (const entry of readAdminManifest().routes) {
        const { default: routeModule } = await import(`../../../../plugins/admin/${ entry.module }`);

        routes.push(...mountRoutes({ plugin: 'admin', ...entry, routes: routeModule }));
    }

    return routes;
}

/**
 * Loads the Admin Panel as the generator nests it: the plugin's own panel
 * routes in the shell's mount, then those of other manifests.
 * @param {Object[]} [contributedRoutes] - What a panel routes module of another plugin exports
 * @returns {Promise<Object[]>} The shell's route, holding every panel route
 */
export async function loadPanelRoutes(contributedRoutes = []) {
    const { shell, routes } = readAdminManifest().adminPanel;
    const children = [];

    for (const entry of routes) {
        const { default: routeModule } = await import(`../../../../plugins/admin/${ entry.module }`);

        children.push(...mountRoutes({ plugin: 'admin', ...entry, routes: routeModule }));
    }

    children.push(...mountRoutes({ plugin: 'reports', module: './panel-routes.js', routes: contributedRoutes }));

    const { default: shellModule } = await import(`../../../../plugins/admin/${ shell.module }`);

    return mountRoutes({ plugin: 'admin', ...shell, routes: shellModule, children });
}

/**
 * Turns anything logged into text, with an error's message, stack, cause, and
 * every other property it carries.
 * @param {*} value
 * @returns {string}
 */
export function describeLogged(value) {
    const seen = new Set();

    return JSON.stringify(value, (_key, item) => {
        if (item !== null && typeof item === 'object') {
            if (seen.has(item)) {
                return '[seen]';
            }
            seen.add(item);
        }

        if (item instanceof Error) {
            const properties = {};
            for (const name of Object.getOwnPropertyNames(item)) {
                properties[name] = item[name];
            }
            return { name: item.name, ...properties };
        }

        return item;
    });
}

/**
 * Runs a test against the plugin's routes.
 * @param {function(Object): Promise<void>} fn - Takes the site: `context`, `clock`, `openBrowser()`,
 *   `send()`, `entries` (every logged entry, at any level), `errors` (each error the router reported),
 *   and `bodies` (each response's body)
 * @param {Object} [options] - Options of useAdmin()
 * @param {Object[]} [options.panelRoutes] - Panel routes another manifest adds
 * @param {boolean} [options.allowJsonResponse] - As createContentRenderer() takes it
 * @param {Object} [options.addedContent] - Content another plugin adds, as createContentRenderer() takes it
 * @param {Object[]} [options.siteRoutes] - Routes the project puts after the plugins', such as a catch-all
 * @returns {Promise<void>}
 */
export async function useAdminSite(fn, options) {
    const entries = [];
    const errors = [];
    const bodies = [];

    const logger = new Logger({
        name: 'Test',
        level: 'DEBUG',
        writer: { write: (...args) => entries.push(args) },
    });

    const { service, supplyContent } = await createContentRenderer({
        logger,
        addedContent: options?.addedContent,
        allowJsonResponse: options?.allowJsonResponse,
    });
    const router = new HttpRouter([ {
        name: 'site',
        hostname: '*',
        routes: [
            ...await loadAdminRoutes(),
            ...await loadPanelRoutes(options?.panelRoutes),
            ...options?.siteRoutes ?? [],
        ],
    } ]);

    router.on('error', ({ error }) => errors.push(error));

    await useAdmin(async (context, clock, { appContext, env }) => {
        appContext.registerService('HyperviewService', service);

        // Takes what fetch() takes, and resolves a web Response.
        async function send(url, init) {
            // The key/value store takes one write a second to a key.
            clock.advance(1);

            const request = new ServerRequest(new Request(new URL(url, SITE_ORIGIN), init));
            const requestContext = appContext.createRequestContext(env, request);
            supplyContent(requestContext);

            const response = await router.handleRequest(requestContext, request, new ServerResponse());

            const body = response.body ?? '';
            bodies.push(body);

            return new Response(body || null, { status: response.status, headers: response.headers });
        }

        await fn({
            context,
            clock,
            entries,
            errors,
            bodies,
            send,
            openBrowser: (browserOptions) => createBrowser(send, browserOptions),
        });
    }, { ...options, logger });
}

/**
 * Reads a hidden field of a page's form.
 * @param {string} html
 * @param {string} name
 * @returns {string|null} The value, or null when the page has no such field
 */
export function readHiddenField(html, name) {
    return html.match(new RegExp(`<input type="hidden" name="${ name }" value="([^"]*)">`))?.[1] ?? null;
}

// Keeps cookies between requests, and never follows a redirect.
function createBrowser(send, { ip = '203.0.113.7' } = {}) {
    const cookies = new Map();

    async function request(url, init) {
        const headers = new Headers(init?.headers);
        headers.set('cf-connecting-ip', ip);

        if (cookies.size > 0) {
            headers.set('cookie', Array.from(cookies, ([ name, value ]) => `${ name }=${ value }`).join('; '));
        }

        const response = await send(url, { ...init, headers });

        for (const header of response.headers.getSetCookie()) {
            const [ name, value ] = header.split(';')[0].split('=');

            if (value === '') {
                cookies.delete(name);
            } else {
                cookies.set(name, value);
            }
        }

        return {
            status: response.status,
            location: response.headers.get('location'),
            headers: response.headers,
            html: await response.text(),
        };
    }

    return {
        cookies,
        get: (url, init) => request(url, init),
        post(url, fields, init) {
            const body = new FormData();
            for (const [ name, value ] of Object.entries(fields ?? {})) {
                body.set(name, value);
            }
            return request(url, { ...init, method: 'POST', body });
        },
        // Opens a page, then submits its form with the token it was given.
        async submit(url, fields, { to = url } = {}) {
            const { html } = await request(url);
            return this.post(to, { csrf_token: readHiddenField(html, 'csrf_token'), ...fields });
        },
    };
}
