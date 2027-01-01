/**
 * The Admin Panel shows each user the pages their role may open (ADM-14), a
 * page another plugin adds among them (ADM-1). Hiding a link protects
 * nothing, so the pages themselves are opened too.
 */
import { describe } from 'kixx-test';
import { assert } from 'kixx-assert';
import { assertStatus } from '../test-helpers/admin-browser.js';
import { INVITES_PATHNAME, createAccount } from '../test-helpers/admin-workflows.js';
import { ensurePublished } from '../test-helpers/publish.js';
import { getTarget } from '../test-helpers/target.js';


const STYLE_GUIDE = { label: 'Style Guide', pathname: '/admin/style-guide' };
const USER_INVITES = { label: 'User Invites', pathname: INVITES_PATHNAME };

// The integration-probe plugin's. Its manifest grants it to a developer.
const PROBE = { label: 'Integration probe', pathname: '/admin/integration-probe' };


describe('admin navigation', ({ before, it }) => {
    let developer;
    let editor;

    before(async () => {
        await ensurePublished();
    });

    // Hooks of their own: each has the time limit of one test.
    before(async () => {
        ({ browser: developer } = await createAccount('developer'));
    });

    before(async () => {
        ({ browser: editor } = await createAccount('editor'));
    });

    it('lists the invites and another plugin\'s page for a developer', async () => {
        const { html } = await openDashboard(developer);

        for (const link of [ STYLE_GUIDE, USER_INVITES, PROBE ]) {
            assert(isInNavigation(html, link), `the navigation has no ${ link.label }`);
            assert(hasCard(html, link), `the dashboard has no ${ link.label }`);
        }
    });

    it('lists neither for an editor, who is refused both pages', async () => {
        const { html } = await openDashboard(editor);

        assert(isInNavigation(html, STYLE_GUIDE), 'the navigation has no Style Guide');

        for (const link of [ USER_INVITES, PROBE ]) {
            assert(!isInNavigation(html, link), `the navigation shows ${ link.label }`);
            assert(!hasCard(html, link), `the dashboard shows ${ link.label }`);

            // eslint-disable-next-line no-await-in-loop
            assertStatus(403, await editor.open(link.pathname), link.label);
        }
    });

    it('opens another plugin\'s page in the panel, and marks its link', async () => {
        const page = await developer.open(PROBE.pathname);

        assertStatus(200, page, 'the integration probe\'s page');
        assert(page.html.includes('<title>Integration probe | Admin</title>'), 'the page isn\'t in the panel\'s template');
        assert(page.html.includes(`aria-current="page" href="${ PROBE.pathname }"`), 'the navigation doesn\'t mark the page');

        // Only the page's own handler knows this.
        const [ , adapter ] = page.html.match(/<code id="integration-probe-target">(node|cloudflare)<\/code>/) ?? [];

        assert(adapter, 'the plugin\'s own handler didn\'t run');
        assert(getTarget() === null || (adapter === 'cloudflare') === (getTarget() === 'cloudflare'), 'the page names another adapter');
    });
});


async function openDashboard(browser) {
    const page = await browser.open('/admin');

    assertStatus(200, page, 'the dashboard');

    return page;
}

function isInNavigation(html, { label, pathname }) {
    return html.includes(`<a class="admin-nav__link" href="${ pathname }">${ label }</a>`);
}

function hasCard(html, { label, pathname }) {
    return html.includes(`<a href="${ pathname }">Open ${ label }</a>`);
}
