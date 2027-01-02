/**
 * The life of an invite (ADM-6): created in the panel, its link shown once,
 * redeemed once for an account, or revoked before anyone uses it.
 *
 * The one failure counted here is a sign-up with a spent invite: one of the
 * ten an address may have, and the next sign-up clears it. No test opens an
 * invite that never existed: three of those lock an address out of every
 * sign-up for an hour.
 */
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import {
    LOGIN_PATHNAME,
    SIGNUP_PATHNAME,
    assertRedirect,
    assertStatus,
    createAdminBrowser,
} from '../test-helpers/admin-browser.js';
import { ADMIN_SESSION_COOKIE, CSRF_COOKIE, assertClearsCookie, assertSessionCookie } from '../test-helpers/admin-cookies.js';
import {
    INVITES_PATHNAME,
    PANEL_PATHNAME,
    REVOKE_PATHNAME,
    createInvite,
    getFirstAdministrator,
    listInviteIds,
    makeCredentials,
    signIn,
    signUp,
} from '../test-helpers/admin-workflows.js';
import { readCsrfToken, readInputById, readInputValues } from '../test-helpers/html.js';
import { ensurePublished } from '../test-helpers/publish.js';


describe('admin invites', ({ before, describe }) => {
    let administrator;

    before(async () => {
        await ensurePublished();
        administrator = await getFirstAdministrator();
    });

    describe('a redeemed invite', ({ before, it }) => {
        const credentials = makeCredentials();
        let invite;
        let visitor;

        before(async () => {
            invite = await createInvite(administrator);
            visitor = createAdminBrowser();
        });

        it('has its link shown once', async () => {
            // The page that created it shows the link, or createInvite() fails.
            const list = await administrator.open(INVITES_PATHNAME);

            assertStatus(200, list, 'the invites page');
            assert(listInviteIds(list.html).includes(invite.id), 'the invites page doesn\'t list the new invite');
            assert(readInputById(list.html, 'new-invite-url') === null, 'the invites page shows the link again');
            assert(!list.html.includes(readToken(invite)), 'the invites page holds the invite itself');
        });

        it('makes an account, signed in', async () => {
            const signedUp = await signUp(visitor, invite.signupPath, credentials);

            assertRedirect(PANEL_PATHNAME, signedUp, 'signing up');
            assertSessionCookie(visitor.cookies);
            assertClearsCookie(signedUp.response, CSRF_COOKIE);

            const dashboard = await visitor.open('/admin');

            assertStatus(200, dashboard, 'the dashboard');
            assert(dashboard.html.includes(credentials.emailAddress), 'the panel\'s header doesn\'t name the new account');
        });

        it('makes an account that can sign in again', async () => {
            const browser = createAdminBrowser();

            assertRedirect(PANEL_PATHNAME, await signIn(browser, credentials), 'signing in');
            assertStatus(200, await browser.open('/admin'), 'the dashboard');
        });

        it('opens no second sign-up form, and can\'t be revoked', async () => {
            assertInvalid(await createAdminBrowser().open(invite.signupPath), 'a spent invite\'s link');

            const list = await administrator.open(INVITES_PATHNAME);

            assert(!listInviteIds(list.html).includes(invite.id), 'the invites page offers to revoke a spent invite');
        });

        it('makes no second account', async () => {
            const browser = createAdminBrowser();

            // The sign-in form's token is good for any form.
            const form = await browser.open(LOGIN_PATHNAME);
            const { emailAddress, password } = makeCredentials();

            const page = await browser.post(SIGNUP_PATHNAME, {
                csrf_token: readCsrfToken(form.html),
                invite_token: readToken(invite),
                email_address: emailAddress,
                password,
            });

            assertInvalid(page, 'signing up with a spent invite');
            assert(!browser.cookies.get(ADMIN_SESSION_COOKIE), 'a spent invite set a session cookie');
        });
    });

    describe('a revoked invite', ({ before, it }) => {
        let invite;

        before(async () => {
            invite = await createInvite(administrator);
        });

        it('is one row of the list, with one form to revoke it', async () => {
            const list = await administrator.open(INVITES_PATHNAME);
            const rows = list.html.split('<tr>').filter((row) => row.includes(`action="${ REVOKE_PATHNAME }"`));

            assert(rows.length > 0, 'no row has a form to revoke its invite');

            for (const row of rows) {
                assertEqual(1, listInviteIds(row).length, 'invite_id fields in a row');
            }

            const ids = rows.flatMap(listInviteIds);

            assertEqual(ids.length, new Set(ids).size, 'invites that are in one row');
            assertEqual(1, ids.filter((id) => id === invite.id).length, 'rows of the new invite');
        });

        it('leaves the list, and its link stops working', async () => {
            const list = await administrator.open(INVITES_PATHNAME);
            const revoked = await administrator.post(REVOKE_PATHNAME, {
                csrf_token: readCsrfToken(list.html),
                invite_id: invite.id,
            });

            assertRedirect(INVITES_PATHNAME, revoked, 'revoking an invite');

            const after = await administrator.open(INVITES_PATHNAME);

            assert(!listInviteIds(after.html).includes(invite.id), 'the invites page still offers to revoke the invite');
            assertInvalid(await createAdminBrowser().open(invite.signupPath), 'a revoked invite\'s link');
        });
    });
});


function readToken({ signupPath }) {
    return new URLSearchParams(signupPath.split('?')[1]).get('invite');
}

function assertInvalid(page, name) {
    assertStatus(200, page, name);
    assert(page.html.includes('Invalid invite'), `${ name }: the page doesn't say the invite is invalid`);
    assertEqual(0, readInputValues(page.html, 'invite_token').length, `${ name }: sign-up forms`);
}
