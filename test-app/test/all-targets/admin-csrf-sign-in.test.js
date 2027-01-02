/**
 * The sign-in and sign-up forms refuse a post without a valid CSRF token, and
 * change nothing: the same form, and the same invite, still work after it.
 * A refused token isn't a failure the rate limits count.
 */
import { describe } from 'kixx-test';
import { assert } from 'kixx-assert';
import {
    LOGIN_PATHNAME,
    SIGNUP_PATHNAME,
    assertRedirect,
    assertStatus,
    createAdminBrowser,
} from '../test-helpers/admin-browser.js';
import { ADMIN_SESSION_COOKIE } from '../test-helpers/admin-cookies.js';
import {
    PANEL_PATHNAME,
    createInvite,
    getFirstAdministrator,
    makeCredentials,
} from '../test-helpers/admin-workflows.js';
import { readCsrfToken, readInputValues } from '../test-helpers/html.js';
import { ensurePublished } from '../test-helpers/publish.js';
import { getAdministrator } from '../test-helpers/target.js';


describe('admin sign-in and sign-up without a CSRF token', ({ before, it }) => {
    before(async () => {
        await ensurePublished();
    });

    it('refuses a sign-in, then accepts the same form with its token', async () => {
        const browser = createAdminBrowser();
        const form = await browser.open(LOGIN_PATHNAME);
        const { emailAddress, password } = getAdministrator();

        await submitWithAndWithoutToken(browser, form, LOGIN_PATHNAME, { email_address: emailAddress, password });
    });

    it('refuses a sign-up, then accepts the same form and invite with its token', async () => {
        const { signupPath } = await createInvite(await getFirstAdministrator());
        const browser = createAdminBrowser();
        const form = await browser.open(signupPath);
        const [ inviteToken ] = readInputValues(form.html, 'invite_token');
        const { emailAddress, password } = makeCredentials();

        assert(inviteToken, 'the sign-up form has no invite field');

        await submitWithAndWithoutToken(browser, form, SIGNUP_PATHNAME, {
            invite_token: inviteToken,
            email_address: emailAddress,
            password,
        });
    });
});


async function submitWithAndWithoutToken(browser, form, pathname, fields) {
    assertStatus(200, form, pathname);

    const token = readCsrfToken(form.html);

    for (const refused of [ fields, { ...fields, csrf_token: 'not-a-token' } ]) {
        // eslint-disable-next-line no-await-in-loop
        const page = await browser.post(pathname, refused);

        assertStatus(403, page, `${ pathname } with no valid token`);
        assert(page.html.includes('Access denied'), `${ pathname }: the page doesn't say the post was refused`);
        assert(!browser.cookies.get(ADMIN_SESSION_COOKIE), `${ pathname }: a refused post set a session cookie`);
    }

    assertRedirect(PANEL_PATHNAME, await browser.post(pathname, { ...fields, csrf_token: token }), pathname);
    assert(browser.cookies.get(ADMIN_SESSION_COOKIE), `${ pathname } set no session cookie`);
}
