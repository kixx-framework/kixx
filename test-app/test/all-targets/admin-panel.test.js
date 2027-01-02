/**
 * The admin plugin is alive on the target, as a signed-out visitor sees it:
 * the sign-in form, and the Admin Panel behind it, with the page another
 * plugin adds to the panel (ADM-1). Nothing here signs in, so it needs no
 * administrator.
 */
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { getBaseUrl } from '../test-helpers/target.js';
import { ensurePublished } from '../test-helpers/publish.js';


const LOGIN_PATHNAME = '/login/admin/new';

// The page the integration-probe plugin adds to the panel.
const CONTRIBUTED_PATHNAME = '/admin/integration-probe';


describe('admin panel, signed out', ({ before, it }) => {
    before(async () => {
        await ensurePublished();
    });

    it('shows the sign-in form, with a CSRF field', async () => {
        const response = await get(LOGIN_PATHNAME);
        const text = await response.text();

        assertEqual(200, response.status);
        assertEqual('text/html; charset=utf-8', response.headers.get('content-type'));

        // The messages don't show the page: it holds a token.
        assert(/<form [^>]*action="\/login\/admin\/new"/.test(text), 'the page has no sign-in form');
        assert(/<input type="hidden" name="csrf_token" value="[^"]+">/.test(text), 'the sign-in form has no CSRF field');
    });

    it('sends a request for the panel to the sign-in form', async () => {
        await assertRedirectsToLogin('/admin');
    });

    it('sends a request for a page another plugin adds to the sign-in form (ADM-1)', async () => {
        await assertRedirectsToLogin(CONTRIBUTED_PATHNAME);
    });
});


async function assertRedirectsToLogin(pathname) {
    const response = await get(pathname);

    await response.arrayBuffer();

    assertEqual(303, response.status);
    assertEqual(`${ getBaseUrl() }${ LOGIN_PATHNAME }`, new URL(response.headers.get('location'), `${ getBaseUrl() }/`).href);
}

function get(pathname) {
    return fetch(`${ getBaseUrl() }${ pathname }`, { redirect: 'manual' });
}
