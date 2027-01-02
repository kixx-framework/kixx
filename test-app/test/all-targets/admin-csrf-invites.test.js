/**
 * Creating and revoking an invite need a valid CSRF token. A post without one
 * changes nothing, and gets a fresh form.
 */
import { describe } from 'kixx-test';
import { assert } from 'kixx-assert';
import { assertRedirect, assertStatus } from '../test-helpers/admin-browser.js';
import {
    ADMIN_SESSION_COOKIE,
    CSRF_COOKIE,
    assertCsrfCookie,
    assertCsrfToken,
} from '../test-helpers/admin-cookies.js';
import {
    INVITES_PATHNAME,
    REVOKE_PATHNAME,
    createInvite,
    getFirstAdministrator,
    listInviteIds,
} from '../test-helpers/admin-workflows.js';
import { readCsrfToken, readInputById } from '../test-helpers/html.js';
import { ensurePublished } from '../test-helpers/publish.js';


const REFUSED_MESSAGE = 'That form couldn&rsquo;t be verified';


describe('admin invites without a CSRF token', ({ before, it }) => {
    let browser;

    before(async () => {
        await ensurePublished();
        browser = await getFirstAdministrator();
    });

    it('creates none with no token, or a malformed one', async () => {
        await assertCreatesNone({});
        await assertCreatesNone({ csrf_token: 'not-a-token' });
    });

    it('creates none with a token whose signature was changed', async () => {
        const [ payload, signature ] = (await openToken()).split('.');

        // The first character: the last one holds bits that decoding drops.
        const changed = `${ signature.startsWith('A') ? 'B' : 'A' }${ signature.slice(1) }`;

        await assertCreatesNone({ csrf_token: `${ payload }.${ changed }` });
    });

    it('creates none with a good token and no CSRF cookie', async () => {
        await assertCreatesNone({ csrf_token: await openToken() }, { cookieNames: [ ADMIN_SESSION_COOKIE ] });
    });

    it('creates none with a token bound to another browser\'s CSRF cookie', async () => {
        const token = await openToken();
        const { value } = browser.cookies.get(CSRF_COOKIE);

        // A page opened without the cookie brings a new one.
        await openToken({ cookieNames: [ ADMIN_SESSION_COOKIE ] });
        assert(browser.cookies.get(CSRF_COOKIE).value !== value, 'the browser still has its first CSRF cookie');

        await assertCreatesNone({ csrf_token: token });
    });

    it('revokes none, and says so', async () => {
        const { id } = await createInvite(browser);
        const refusedPath = `${ INVITES_PATHNAME }?notice=form_expired`;

        assertRedirect(refusedPath, await browser.post(REVOKE_PATHNAME, { invite_id: id }), 'revoking with no token');

        const list = await browser.open(refusedPath);

        assertStatus(200, list, 'the invites page');
        assert(list.html.includes(REFUSED_MESSAGE), 'the invites page doesn\'t say the post was refused');
        assert(listInviteIds(list.html).includes(id), 'the invite was revoked');

        // So the run leaves no invite that works.
        const revoked = await browser.post(REVOKE_PATHNAME, { csrf_token: readCsrfToken(list.html), invite_id: id });

        assertRedirect(INVITES_PATHNAME, revoked, 'revoking an invite');
    });

    async function openToken(init) {
        const page = await browser.open(INVITES_PATHNAME, init);

        assertStatus(200, page, 'the invites page');

        return readCsrfToken(page.html);
    }

    async function assertCreatesNone(fields, init) {
        const before = listInviteIds((await browser.open(INVITES_PATHNAME)).html);
        const page = await browser.post(INVITES_PATHNAME, { ...fields, role_id: 'developer' }, init);

        assertStatus(403, page, 'creating an invite with no valid token');
        assert(page.html.includes(REFUSED_MESSAGE), 'the page doesn\'t say the post was refused');
        assert(!page.html.includes('InvalidCsrfTokenError'), 'the page shows the error\'s code');
        assert(readInputById(page.html, 'new-invite-url') === null, 'the page shows a new invite\'s link');
        assertCsrfCookie(browser.cookies);
        assertCsrfToken(readCsrfToken(page.html), browser.cookies);

        const after = listInviteIds((await browser.open(INVITES_PATHNAME)).html);

        assert(before.join() === after.join(), 'the list of invites changed');
    }
});
