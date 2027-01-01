/**
 * A CSRF token from its first render to its use, on the form that creates an
 * invite. No invite is created: each submission leaves the role out.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { describe } from 'kixx-test';
import { assert } from 'kixx-assert';
import { assertStatus } from '../test-helpers/admin-browser.js';
import { CSRF_COOKIE, assertCsrfCookie, assertCsrfToken } from '../test-helpers/admin-cookies.js';
import { INVITES_PATHNAME, getFirstAdministrator } from '../test-helpers/admin-workflows.js';
import { readCsrfToken, readInputById } from '../test-helpers/html.js';
import { ensurePublished } from '../test-helpers/publish.js';


// A token holds its expiry in whole seconds, so two made in the same second
// are equal.
const NEXT_TOKEN_MS = 1100;


describe('admin CSRF tokens', ({ before, it }) => {
    let browser;
    let firstToken;
    let firstSid;

    before(async () => {
        await ensurePublished();
        browser = await getFirstAdministrator();
    });

    it('come with a form, bound to a cookie that lasts as long', async () => {
        firstToken = await openForm();
        firstSid = browser.cookies.get(CSRF_COOKIE).value;
    });

    it('differ from one tab to the next, and share the cookie', async () => {
        await delay(NEXT_TOKEN_MS);

        assert(await openForm() !== firstToken, 'two renders have one token');
        assertSameCookie();
    });

    it('can be used after a later render, and more than once, with a new one each time', async () => {
        const second = await submitWithNoRole();

        await delay(NEXT_TOKEN_MS);

        const third = await submitWithNoRole();

        assert(second !== third, 'two answers have one token');
        assertSameCookie();
    });

    async function openForm() {
        const page = await browser.open(INVITES_PATHNAME);

        assertStatus(200, page, 'the invites page');

        return readToken(page);
    }

    // The 422 shows that the token was accepted: a refused one is a 403.
    async function submitWithNoRole() {
        const page = await browser.post(INVITES_PATHNAME, { csrf_token: firstToken });

        assertStatus(422, page, 'an invite with no role');
        assert(readInputById(page.html, 'new-invite-url') === null, 'an invite was created with no role');

        return readToken(page);
    }

    function readToken(page) {
        const token = readCsrfToken(page.html);

        assertCsrfCookie(browser.cookies);
        assertCsrfToken(token, browser.cookies);

        return token;
    }

    function assertSameCookie() {
        assert(browser.cookies.get(CSRF_COOKIE).value === firstSid, 'the CSRF cookie changed');
    }
});
