import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';

import HyperviewPageHandler from '../../../kixx/hyperview/hyperview-page-handler.js';
import ServerResponse from '../../../kixx/http-router/server-response.js';
import { flattenRoutes } from '../../../kixx/http-router/virtual-host.js';
import { authorize } from '../../../plugins/admin/mod.js';
import { createAdminInvite } from '../../../plugins/admin/lib/transaction-scripts/admin-invites/create-admin-invite.js';
import { MALFORMED_IDS, UNKNOWN_ID, expireInvite } from './helpers/admin-context.js';
import { listChildTags } from './helpers/admin-content.js';
import { readAdminManifest } from './helpers/admin-manifest.js';
import {
    LOGIN_PATH,
    PANEL_PATH,
    SIGNUP_PATH,
    describeLogged,
    loadPanelRoutes,
    readHiddenField,
    useAdminSite,
} from './helpers/admin-site.js';


const BOOTSTRAP_TOKEN = 'the-bootstrap-token-of-this-test';
const WITH_BOOTSTRAP = { env: { ADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN } };

const PASSWORD = 'a-password-of-this-test';
const SESSION_COOKIE = 'kixx_admin_session';

const INVITES_PATH = '/admin/invites';
const REVOKE_PATH = '/admin/invites/revoke';

// What the project skeleton puts last, with the JSON representation a
// developer can turn on. It serves any published page to anyone.
const SITE_ROUTES = [ {
    pattern: '*',
    name: 'catch-all',
    targets: [ {
        name: 'serve-content',
        methods: [ 'GET', 'HEAD' ],
        requestHandlers: [
            (_context, _request, response) => response.setHeader('x-served-by', 'catch-all'),
            HyperviewPageHandler({ baseTemplateId: 'default.html', allowJsonResponse: true }),
        ],
    } ],
} ];

// A panel page as another plugin adds one: a route, a navigation item, and a
// grant, all for the same decision.
const REPORTS_DECISION = { action: 'urn:kixx:list', resource: 'urn:visits:reports' };

const CONTRIBUTION = {
    panelRoutes: [ {
        pattern: '/reports',
        name: 'reports',
        targets: [ {
            name: 'render-reports',
            methods: [ 'GET' ],
            requestHandlers: [
                authorize([ REPORTS_DECISION ]),
                // Answers with what the shell's middleware gave it.
                (context, _request, response) => response.respondWithJSON(200, {
                    user: context.user.emailAddress,
                    nav: response.props.adminNav,
                    account: response.props.adminAccount,
                }),
            ],
        } ],
    } ],
    navigation: [ {
        owner: 'visits',
        group: 'content',
        label: 'Reports',
        description: 'Read the visits reports.',
        path: '/reports',
        permission: REPORTS_DECISION,
    } ],
    permissions: [ { owner: 'visits', role: 'developer', grants: [ REPORTS_DECISION ] } ],
};


// Signs up an administrator with a role, in a browser of their own.
async function signInAs(site, roleId) {
    const browser = site.openBrowser();
    const { token } = roleId === 'root-admin'
        ? { token: BOOTSTRAP_TOKEN }
        : await createAdminInvite(site.context, { createdBy: 'an-admin-id', roleId });

    const response = await browser.submit(
        `${ SIGNUP_PATH }?invite=${ token }`,
        { invite_token: token, email_address: `${ roleId }@example.com`, password: PASSWORD },
        { to: SIGNUP_PATH },
    );

    assertEqual(303, response.status);
    assertEqual(PANEL_PATH, response.location);

    return browser;
}

// Creates an invite with the page's form.
function createInvite(browser, fields) {
    return browser.submit(INVITES_PATH, { role_id: 'developer', ...fields });
}

// The link of a new invite, or null when the page shows none.
function readInviteUrl(html) {
    const value = html.match(/id="new-invite-url" type="text" value="([^"]*)"/)?.[1];

    return value ? value.replaceAll('&#x3D;', '=').replaceAll('&#x2F;', '/') : null;
}

function readNav(html) {
    return html.slice(html.indexOf('<nav class="admin-nav"'), html.indexOf('</nav>'));
}

function readNavLabels(html) {
    return Array.from(readNav(html).matchAll(/<a class="admin-nav__link"[^>]*>([^<]*)</g), (match) => match[1]).join();
}

function readCurrentLabels(html) {
    return Array.from(readNav(html).matchAll(/aria-current="page"[^>]*>([^<]*)</g), (match) => match[1]).join();
}

function readCardLabels(html) {
    return Array.from(html.matchAll(/<h2>([^<]*)<\/h2>/g), (match) => match[1]).join();
}

// Sorted, because the page can list invites of the same millisecond in any order.
function readStatuses(html) {
    return Array.from(html.matchAll(/class="status-badge[^"]*">([^<]*)</g), (match) => match[1]).sort().join();
}


describe('Admin panel routes', ({ describe: group }) => {

    group('the route table', ({ it }) => {
        it('declares the admin directory before the static-page fallback', async () => {
            const [ { routes } ] = await loadPanelRoutes();
            const directoryIndex = routes.findIndex((route) => route.pattern === '{.:suffix}{/}');
            const staticPagesIndex = routes.findIndex((route) => route.pattern === '*');
            const directory = routes[directoryIndex];

            assert(directoryIndex >= 0, 'expected an explicit admin-directory route');
            assert(directoryIndex < staticPagesIndex, 'expected the directory before static pages');
            assertEqual('admin-directory', directory.name);
            assertEqual(1, directory.targets.length);
            assertEqual('render-admin-directory', directory.targets[0].name);
            assertEqual('GET,HEAD', directory.targets[0].methods.join(','));
        });

        it('renders the directory with the admin shell', async () => {
            const [ { routes } ] = await loadPanelRoutes();
            const directory = routes.find((route) => route.pattern === '{.:suffix}{/}');
            const render = directory.targets[0].requestHandlers[0];
            const calls = [];
            const context = {
                getService(name) {
                    assertEqual('HyperviewService', name);
                    return {
                        async renderPage(_context, options) {
                            calls.push(options);
                            return { type: 'hypertext', hypertext: '<main>Admin Panel</main>' };
                        },
                    };
                },
            };
            const request = {
                headers: new Headers(),
                url: new URL('https://www.example.com/admin'),
            };
            const response = new ServerResponse();

            await render(context, request, response);

            assertEqual(1, calls.length);
            assertEqual('admin.html', calls[0].baseTemplateId);
            assertEqual(false, calls[0].usePageCache);
        });

        it('gives each target the name a redirect or a form looks up, and the fallback comes last', async () => {
            const names = flattenRoutes(await loadPanelRoutes()).flatMap((route) => {
                return route.targets.map((target) => `${ target.methods.join() } ${ route.pattern } ${ route.name }/${ target.name }`);
            });

            assertEqual([
                'GET,HEAD /admin{.:suffix}{/} admin-panel/admin-directory/render-admin-directory',
                'GET,HEAD /admin/style-guide{.:suffix} admin-panel/style-guide/render-style-guide-page',
                'POST /admin/invites/revoke admin-panel/invites-revoke/revoke',
                'GET,HEAD /admin/invites{.:suffix} admin-panel/invites/render-invite-list',
                'POST /admin/invites{.:suffix} admin-panel/invites/create-invite',
                'GET,HEAD /admin{/*path} admin-panel/static-pages/render-static-page',
            ].join('\n'), names.join('\n'));
        });

        it('shows User Invites to exactly the users its page lets in (ADM-14)', async () => {
            const [ { routes } ] = await loadPanelRoutes();
            const { permission } = readAdminManifest().adminPanel.navigation.find(({ path }) => path === '/invites');
            const list = routes.find(({ name }) => name === 'invites').targets
                .find(({ name }) => name === 'render-invite-list');
            const { decisions } = list.requestHandlers[0];

            assertEqual(1, decisions.length);
            assertEqual(permission.action, decisions[0].action);
            assertEqual(permission.resource, decisions[0].resource);
        });
    });

    group('the sign-in check', ({ it }) => {
        it('sends a signed-out visitor to the sign-in page, and a signed-in one to the dashboard (ADM-1)', async () => {
            await useAdminSite(async (site) => {
                const visitor = await site.openBrowser().get('/admin');

                assertEqual(303, visitor.status);
                assertEqual(LOGIN_PATH, visitor.location);
                assertEqual('', visitor.html);

                // A real sign-up, then the page its redirect names.
                const browser = await signInAs(site, 'root-admin');
                const panel = await browser.get(PANEL_PATH);

                assertEqual(200, panel.status);
                assertMatches('<title>Admin Panel | Admin</title>', panel.html);
                assertMatches('root-admin@example.com', panel.html);
                assertEqual(
                    '<nav class="admin-nav" aria-label="Admin sections">,<main class="admin-main">',
                    listChildTags(panel.html, '<div class="admin-layout with-sidebar">').join(),
                );
                assertMatches('no-store', panel.headers.get('cache-control'));
                assertEqual(0, site.errors.filter(({ expected }) => !expected).length);
            }, WITH_BOOTSTRAP);
        });

        it('covers every spelling of a path under /admin, whatever catch-all the project has', async () => {
            await useAdminSite(async (site) => {
                for (const path of [
                    '/admin',
                    '/admin/',
                    '/ADMIN',
                    '/Admin/Invites',
                    '/admin/invites/',
                    '/admin//',
                    '/admin//invites',
                    '/./admin',
                    '/x/../admin',
                    '/%2e/admin/errors',
                    '/admin\\invites',
                    '/admin?x=1',
                    '/admin/style-guide',
                    '/admin/errors',
                    '/admin/no-such-page',
                ]) {
                    for (const method of [ 'GET', 'HEAD' ]) {
                        const response = await site.send(path, { method });

                        assertEqual(303, response.status, `${ method } ${ path }`);
                        assertEqual(LOGIN_PATH, response.headers.get('location'), `${ method } ${ path }`);
                        assertEqual(null, response.headers.get('x-served-by'), `${ method } ${ path }`);
                    }
                }

                // A JSON request gets the error, and not a redirect to a page.
                for (const path of [ '/admin.json', '/Admin.JSON', '/admin/invites.json', '/admin/index.json', '/admin/style-guide.json', '/admin/errors.JSON' ]) {
                    const response = await site.send(path);

                    assertEqual(401, response.status, path);
                    assertMatches('application/vnd.api+json', response.headers.get('content-type'));
                    assertEqual(null, response.headers.get('x-served-by'), path);
                }

                // Neither a page nor a route.
                for (const path of [ '/%61dmin', '/admin%2Finvites', '/admin%20', '/admin%00', '/admin;x' ]) {
                    assertEqual(404, (await site.send(path)).status, path);
                }

                for (const path of [ INVITES_PATH, REVOKE_PATH ]) {
                    const response = await site.send(path, { method: 'POST', body: new FormData() });

                    assertEqual(303, response.status, path);
                    assertEqual(LOGIN_PATH, response.headers.get('location'), path);
                }
            }, { ...WITH_BOOTSTRAP, siteRoutes: SITE_ROUTES });
        });

        it('checks the permission for invites at every path that shows them, with JSON responses on', async () => {
            await useAdminSite(async (site) => {
                const editor = await signInAs(site, 'editor');
                const admin = await signInAs(site, 'admin');

                for (const path of [ INVITES_PATH, '/admin/invites/', '/Admin/Invites', '/admin/invites.json', '/admin/Invites.JSON' ]) {
                    assertEqual(403, (await editor.get(path)).status, path);
                    assertEqual(200, (await admin.get(path)).status, path);
                }
            }, { allowJsonResponse: true });
        });

        it('serves every page of the style guide to any signed-in user, and to nobody else', async () => {
            await useAdminSite(async (site) => {
                const editor = await signInAs(site, 'editor');
                const { html } = await editor.get('/admin/style-guide');
                const pathnames = Array.from(html.matchAll(/href="(\/admin\/style-guide[^"]*)">/g), ([ , pathname ]) => pathname);
                const pages = new Set(pathnames);

                assertEqual(13, pages.size);

                for (const pathname of pages) {
                    const page = await editor.get(pathname);

                    assertEqual(200, page.status, pathname);
                    assertMatches(`<a class="admin-nav__link" aria-current="page" href="${ pathname }">`, page.html);
                    assertMatches('editor@example.com', page.html);

                    assertEqual(303, (await site.send(pathname)).status, pathname);
                }
            });
        });

        // Routes match a pathname as it was sent, so these reach the project's
        // catch-all. Hyperview has no page at one of them.
        it('is not served by a catch-all at a path with an empty segment, signed in or not', async () => {
            await useAdminSite(async (site) => {
                const browser = await signInAs(site, 'root-admin');

                for (const path of [ '//admin', '///admin/invites', '//admin/', '//admin/invites.json', '/\\admin', '//admin.json' ]) {
                    // A URL's own rules would read "//admin" as a host.
                    const url = `https://www.example.com${ path }`;

                    for (const client of [ browser, site.openBrowser() ]) {
                        const { status, html } = await client.get(url);

                        assertEqual(404, status, path);
                        assertFalsy(html.includes('<main'), path);
                    }
                }
            }, { ...WITH_BOOTSTRAP, siteRoutes: SITE_ROUTES });
        });

        it('answers 404 in the panel for a path with an empty segment under /admin', async () => {
            await useAdminSite(async (site) => {
                const browser = await signInAs(site, 'root-admin');

                for (const path of [ '/admin//invites', '/admin//' ]) {
                    const { status, html } = await browser.get(path);

                    assertEqual(404, status, path);
                    assertMatches('<nav class="admin-nav"', html);
                }
            }, WITH_BOOTSTRAP);
        });

        it('clears a cookie that names no session, and never looks a malformed one up', async () => {
            await useAdminSite(async (site) => {
                for (const id of [ UNKNOWN_ID, 'not-a-session-id', '..' ]) {
                    const browser = site.openBrowser();
                    browser.cookies.set(SESSION_COOKIE, id);

                    const response = await browser.get('/admin');

                    assertEqual(303, response.status);
                    assertEqual(LOGIN_PATH, response.location);
                    assertEqual(false, browser.cookies.has(SESSION_COOKIE));
                }

                assert(site.errors.every(({ expected }) => expected));
            });
        });

        it('ends with the session', async () => {
            await useAdminSite(async (site) => {
                const browser = await signInAs(site, 'root-admin');
                const session = browser.cookies.get(SESSION_COOKIE);

                // The sign-out form the panel's own header holds.
                const signedOut = await browser.submit('/admin', {}, { to: '/logout/admin' });
                assertEqual(303, signedOut.status);

                browser.cookies.set(SESSION_COOKIE, session);
                assertEqual(LOGIN_PATH, (await browser.get('/admin')).location);
            }, WITH_BOOTSTRAP);
        });
    });

    group('the navigation and the dashboard', ({ it }) => {
        it('list what the user\'s grants allow, and nothing else (ADM-14)', async () => {
            await useAdminSite(async (site) => {
                for (const [ roleId, items ] of [
                    [ 'root-admin', 'Style Guide,User Invites' ],
                    [ 'developer', 'Style Guide,User Invites' ],
                    [ 'admin', 'Style Guide,User Invites' ],
                    [ 'editor', 'Style Guide' ],
                ]) {
                    const browser = await signInAs(site, roleId);
                    const { html } = await browser.get('/admin');

                    assertEqual(`View site,Admin panel,${ items }`, readNavLabels(html), roleId);
                    assertEqual(items, readCardLabels(html), roleId);
                    assertEqual('Admin panel', readCurrentLabels(html));
                }
            }, WITH_BOOTSTRAP);
        });

        it('are in a page the panel answers an error with, and a POST renders', async () => {
            await useAdminSite(async (site) => {
                const browser = await signInAs(site, 'developer');

                for (const path of [ '/admin/publishing', '/admin/publishing/releases', '/admin/no-such-page' ]) {
                    const missing = await browser.get(path);

                    assertEqual(404, missing.status);
                    assertMatches('Go to the <a href="/admin">Admin Panel start page</a>', missing.html);
                    assertEqual('View site,Admin panel,Style Guide,User Invites', readNavLabels(missing.html));
                    assertEqual('', readCurrentLabels(missing.html));
                }

                const created = await createInvite(browser);
                assertEqual('View site,Admin panel,Style Guide,User Invites', readNavLabels(created.html));
                assertEqual('User Invites', readCurrentLabels(created.html));
            });
        });
    });

    group('a page another plugin adds', ({ it }) => {
        it('is behind the sign-in and the shell\'s middleware, ahead of the fallback (ADM-1)', async () => {
            await useAdminSite(async (site) => {
                const visitor = await site.openBrowser().get('/admin/reports');
                assertEqual(303, visitor.status);
                assertEqual(LOGIN_PATH, visitor.location);

                const browser = await signInAs(site, 'developer');
                const page = await browser.get('/admin/reports');
                assertEqual(200, page.status);

                const { user, nav, account } = JSON.parse(page.html);
                assertEqual('developer@example.com', user);
                assertEqual('developer@example.com', account.emailAddress);
                assertEqual('Content,Reference,Access', nav.groups.map(({ title }) => title).join());
                assertEqual('/admin/reports', nav.groups[0].items[0].href);
                assertEqual(true, nav.groups[0].items[0].current);
            }, CONTRIBUTION);
        });

        it('shows its link only to the role its grant names, and lets only that role in (ADM-14)', async () => {
            await useAdminSite(async (site) => {
                const developer = await signInAs(site, 'developer');
                const { html } = await developer.get('/admin');
                assertEqual('View site,Admin panel,Reports,Style Guide,User Invites', readNavLabels(html));
                assertEqual('Reports,Style Guide,User Invites', readCardLabels(html));

                const admin = await signInAs(site, 'admin');
                assertEqual('View site,Admin panel,Style Guide,User Invites', readNavLabels((await admin.get('/admin')).html));
                assertEqual(403, (await admin.get('/admin/reports')).status);
            }, CONTRIBUTION);
        });
    });

    group('the invites page', ({ it }) => {
        it('creates an invite that signs its holder up, and lists it with a control to revoke it (ADM-6)', async () => {
            await useAdminSite(async (site) => {
                const browser = await signInAs(site, 'root-admin');

                // The bootstrap token's own invite is in the list, already used.
                const before = await browser.get(INVITES_PATH);
                assertEqual(200, before.status);
                assertEqual('consumed', readStatuses(before.html));
                assertEqual(null, readInviteUrl(before.html));
                assertMatches('<option value="" disabled selected>Choose a role</option>', before.html);
                assertEqual(
                    'developer,admin,editor',
                    Array.from(before.html.matchAll(/<option value="([^"]+)"/g), (match) => match[1]).join(),
                );

                const created = await createInvite(browser);
                assertEqual(200, created.status);
                assertEqual('consumed,pending', readStatuses(created.html));

                const inviteUrl = new URL(readInviteUrl(created.html));
                assertEqual('https://www.example.com', inviteUrl.origin);
                assertEqual(SIGNUP_PATH, inviteUrl.pathname);

                const rows = created.html.match(/name="invite_id" value="[0-9a-f]{64}"/g);
                assertEqual(1, rows.length);
                assertEqual(1, created.html.match(/name="invite_id"/g).length);

                const token = inviteUrl.searchParams.get('invite');
                const invitee = site.openBrowser();
                const signedUp = await invitee.submit(
                    `${ inviteUrl.pathname }${ inviteUrl.search }`,
                    { invite_token: token, email_address: 'invitee@example.com', password: PASSWORD },
                    { to: SIGNUP_PATH },
                );
                assertEqual(303, signedUp.status);

                assertEqual('consumed,consumed', readStatuses((await browser.get(INVITES_PATH)).html));
            }, WITH_BOOTSTRAP);
        });

        // On the stores of both platforms, since each has log lines of its own.
        for (const useNodeStores of [ false, true ]) {
            it(`shows an invite's link once, and nowhere else, over the ${ useNodeStores ? 'Node.js' : 'Cloudflare' } stores (ADM-6)`, async () => {
                await useAdminSite(async (site) => {
                    const browser = await signInAs(site, 'root-admin');
                    const created = await createInvite(browser);
                    const token = new URL(readInviteUrl(created.html)).searchParams.get('invite');
                    const session = browser.cookies.get(SESSION_COOKIE);

                    assertEqual(2, created.html.split(token).length, 'in the page once');
                    assertMatches('no-store', created.headers.get('cache-control'));
                    assertEqual(null, created.location);

                    // Every other render, the one of the next invite included.
                    const responses = [ created ];
                    responses.push(await browser.get(INVITES_PATH));
                    responses.push(await browser.get(`${ INVITES_PATH }?notice=form_expired`));
                    responses.push(await browser.get('/admin'));
                    responses.push(await createInvite(browser, { role_id: '' }));
                    responses.push(await createInvite(browser, { csrf_token: 'forged' }));
                    responses.push(await createInvite(browser, { role_id: 'root-admin' }));
                    responses.push(await createInvite(browser));

                    const { html } = responses[1];
                    responses.push(await browser.submit(
                        INVITES_PATH,
                        { invite_id: readHiddenField(html, 'invite_id') },
                        { to: REVOKE_PATH },
                    ));
                    responses.push(await browser.post(REVOKE_PATH, {}));
                    responses.push(await browser.get('/admin/no-such-page'));

                    for (const { html: body, headers } of responses.slice(1)) {
                        assertFalsy(body.includes(token));
                        assertFalsy(describeLogged(Array.from(headers)).includes(token));
                    }

                    const logged = describeLogged([ site.entries, site.errors ]);
                    assertMatches('trace document-store-engine-scan', logged);
                    for (const secret of [ token, session, PASSWORD, BOOTSTRAP_TOKEN, '@example.com' ]) {
                        assertFalsy(logged.includes(secret), `logged at index ${ logged.indexOf(secret) }`);
                    }
                }, { ...WITH_BOOTSTRAP, useNodeStores });
            });
        }

        it('revokes an invite, which then signs nobody up (ADM-6)', async () => {
            await useAdminSite(async (site) => {
                const browser = await signInAs(site, 'root-admin');
                const created = await createInvite(browser);
                const inviteId = readHiddenField(created.html, 'invite_id');
                const revoke = () => browser.submit(INVITES_PATH, { invite_id: inviteId }, { to: REVOKE_PATH });

                const revoked = await revoke();
                assertEqual(303, revoked.status);
                assertEqual(INVITES_PATH, revoked.location);

                const { html } = await browser.get(INVITES_PATH);
                assertEqual('consumed,revoked', readStatuses(html));
                assertEqual(null, readHiddenField(html, 'invite_id'));

                const { pathname, search } = new URL(readInviteUrl(created.html));
                assertFalsy((await site.openBrowser().get(pathname + search)).html.includes('name="password"'));

                // A stale page.
                assertEqual(409, (await revoke()).status);
            }, WITH_BOOTSTRAP);
        });

        it('answers a malformed invite id like one that names no invite', async () => {
            await useAdminSite(async (site) => {
                const browser = await signInAs(site, 'root-admin');

                for (const inviteId of [ UNKNOWN_ID, ...MALFORMED_IDS.filter((id) => typeof id === 'string') ]) {
                    const response = await browser.submit(INVITES_PATH, { invite_id: inviteId }, { to: REVOKE_PATH });

                    assertEqual(404, response.status, JSON.stringify(inviteId));
                    assertMatches('Admin invite not found.', response.html);
                }

                // No id at all.
                assertEqual(404, (await browser.submit(INVITES_PATH, {}, { to: REVOKE_PATH })).status);
                assert(site.errors.every(({ expected }) => expected));
            }, WITH_BOOTSTRAP);
        });

        it('changes nothing without a valid CSRF token', async () => {
            await useAdminSite(async (site) => {
                const browser = await signInAs(site, 'root-admin');
                const created = await createInvite(browser);
                const inviteId = readHiddenField(created.html, 'invite_id');

                const refused = await createInvite(browser, { csrf_token: 'forged' });
                assertEqual(403, refused.status);
                assertEqual(null, readInviteUrl(refused.html));
                assertMatches('That form couldn&rsquo;t be verified', refused.html);
                assertEqual('consumed,pending', readStatuses(refused.html));

                const revoke = await browser.post(REVOKE_PATH, { csrf_token: 'forged', invite_id: inviteId });
                assertEqual(303, revoke.status);
                assertEqual(`${ INVITES_PATH }?notice=form_expired`, revoke.location);

                const notice = await browser.get(revoke.location);
                assertMatches('That form couldn&rsquo;t be verified', notice.html);
                assertEqual('consumed,pending', readStatuses(notice.html));

                // The notice is one of a fixed list.
                const other = await browser.get(`${ INVITES_PATH }?notice=<script>&notice=other`);
                assertEqual(200, other.status);
                assertFalsy(other.html.includes('role="alert"'));
            }, WITH_BOOTSTRAP);
        });

        it('asks for a role, and refuses one an invite can\'t give', async () => {
            await useAdminSite(async (site) => {
                const browser = await signInAs(site, 'root-admin');

                const empty = await createInvite(browser, { role_id: '' });
                assertEqual(422, empty.status);
                assertMatches('A role selection is required', empty.html);

                for (const roleId of [ 'root-admin', 'no-such-role', 'constructor' ]) {
                    assertEqual(403, (await createInvite(browser, { role_id: roleId })).status, roleId);
                }

                assertEqual('consumed', readStatuses((await browser.get(INVITES_PATH)).html));
            }, WITH_BOOTSTRAP);
        });

        it('is closed to a user without the grants, who changes nothing', async () => {
            await useAdminSite(async (site) => {
                const root = await signInAs(site, 'root-admin');
                const inviteId = readHiddenField((await createInvite(root)).html, 'invite_id');

                const editor = await signInAs(site, 'editor');
                const page = await editor.get(INVITES_PATH);
                assertEqual(403, page.status);
                assertEqual('View site,Admin panel,Style Guide', readNavLabels(page.html));

                // A valid token, from the page every user may open.
                assertEqual(403, (await editor.submit('/admin', { role_id: 'editor' }, { to: INVITES_PATH })).status);
                assertEqual(403, (await editor.submit('/admin', { invite_id: inviteId }, { to: REVOKE_PATH })).status);

                assertEqual('consumed,consumed,pending', readStatuses((await root.get(INVITES_PATH)).html));
            }, WITH_BOOTSTRAP);
        });

        it('pages through the invites, and answers a bad cursor with a 400', async () => {
            await useAdminSite(async (site) => {
                const browser = await signInAs(site, 'root-admin');

                for (let i = 0; i < 11; i += 1) {
                    await createAdminInvite(site.context, { createdBy: 'an-admin-id', roleId: 'editor' });
                }

                const readLink = (html, label) => {
                    return html.match(new RegExp(`href="([^"]*)">${ label }</a>`))?.[1]
                        .replaceAll('&#x3D;', '=').replaceAll('&amp;', '&');
                };

                const first = await browser.get(INVITES_PATH);
                assertEqual(10, readStatuses(first.html).split(',').length);
                assertEqual(undefined, readLink(first.html, 'Previous page'));

                const second = await browser.get(readLink(first.html, 'Next page'));
                assertEqual(2, readStatuses(second.html).split(',').length);
                assertEqual(undefined, readLink(second.html, 'Next page'));
                assertEqual(INVITES_PATH, readLink(second.html, 'Previous page'));

                // Each pending invite is on one of the two pages.
                const ids = (first.html + second.html).match(/name="invite_id" value="[0-9a-f]{64}"/g);
                assertEqual(11, new Set(ids).size);
                assertEqual(11, ids.length);

                for (const query of [ 'cursor=forged', 'cursor=', 'cursor=a&cursor=b', 'history=a&history=' ]) {
                    assertEqual(400, (await browser.get(`${ INVITES_PATH }?${ query }`)).status, query);
                }
                assert(site.errors.every(({ expected }) => expected));
            }, WITH_BOOTSTRAP);
        });

        it('shows an expired invite as one', async () => {
            await useAdminSite(async (site) => {
                const browser = await signInAs(site, 'root-admin');
                const created = await createInvite(browser);
                await expireInvite(site.context, readHiddenField(created.html, 'invite_id'));

                const { html } = await browser.get(INVITES_PATH);
                assertEqual('consumed,expired', readStatuses(html));
                assertEqual(null, readHiddenField(html, 'invite_id'));
            }, WITH_BOOTSTRAP);
        });
    });
});
