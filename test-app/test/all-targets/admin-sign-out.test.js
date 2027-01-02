/**
 * An administrator signs out: what the pages offer a signed-in user, and a
 * session that no longer opens the panel.
 *
 * On Cloudflare sessions are in Workers KV, where a deleted one may still be
 * read for up to a minute. When the last test fails there, report it: the
 * suite doesn't wait for it.
 */
import { describe } from 'kixx-test';
import { assert } from 'kixx-assert';
import {
    LOGIN_PATHNAME,
    SIGNUP_PATHNAME,
    assertRedirect,
    assertStatus,
} from '../test-helpers/admin-browser.js';
import { ADMIN_SESSION_COOKIE } from '../test-helpers/admin-cookies.js';
import { createAccount } from '../test-helpers/admin-workflows.js';
import { readCsrfToken, readInputValues } from '../test-helpers/html.js';
import { ensurePublished } from '../test-helpers/publish.js';


const LOGOUT_PATHNAME = '/logout/admin';
const LOGOUT_FORM = `<form method="post" action="${ LOGOUT_PATHNAME }">`;

// It was never created. A signed-in user's visit isn't counted as a guess.
const SIGNUP_LINK = `${ SIGNUP_PATHNAME }?invite=made-up`;


describe('admin sign-out', ({ before, it }) => {
    let browser;
    let emailAddress;

    before(async () => {
        await ensurePublished();
    });

    before(async () => {
        // An account of its own: the first administrator's session is shared.
        ({ browser, emailAddress } = await createAccount('developer'));
    });

    it('is offered in the panel\'s header', async () => {
        const page = await browser.open('/admin');

        assertStatus(200, page, 'the dashboard');
        assert(page.html.includes(LOGOUT_FORM), 'the panel\'s header has no sign-out form');
    });

    it('is offered to a signed-in user in place of the sign-in form', async () => {
        const page = await browser.open(LOGIN_PATHNAME);

        assertStatus(200, page, 'the sign-in page');
        assertOffersSignOut(page.html);
    });

    it('is offered on the sign-up page, and leads back to the invite', async () => {
        const page = await browser.open(SIGNUP_LINK);

        assertStatus(200, page, 'the sign-up page');
        assertOffersSignOut(page.html);

        const [ returnTo ] = readInputValues(page.html, 'return_to');

        assert(returnTo === SIGNUP_LINK, 'the sign-out form doesn\'t lead back to the invite');
    });

    it('signs nobody out without a CSRF token', async () => {
        assertRedirect(LOGIN_PATHNAME, await browser.post(LOGOUT_PATHNAME, {}), 'signing out with no token');
        assert(browser.cookies.get(ADMIN_SESSION_COOKIE), 'the session cookie is gone');
        assertStatus(200, await browser.open('/admin'), 'the dashboard');
    });

    it('ends the session, not only the cookie', async () => {
        const page = await browser.open('/admin');
        const session = browser.cookies.cookieHeader([ ADMIN_SESSION_COOKIE ]);
        const signedOut = await browser.post(LOGOUT_PATHNAME, { csrf_token: readCsrfToken(page.html) });

        assertRedirect(LOGIN_PATHNAME, signedOut, 'signing out');
        assert(!browser.cookies.get(ADMIN_SESSION_COOKIE), 'signing out left the session cookie');

        // The cookie the browser had, as someone who copied it would send it.
        const replayed = await browser.open('/admin', { cookieHeader: session });

        assertRedirect(LOGIN_PATHNAME, replayed, 'the panel with an ended session');
    });

    function assertOffersSignOut(html) {
        assert(html.includes(emailAddress), 'the page doesn\'t name the account');
        assert(html.includes(`action="${ LOGOUT_PATHNAME }"`), 'the page has no sign-out form');
        assert(readInputValues(html, 'password').length === 0, 'the page asks a signed-in user for a password');
    }
});
