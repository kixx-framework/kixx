/**
 * A browser for the tests of the Admin Panel: it keeps cookies, follows no
 * redirect, and posts a form as a browser does.
 *
 * The suite runs from one address, and the target limits failed sign-ins,
 * failed sign-ups, and guessed invites by address. So each browser names an
 * address of its own in X-Forwarded-For. The local target trusts it, and one
 * test's failures never count against another. Cloudflare sets the address
 * itself: see "Signing In to the Admin Panel" in test-app/README.md.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { assert, isNonEmptyString } from 'kixx-assert';
import CookieJar from './cookies.js';
import { getBaseUrl, getTarget } from './target.js';


export const LOGIN_PATHNAME = '/login/admin/new';
export const SIGNUP_PATHNAME = '/users/admin/new';

// The forms whose posts write, or delete, a counter kept for the client's
// address. Workers KV takes one write a second to a key.
const COUNTED_PATHNAMES = [ LOGIN_PATHNAME, SIGNUP_PATHNAME ];
const COUNTER_INTERVAL_MS = 1100;

const SYSTEM_CLOCK = Object.freeze({ now: Date.now, sleep: delay });

let lastCountedPost = 0;


/**
 * @typedef {Object} AdminPage
 * @property {number} status
 * @property {string|null} location - Where a redirect leads, without the target's own origin. It can hold an invite.
 * @property {Response} response - Its body is read already.
 * @property {string} html - It can hold a CSRF token or an invite link: never put it in a message.
 */

/**
 * @typedef {Object} AdminBrowser
 * @property {CookieJar} cookies
 * @property {function(string, Object=): Promise<AdminPage>} open - Sends a GET.
 * @property {function(string, Object, Object=): Promise<AdminPage>} post - Posts a form's fields.
 *   Both take `{ cookieNames }`, to send only those of the browser's cookies, and
 *   `{ cookieHeader }`, to send another header in their place.
 */

/**
 * @param {Object} [options]
 * @param {Function} [options.fetch] - The global one by default.
 * @param {string} [options.baseUrl] - The run's target by default.
 * @param {{ now: function(): number, sleep: function(number): Promise<void> }} [options.clock]
 * @returns {AdminBrowser}
 */
export function createAdminBrowser(options) {
    const { fetch: sendRequest = fetch, baseUrl = getBaseUrl(), clock = SYSTEM_CLOCK } = options ?? {};
    const address = randomAddress();
    const cookies = new CookieJar();

    async function send(method, target, { body, cookieNames, cookieHeader = cookies.cookieHeader(cookieNames) } = {}) {
        // A query can hold an invite, so no message names one.
        const [ pathname ] = target.split('?');
        const headers = new Headers({ 'x-forwarded-for': address });

        if (isNonEmptyString(cookieHeader)) {
            headers.set('cookie', cookieHeader);
        }

        let response;
        let html;

        try {
            response = await sendRequest(`${ baseUrl }${ target }`, { method, headers, body, redirect: 'manual' });
            html = await response.text();
        } catch {
            // No cause: it could hold what was sent.
            throw new Error(`The request failed: ${ method } ${ pathname }`);
        }

        cookies.applyResponse(response);

        return { status: response.status, location: readLocation(response, baseUrl), response, html };
    }

    return {
        cookies,

        async open(target, init) {
            return await send('GET', target, init);
        },

        async post(pathname, fields, init) {
            const body = new URLSearchParams(fields);

            if (getTarget() !== 'cloudflare' || !COUNTED_PATHNAMES.includes(pathname)) {
                return await send('POST', pathname, { ...init, body });
            }

            await clock.sleep(Math.max(0, lastCountedPost + COUNTER_INTERVAL_MS - clock.now()));

            try {
                return await send('POST', pathname, { ...init, body });
            } finally {
                lastCountedPost = clock.now();
            }
        },
    };
}

/**
 * Asserts a page's status. The message holds no part of the page.
 * @param {number} expected
 * @param {AdminPage} page
 * @param {string} name - What was asked for.
 * @throws {AssertionError} When the status is another one.
 */
export function assertStatus(expected, page, name) {
    assert(page.status === expected, `${ name }: expected a ${ expected }, got a ${ page.status }`);
}

/**
 * Asserts that a page is a 303 to a path of the target.
 * @param {string} expected - The path, with its query.
 * @param {AdminPage} page
 * @param {string} name - What was asked for.
 * @throws {AssertionError} When it isn't. The message doesn't say where the redirect leads.
 */
export function assertRedirect(expected, page, name) {
    assertStatus(303, page, name);
    assert(page.location === expected, `${ name }: expected a redirect to ${ expected }, got another one`);
}


function readLocation(response, baseUrl) {
    const location = response.headers.get('location');

    if (location === null) {
        return null;
    }

    const url = new URL(location, `${ baseUrl }/`);

    return url.origin === new URL(baseUrl).origin ? `${ url.pathname }${ url.search }` : url.href;
}

// A private address nothing else in the run uses.
function randomAddress() {
    const [ a, b, c ] = crypto.getRandomValues(new Uint8Array(3));

    return `10.${ a }.${ b }.${ c }`;
}
