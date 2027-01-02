/**
 * The two cookies of the Admin Panel, and the CSRF token bound to one of them.
 *
 * Their values are secrets, and so is a token. No assertion here shows one.
 */
import { assert, assertEqual, isNonEmptyString } from 'kixx-assert';
import { getSetCookies } from './cookies.js';
import { getBaseUrl } from './target.js';


export const ADMIN_SESSION_COOKIE = 'kixx_admin_session';
export const CSRF_COOKIE = 'kixx_csrf_session';

// ADMIN_SESSION_TTL_SECONDS in plugins/admin/, and CSRF_TOKEN_TTL_SECONDS in
// kixx/forms/. Written out, so that a change to either is noticed here.
const ADMIN_SESSION_SECONDS = 3 * 24 * 60 * 60;
const CSRF_SECONDS = 30 * 60;

// How far the target's clock may be from this one.
const CLOCK_TOLERANCE_SECONDS = 30;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;


/**
 * Asserts the attributes of the session cookie a browser holds.
 * @param {import('./cookies.js').default} cookies
 */
export function assertSessionCookie(cookies) {
    assertCookie(cookies.get(ADMIN_SESSION_COOKIE), ADMIN_SESSION_COOKIE, ADMIN_SESSION_SECONDS);
}

/**
 * Asserts the attributes of the CSRF cookie a browser holds.
 * @param {import('./cookies.js').default} cookies
 */
export function assertCsrfCookie(cookies) {
    assertCookie(cookies.get(CSRF_COOKIE), CSRF_COOKIE, CSRF_SECONDS);
}

/**
 * Asserts that a response removes a cookie from the browser.
 * @param {Response} response
 * @param {string} name
 */
export function assertClearsCookie(response, name) {
    const cookie = getSetCookies(response).find((candidate) => candidate.name === name);

    assert(cookie, `the response doesn't set ${ name }`);
    assert(cookie.value === '', `the response sets ${ name } to a value`);
    assertAttributes(cookie, name, 0);
}

/**
 * Asserts that a CSRF token is bound to the CSRF cookie a browser holds, and
 * lasts as long as it should from now.
 * @param {string} token
 * @param {import('./cookies.js').default} cookies
 */
export function assertCsrfToken(token, cookies) {
    const segments = token.split('.');

    assert(
        segments.length === 2 && segments.every((segment) => BASE64URL_PATTERN.test(segment)),
        'the CSRF token isn\'t two base64url segments',
    );

    const { sid, exp } = decodePayload(segments[0]);
    const expected = Math.floor(Date.now() / 1000) + CSRF_SECONDS;

    assert(isNonEmptyString(sid) && sid === cookies.get(CSRF_COOKIE)?.value, 'the CSRF token isn\'t bound to the CSRF cookie');
    assert(
        Number.isInteger(exp) && Math.abs(exp - expected) <= CLOCK_TOLERANCE_SECONDS,
        'the CSRF token doesn\'t expire when it should',
    );
}


function assertCookie(cookie, name, maxAge) {
    assert(cookie, `the browser has no ${ name } cookie`);
    assert(isNonEmptyString(cookie.value), `the ${ name } cookie is empty`);
    assertAttributes(cookie, name, maxAge);
}

function assertAttributes(cookie, name, maxAge) {
    const { path, domain, httpOnly, sameSite, secure } = cookie;

    assertEqual(maxAge, cookie.maxAge, `${ name }: Max-Age`);
    assertEqual('/', path, `${ name }: Path`);
    assertEqual(null, domain, `${ name }: Domain`);
    assertEqual(true, httpOnly, `${ name }: HttpOnly`);
    assertEqual('lax', sameSite?.toLowerCase(), `${ name }: SameSite`);
    assertEqual(new URL(getBaseUrl()).protocol === 'https:', secure, `${ name }: Secure`);
}

function decodePayload(segment) {
    try {
        return JSON.parse(atob(segment.replaceAll('-', '+').replaceAll('_', '/'))) ?? {};
    } catch {
        // No cause: it could quote the token.
        throw new Error('the CSRF token\'s payload isn\'t JSON');
    }
}
