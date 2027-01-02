/**
 * What the tests of the Admin Panel do again and again: sign in, create an
 * invite, and sign up from it.
 *
 * Each account a test makes is its own, with a random address, and stays on
 * the target. Passwords, invites, and sessions are secrets: no error here
 * holds one.
 */
import { assert, isNonEmptyString } from 'kixx-assert';
import {
    LOGIN_PATHNAME,
    SIGNUP_PATHNAME,
    assertRedirect,
    assertStatus,
    createAdminBrowser,
} from './admin-browser.js';
import { ADMIN_SESSION_COOKIE } from './admin-cookies.js';
import { readCsrfToken, readInputById, readInputValues } from './html.js';
import { getAdministrator } from './target.js';


export const PANEL_PATHNAME = '/admin/';
export const INVITES_PATHNAME = '/admin/invites';
export const REVOKE_PATHNAME = '/admin/invites/revoke';

let firstAdministrator = null;


/**
 * Returns a browser signed in as the target's first administrator. The run
 * signs in once, and every test file shares the session, so never sign it out.
 * When the sign-in fails it isn't tried again: a wrong password then counts
 * once against the address the suite runs from.
 * @returns {Promise<import('./admin-browser.js').AdminBrowser>}
 */
export function getFirstAdministrator() {
    firstAdministrator ??= openSession();

    return firstAdministrator;

    async function openSession() {
        const browser = createAdminBrowser();

        assertRedirect(PANEL_PATHNAME, await signIn(browser, getAdministrator()), 'the first administrator\'s sign-in');

        return browser;
    }
}

/**
 * Makes up an account: a random address and a random password.
 * @returns {{ emailAddress: string, password: string }}
 */
export function makeCredentials() {
    return {
        emailAddress: `${ crypto.randomUUID() }@kixx-test.example`,
        password: crypto.randomUUID(),
    };
}

/**
 * Opens the sign-in form and submits it.
 * @param {import('./admin-browser.js').AdminBrowser} browser
 * @param {{ emailAddress: string, password: string }} credentials
 * @returns {Promise<import('./admin-browser.js').AdminPage>} Whatever the target answered.
 */
export async function signIn(browser, { emailAddress, password }) {
    const form = await browser.open(LOGIN_PATHNAME);

    assertStatus(200, form, 'the sign-in form');

    return await browser.post(LOGIN_PATHNAME, {
        csrf_token: readCsrfToken(form.html),
        email_address: emailAddress,
        password,
    });
}

/**
 * Creates an invite through the panel's form.
 * @param {import('./admin-browser.js').AdminBrowser} browser - Signed in, with a role that may invite.
 * @param {string} [roleId]
 * @returns {Promise<{ id: string, signupPath: string, page: import('./admin-browser.js').AdminPage }>}
 *   The invite's id, the path and query of its link, and the page that showed it. The path holds the invite.
 */
export async function createInvite(browser, roleId = 'developer') {
    const list = await browser.open(INVITES_PATHNAME);

    assertStatus(200, list, 'the invites page');

    const page = await browser.post(INVITES_PATHNAME, { csrf_token: readCsrfToken(list.html), role_id: roleId });

    assertStatus(200, page, 'creating an invite');

    const link = readInputById(page.html, 'new-invite-url');

    assert(URL.canParse(link), 'the page that created an invite shows no link to it');

    const { pathname, search } = new URL(link);

    assert(pathname === SIGNUP_PATHNAME, 'the invite\'s link doesn\'t lead to the sign-up page');

    const earlierIds = listInviteIds(list.html);
    const id = listInviteIds(page.html).find((candidate) => !earlierIds.includes(candidate));

    assert(isNonEmptyString(id), 'the page that created an invite doesn\'t list it');

    return { id, signupPath: `${ pathname }${ search }`, page };
}

/**
 * Lists the invites a page of the invites list can revoke, newest first.
 * @param {string} html
 * @returns {string[]} Their ids.
 */
export function listInviteIds(html) {
    return readInputValues(html, 'invite_id');
}

/**
 * Opens an invite's link and submits the sign-up form.
 * @param {import('./admin-browser.js').AdminBrowser} browser
 * @param {string} signupPath - From createInvite().
 * @param {{ emailAddress: string, password: string }} credentials
 * @returns {Promise<import('./admin-browser.js').AdminPage>} Whatever the target answered.
 */
export async function signUp(browser, signupPath, { emailAddress, password }) {
    const form = await browser.open(signupPath);

    assertStatus(200, form, 'the sign-up form');

    const [ inviteToken ] = readInputValues(form.html, 'invite_token');

    assert(isNonEmptyString(inviteToken), 'the sign-up form has no invite field');

    return await browser.post(SIGNUP_PATHNAME, {
        csrf_token: readCsrfToken(form.html),
        invite_token: inviteToken,
        email_address: emailAddress,
        password,
    });
}

/**
 * Invites and signs up a new administrator.
 * @param {string} roleId - `developer`, `admin`, or `editor`.
 * @param {import('./admin-browser.js').AdminBrowser} [inviter] - The first administrator by default.
 * @param {import('./admin-browser.js').AdminBrowser} [browser] - The new account's. A new one by default.
 * @returns {Promise<{ browser: import('./admin-browser.js').AdminBrowser, emailAddress: string }>} Signed in.
 */
export async function createAccount(roleId, inviter, browser = createAdminBrowser()) {
    const { signupPath } = await createInvite(inviter ?? await getFirstAdministrator(), roleId);
    const credentials = makeCredentials();

    assertRedirect(PANEL_PATHNAME, await signUp(browser, signupPath, credentials), 'signing up');
    assert(browser.cookies.get(ADMIN_SESSION_COOKIE), 'signing up set no session cookie');

    return { browser, emailAddress: credentials.emailAddress };
}
