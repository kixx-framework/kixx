/**
 * An administrator signs in through the form, and opens the Admin Panel.
 *
 * Two sign-ins fail on purpose, against the limit of five from one address.
 * The last test signs in from the same address, which clears them.
 */
import { describe } from 'kixx-test';
import { assert } from 'kixx-assert';
import { LOGIN_PATHNAME, assertRedirect, assertStatus, createAdminBrowser } from '../test-helpers/admin-browser.js';
import {
    ADMIN_SESSION_COOKIE,
    CSRF_COOKIE,
    assertClearsCookie,
    assertCsrfCookie,
    assertCsrfToken,
    assertSessionCookie,
} from '../test-helpers/admin-cookies.js';
import { PANEL_PATHNAME, makeCredentials, signIn } from '../test-helpers/admin-workflows.js';
import { readCsrfToken } from '../test-helpers/html.js';
import { ensurePublished } from '../test-helpers/publish.js';
import { getAdministrator } from '../test-helpers/target.js';


describe('admin sign-in', ({ before, it }) => {
    let browser;

    before(async () => {
        await ensurePublished();
        browser = createAdminBrowser();
    });

    it('refuses an address no administrator has', async () => {
        const credentials = makeCredentials();

        assertRefused(await signIn(browser, credentials), credentials);
    });

    it('refuses a wrong password in the same words', async () => {
        const { emailAddress } = getAdministrator();
        const credentials = { ...makeCredentials(), emailAddress };

        assertRefused(await signIn(browser, credentials), credentials);
    });

    it('opens the panel to an administrator', async () => {
        const administrator = getAdministrator();
        const signedIn = await signIn(browser, administrator);

        assertRedirect(PANEL_PATHNAME, signedIn, 'signing in');
        assertSessionCookie(browser.cookies);
        assertClearsCookie(signedIn.response, CSRF_COOKIE);

        const dashboard = await browser.open('/admin');

        assertStatus(200, dashboard, 'the dashboard');
        assert(dashboard.html.includes('<h1>Admin Panel</h1>'), 'the dashboard has no heading');
        assert(dashboard.html.includes(administrator.emailAddress), 'the panel\'s header doesn\'t name the account');
    });

    it('shows a signed-in user the style guide', async () => {
        const page = await browser.open('/admin/style-guide');

        assertStatus(200, page, 'the style guide');
        assert(page.html.includes('<title>Introduction | Style Guide</title>'), 'the style guide has no title');
        assert(
            page.html.includes('aria-current="page" href="/admin/style-guide"'),
            'the style guide\'s menu doesn\'t mark the page',
        );
    });

    function assertRefused(page, { password }) {
        assertStatus(200, page, 'a refused sign-in');
        assert(page.html.includes('Invalid email or password.'), 'the page doesn\'t say the sign-in was refused');
        assert(!page.html.includes(password), 'the page repeats the password');
        assert(page.html.includes(`action="${ LOGIN_PATHNAME }"`), 'the page has no sign-in form to try again');
        assert(!browser.cookies.get(ADMIN_SESSION_COOKIE), 'a refused sign-in set a session cookie');

        assertCsrfCookie(browser.cookies);
        assertCsrfToken(readCsrfToken(page.html), browser.cookies);
    }
});
