// The browser and the workflows of the integration suite's admin tests, run
// against the admin plugin's own routes and pages over the fakes.
import process from 'node:process';
import { describe } from 'kixx-test';
import {
    assert,
    assertEqual,
    assertFalsy,
    assertMatches,
    assertNotEqual,
} from 'kixx-assert';

import { createAdminInvite } from '../../../../plugins/admin/lib/transaction-scripts/admin-invites/create-admin-invite.js';
import {
    LOGIN_PATHNAME,
    assertRedirect,
    assertStatus,
    createAdminBrowser,
} from '../../../../test-app/test/test-helpers/admin-browser.js';
import {
    ADMIN_SESSION_COOKIE,
    CSRF_COOKIE,
    assertClearsCookie,
    assertCsrfCookie,
    assertCsrfToken,
    assertSessionCookie,
} from '../../../../test-app/test/test-helpers/admin-cookies.js';
import {
    INVITES_PATHNAME,
    PANEL_PATHNAME,
    createAccount,
    createInvite,
    listInviteIds,
    makeCredentials,
    signIn,
    signUp,
} from '../../../../test-app/test/test-helpers/admin-workflows.js';
import { readCsrfToken } from '../../../../test-app/test/test-helpers/html.js';
import { SITE_ORIGIN, useAdminSite } from '../../../plugins/admin/helpers/admin-site.js';


describe('integration suite: the admin browser and workflows', ({ it }) => {
    it('signs up from an invite, invites others, and signs in again', async () => {
        await useSuite(async ({ openBrowser, inviteFirst }) => {
            const first = openBrowser();
            const credentials = makeCredentials();
            const signedUp = await signUp(first, await inviteFirst(), credentials);

            assertRedirect(PANEL_PATHNAME, signedUp, 'signing up');
            assertSessionCookie(first.cookies);
            assertClearsCookie(signedUp.response, CSRF_COOKIE);

            const { id, signupPath, page } = await createInvite(first, 'editor');

            assertEqual(id, listInviteIds(page.html)[0]);
            assert(signupPath.startsWith('/users/admin/new?invite='));

            const { browser, emailAddress } = await createAccount('editor', first, openBrowser());
            const dashboard = await browser.open('/admin');

            assertStatus(200, dashboard, 'the dashboard');
            assert(dashboard.html.includes(emailAddress), 'the panel doesn\'t name the account');

            const again = openBrowser();

            assertRedirect(PANEL_PATHNAME, await signIn(again, credentials), 'signing in');
            assertStatus(200, await again.open(INVITES_PATHNAME), 'the invites page');
        });
    });

    it('answers a refused sign-in with the page, and keeps the CSRF cookie', async () => {
        await useSuite(async ({ openBrowser }) => {
            const browser = openBrowser();
            const page = await signIn(browser, makeCredentials());

            assertStatus(200, page, 'a refused sign-in');
            assertFalsy(browser.cookies.get(ADMIN_SESSION_COOKIE));
            assertCsrfCookie(browser.cookies);
            assertCsrfToken(readCsrfToken(page.html), browser.cookies);
        });
    });

    it('sends only the cookies it is told to', async () => {
        await useSuite(async ({ openBrowser }) => {
            const browser = openBrowser();

            await browser.open(LOGIN_PATHNAME);

            const { value } = browser.cookies.get(CSRF_COOKIE);

            await browser.open(LOGIN_PATHNAME);
            assertEqual(value, browser.cookies.get(CSRF_COOKIE).value);

            await browser.open(LOGIN_PATHNAME, { cookieNames: [ ADMIN_SESSION_COOKIE ] });
            assertNotEqual(value, browser.cookies.get(CSRF_COOKIE).value);
        });
    });

    it('refuses a token bound to another cookie, without showing it', async () => {
        await useSuite(async ({ openBrowser }) => {
            const token = readCsrfToken((await openBrowser().open(LOGIN_PATHNAME)).html);
            const other = openBrowser();

            await other.open(LOGIN_PATHNAME);

            const error = catchError(() => assertCsrfToken(token, other.cookies));

            assertMatches('isn\'t bound to the CSRF cookie', error.message);
            assertFalsy(error.message.includes(token.split('.')[1]));
        });
    });

    it('names an address of its own, and keeps a redirect within the target short', async () => {
        const requests = [];
        const sendRequest = async (url, init) => {
            requests.push({ url, init });
            return new Response(null, { status: 303, headers: { location: `${ SITE_ORIGIN }/login?next=1` } });
        };

        const first = await createAdminBrowser({ fetch: sendRequest, baseUrl: SITE_ORIGIN }).open('/admin');
        await createAdminBrowser({ fetch: sendRequest, baseUrl: SITE_ORIGIN }).open('/admin');

        assertEqual('/login?next=1', first.location);

        const addresses = requests.map(({ init }) => init.headers.get('x-forwarded-for'));

        assertMatches(/^10\.\d+\.\d+\.\d+$/, addresses[0]);
        assertNotEqual(addresses[0], addresses[1]);
        assertEqual('manual', requests[0].init.redirect);
    });

    it('shows no invite, cookie, or form value when a request or an assertion fails', async () => {
        const failing = createAdminBrowser({
            fetch: async () => {
                throw new Error('made-up-secret');
            },
            baseUrl: SITE_ORIGIN,
        });

        const failed = await catchRejection(() => failing.open('/users/admin/new?invite=made-up-secret'));

        assertEqual('The request failed: GET /users/admin/new', failed.message);
        assertEqual(undefined, failed.cause);

        const page = { status: 303, location: '/users/admin/new?invite=made-up-secret', html: 'made-up-secret' };

        assertFalsy(catchError(() => assertRedirect('/admin/', page, 'signing in')).message.includes('made-up-secret'));
        assertFalsy(catchError(() => assertStatus(200, page, 'signing in')).message.includes('made-up-secret'));
    });

    it('leaves a second between the posts that write one counter, on Cloudflare only', async () => {
        const sleeps = [];
        let now = Date.now() + 1000000;

        const clock = {
            now: () => now,
            async sleep(milliseconds) {
                sleeps.push(milliseconds);
                now += milliseconds;
            },
        };

        const browser = createAdminBrowser({ fetch: async () => new Response(''), baseUrl: SITE_ORIGIN, clock });

        await withEnvironment({ INTEGRATION_TESTS_TARGET: 'cloudflare' }, async () => {
            await browser.post(LOGIN_PATHNAME, {});
            now += 100;
            await browser.post(LOGIN_PATHNAME, {});
            await browser.post('/logout/admin', {});
            await browser.open(LOGIN_PATHNAME);
        });

        assertEqual('0,1000', sleeps.join());

        await withEnvironment({ INTEGRATION_TESTS_TARGET: 'local' }, () => browser.post(LOGIN_PATHNAME, {}));

        assertEqual(2, sleeps.length);
    });
});


// Runs a test with the plugin's site as the suite's target.
async function useSuite(fn) {
    await withEnvironment({ INTEGRATION_TESTS_BASE_URL: SITE_ORIGIN }, () => useAdminSite(async (site) => {
        await fn({
            openBrowser: () => createAdminBrowser({ fetch: site.send }),
            async inviteFirst() {
                const { token } = await createAdminInvite(site.context, { createdBy: 'an-admin-id', roleId: 'developer' });

                return `/users/admin/new?invite=${ token }`;
            },
        });
    }));
}

async function withEnvironment(values, fn) {
    const names = [ 'INTEGRATION_TESTS_BASE_URL', 'INTEGRATION_TESTS_TARGET' ];
    const previous = names.map((name) => process.env[name]);

    const set = (name, value) => {
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    };

    names.forEach((name) => set(name, values[name]));

    try {
        return await fn();
    } finally {
        names.forEach((name, index) => set(name, previous[index]));
    }
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }

    throw new Error('expected an error');
}

async function catchRejection(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }

    throw new Error('expected a rejection');
}
