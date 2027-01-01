import { describe } from 'kixx-test';
import {
    assert,
    assertEqual,
    assertFalsy,
    assertMatches,
} from 'kixx-assert';

import {
    compileFiles,
    createContentRenderer,
    listChildTags,
    readAdminContent,
    readThemeContent,
} from './helpers/admin-content.js';


const decoder = new TextDecoder();

// Every page this content holds, with the base template its routes name.
const PAGES = [
    { pathname: '/admin', baseTemplateId: 'admin.html', title: 'Admin Panel | Admin' },
    { pathname: '/admin/errors', baseTemplateId: 'admin.html', title: 'Error | Admin' },
    { pathname: '/admin/invites', baseTemplateId: 'admin.html', title: 'Admin User Invites | Admin' },
    { pathname: '/login/admin/new', baseTemplateId: 'admin-login.html', title: 'Login | Admin' },
    { pathname: '/login/admin/errors', baseTemplateId: 'admin-login.html', title: 'Error : Admin' },
    { pathname: '/users/admin/new', baseTemplateId: 'admin-login.html', title: 'New Account | Admin' },
];

// The style guide's pages under its introduction, in the order of its menu.
const STYLE_GUIDE_SECTIONS = [
    [ 'aesthetic', 'Aesthetic' ],
    [ 'typography', 'Typography' ],
    [ 'colors', 'Colors' ],
    [ 'layout', 'Layout' ],
    [ 'buttons', 'Buttons' ],
    [ 'cards', 'Cards' ],
    [ 'forms', 'Forms' ],
    [ 'text-fields', 'Text Fields' ],
    [ 'copy-fields', 'Copy Fields' ],
    [ 'multi-line-text-areas', 'Multi-Line Text Areas' ],
    [ 'callouts', 'Callouts' ],
    [ 'table-lists', 'Table Lists' ],
];

const STYLE_GUIDE_PAGES = [
    { pathname: '/admin/style-guide', label: 'Introduction' },
    ...STYLE_GUIDE_SECTIONS.map(([ id, label ]) => ({ pathname: `/admin/style-guide/${ id }`, label })),
];

for (const { pathname, label } of STYLE_GUIDE_PAGES) {
    PAGES.push({ pathname, baseTemplateId: 'admin.html', title: `${ label } | Style Guide` });
}

const LAYOUT_TAG = '<div class="admin-layout with-sidebar">';

const STYLE_GUIDE_ITEM = {
    label: 'Style Guide',
    description: 'Review the visual language.',
    href: '/admin/style-guide',
    current: false,
};

const INVITES_ITEM = {
    label: 'User Invites',
    description: 'Create and revoke links.',
    href: '/admin/invites',
    current: true,
};

const JOBS_ITEM = {
    label: 'Background Jobs',
    description: 'Retry a job.',
    href: '/admin/jobs',
    current: false,
};

// What a request could carry to break out of text or of an attribute.
const HOSTILE = '"><script>alert(1)</script>';
const ESCAPED_HOSTILE = '&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;';


function count(html, text) {
    return html.split(text).length - 1;
}

function escapeForRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

// The form of a page, as BaseForm#getFormContext() and the CSRF helpers give it.
function makeForm(url, emailAddress) {
    return {
        name: 'Form',
        method: 'POST',
        url,
        errorCode: null,
        csrf: { fieldName: 'csrf_token', token: 'a-csrf-token' },
        fields: {
            invite_token: { name: 'invite_token', value: 'an-invite-token' },
            email_address: {
                name: 'email_address',
                label: 'Email',
                inputType: 'email',
                autocomplete: 'username',
                hint: 'Your address.',
                value: emailAddress,
            },
            password: {
                name: 'password',
                label: 'Password',
                inputType: 'password',
                autocomplete: 'current-password',
                hint: 'Your password.',
            },
        },
    };
}

describe('plugins/admin content', ({ describe: group }) => {

    group('beside the 2027 Theme (CONT-1, ADM-13)', ({ before, it }) => {
        let result;

        before(async () => {
            result = await compileFiles({ ...await readThemeContent(), ...await readAdminContent() });
        });

        it('compiles into a Release with no problem', () => {
            assertEqual('[]', JSON.stringify(result.report.problems));
            assert(result.release);
        });

        it('ships no file the compiler does not recognize', () => {
            const unmatched = result.report.unmatchedFiles.filter((file) => file.startsWith('plugins/admin/'));
            assertEqual('', unmatched.join());
        });

        it('publishes every page', () => {
            for (const { pathname } of PAGES) {
                assert(result.release.manifest.pages[pathname], pathname);
            }
        });
    });

    group('on its own (R7)', ({ before, it }) => {
        let adminFiles;
        let themeFiles;

        before(async () => {
            adminFiles = await readAdminContent();
            themeFiles = await readThemeContent();
        });

        it('compiles with no theme, so every partial and import is its own', async () => {
            const result = await compileFiles(adminFiles);

            assertEqual('[]', JSON.stringify(result.report.problems));
        });

        it('names no partial, stylesheet, script, or public file of the theme', () => {
            const names = [];

            for (const path of Object.keys(themeFiles)) {
                const [ directory, kind ] = path.split('/');

                if (directory === 'templates') {
                    names.push(path.slice(`templates/${ kind }/`.length));
                } else if (directory !== 'pages') {
                    names.push(path.slice(directory.length));
                }
            }

            assert(names.includes('common-site-meta.html'));
            assert(names.includes('/javascript/site.js'));
            assert(names.includes('/stylesheets/stylesheet.css'));

            for (const [ path, bytes ] of Object.entries(adminFiles)) {
                const text = decoder.decode(bytes);

                for (const name of names) {
                    // "/admin-panel/stylesheets/lib/reset.css" holds the
                    // theme's "/stylesheets/lib/reset.css" and isn't it.
                    const pattern = new RegExp(`(?<![\\w-])${ escapeForRegExp(name) }`);

                    assertFalsy(pattern.test(text), `${ path } names ${ name }`);
                }

                assertFalsy(text.includes('site.js'), `${ path } names site.js`);
            }
        });

        it('bundles its own libraries and its shell into one stylesheet', async () => {
            const { objects } = await compileFiles(adminFiles);
            const bundle = objects.find((object) => object.pathname === 'admin-panel/stylesheets/admin.css');
            const css = decoder.decode(bundle.payload);

            assertFalsy(css.includes('@import'));
            assertEqual(9, bundle.sourceFiles.length);

            // One rule of each library, in the order of the cascade.
            const positions = [
                '--palette-paper:',
                'box-sizing:',
                '.type-display-lg',
                '.with-sidebar',
                '.callout',
                '.field__input',
                '.admin-layout',
                '.doc-prose',
            ].map((text) => css.indexOf(text));

            assertFalsy(positions.includes(-1));
            assertEqual(positions.toSorted((a, b) => a - b).join(), positions.join());
        });

        it('describes the panel in the style guide, and nothing outside the plugin', () => {
            const paths = Object.keys(adminFiles).filter((path) => {
                return path.startsWith('plugins/admin/pages/admin/style-guide/')
                    || path.endsWith('/style-guide-wrapper.html')
                    || path.endsWith('/admin-style-guide.css');
            });

            // 13 pages, each with a template, its data, and a body, and nine
            // with styles of their own; the wrapper; and the stylesheet.
            assertEqual((13 * 3) + 9 + 2, paths.length);

            const FORBIDDEN = [
                'reference-app',
                'themes/2027',
                '/stylesheets/stylesheet.css',
                'docs/',
                'lib/kixx',
                // How the v6 guide named the project's theme.
                'starter',
                'your project',
                'downstream',
                'public page',
            ];

            for (const path of paths) {
                // The panel's own directory has the theme's as its ending.
                const text = decoder.decode(adminFiles[path]).toLowerCase();

                for (const name of FORBIDDEN) {
                    assertFalsy(text.includes(name), `${ path } names ${ name }`);
                }
            }
        });

        it('styles every block the style guide uses', () => {
            const guide = Object.entries(adminFiles).filter(([ path ]) => path.startsWith('plugins/admin/pages/admin/style-guide/'));
            const styles = Object.entries(adminFiles)
                .filter(([ path ]) => path.endsWith('.css'))
                .map(([ , bytes ]) => decoder.decode(bytes))
                .join('\n');
            const unstyled = new Set();

            for (const [ , bytes ] of guide.filter(([ path ]) => path.endsWith('.html'))) {
                for (const [ , names ] of decoder.decode(bytes).matchAll(/ class="([^"]+)"/g)) {
                    for (const name of names.split(/\s+/)) {
                        // Some blocks have rules only for their elements.
                        if (!new RegExp(`\\.${ escapeForRegExp(name) }(?![a-z0-9]|-(?!-))`).test(styles)) {
                            unstyled.add(name);
                        }
                    }
                }
            }

            // Two names mark a part of a page, and have never had a rule.
            assertEqual('anatomy,states', Array.from(unstyled).sort().join());
        });

        it('has a behavior in its script for every hook in its templates', () => {
            const script = decoder.decode(
                adminFiles['plugins/admin/static-assets/admin-panel/javascript/admin.js'],
            );
            const hooks = new Set();

            for (const [ path, bytes ] of Object.entries(adminFiles)) {
                if (path.endsWith('.html')) {
                    for (const [ , hook ] of decoder.decode(bytes).matchAll(/data-js-behavior="([^"]+)"/g)) {
                        hooks.add(hook);
                    }
                }
            }

            assert(hooks.has('theme-toggle'));
            assert(hooks.has('admin-nav-toggle'));

            for (const hook of [ ...hooks, 'copy-field' ]) {
                assert(script.includes(`[data-js-behavior="${ hook }"]`), hook);
            }
        });
    });

    group('every page, over the theme\'s root page data', ({ before, it }) => {
        let themeDescription;
        let renderer;

        before(async () => {
            const files = await readThemeContent();

            themeDescription = JSON.parse(decoder.decode(files['pages/page.json'])).page.description;
            renderer = await createContentRenderer();
        });

        it('has the panel\'s title and description', async () => {
            assert(themeDescription);

            for (const { pathname, baseTemplateId, title } of PAGES) {
                const html = await renderer.render(pathname, baseTemplateId);
                const { page } = await renderer.readContext(pathname, baseTemplateId);

                assert(html.includes(`<title>${ title }</title>`), pathname);
                assertFalsy(html.includes(themeDescription), pathname);
                assert(page.description, pathname);
                assert(page.description !== themeDescription, pathname);
            }
        });

        it('links only the panel\'s published stylesheet and script', async () => {
            for (const { pathname, baseTemplateId } of PAGES) {
                const html = await renderer.render(pathname, baseTemplateId);
                const links = Array.from(html.matchAll(/<(?:link|script)[^>]* (?:href|src)="([^"]+)"/g), (match) => match[1]);

                assertEqual(2, links.length, pathname);
                assertMatches(/^\/assets\/[a-z0-9]+\/admin-panel\/stylesheets\/admin\.css$/, links[0]);
                assertMatches(/^\/assets\/[a-z0-9]+\/admin-panel\/javascript\/admin\.js$/, links[1]);
            }
        });

        it('applies the site\'s saved color scheme before it paints', async () => {
            for (const { pathname, baseTemplateId } of PAGES) {
                const html = await renderer.render(pathname, baseTemplateId);

                assert(html.includes('COLOR_SCHEME_STORAGE_KEY = \'current-color-scheme\''), pathname);
            }
        });
    });

    group('the shell and the dashboard', ({ before, it }) => {
        let renderer;

        function renderDashboard(adminNav) {
            return renderer.render('/admin', 'admin.html', adminNav ? { adminNav } : {});
        }

        before(async () => {
            renderer = await createContentRenderer();
        });

        it('keeps the markup the styles and the script rely on', async () => {
            const html = await renderDashboard({ groups: [ { title: 'Access', items: [ INVITES_ITEM ] } ] });

            assertMatches(
                /<button class="admin-nav__toggle"[^>]* aria-controls="admin-nav-sections" aria-expanded="true" hidden>Menu<\/button>\s*<div class="admin-nav__sections" id="admin-nav-sections">/,
                html,
            );

            const children = listChildTags(html, LAYOUT_TAG);

            assertEqual(2, children.length);
            assertEqual('<nav class="admin-nav" aria-label="Admin sections">', children[0]);
            assertEqual('<main class="admin-main">', children[1]);
        });

        it('keeps the two columns on the error page', async () => {
            const html = await renderer.render('/admin/errors', 'admin.html', {
                error: { statusCode: 404, heading: 'Page not found', message: 'No such page.', classification: 'warning' },
            });

            assertEqual(2, listChildTags(html, LAYOUT_TAG).length);
            assert(html.includes('<h1>Page not found</h1>'));
            assert(html.includes('callout--warning'));
        });

        it('renders with no group, and with no navigation at all', async () => {
            for (const adminNav of [ { groups: [] }, null ]) {
                const html = await renderDashboard(adminNav);

                assertEqual(0, count(html, 'admin-nav__title'));
                assertEqual(0, count(html, '<article class="card flow">'));
                assert(html.includes('<a class="admin-nav__link" href="/">View site</a>'));
                assert(html.includes('<a class="admin-nav__link" aria-current="page" href="/admin">Admin panel</a>'));
                assert(html.includes('There are no pages for you to open yet.'));
            }
        });

        it('renders one group in the navigation and as cards', async () => {
            const html = await renderDashboard({ groups: [ { title: 'Access', items: [ INVITES_ITEM ] } ] });

            assertEqual(1, count(html, 'admin-nav__title'));
            assert(html.includes('<p class="admin-nav__title">Access</p>'));
            assert(html.includes('<a class="admin-nav__link" aria-current="page" href="/admin/invites">User Invites</a>'));
            assertEqual(1, count(html, '<article class="card flow">'));
            assert(html.includes('<h2>User Invites</h2>'));
            assert(html.includes('<p>Create and revoke links.</p>'));
            assert(html.includes('<a href="/admin/invites">Open User Invites</a>'));
            assertFalsy(html.includes('There are no pages for you to open yet.'));
        });

        it('renders several groups in order, with one list of cards', async () => {
            const html = await renderDashboard({
                groups: [
                    { title: 'Reference', items: [ STYLE_GUIDE_ITEM ] },
                    { title: 'Access', items: [ INVITES_ITEM, JOBS_ITEM ] },
                ],
            });

            const titles = Array.from(html.matchAll(/<p class="admin-nav__title">([^<]+)</g), (match) => match[1]);
            const cards = Array.from(html.matchAll(/<h2>([^<]+)</g), (match) => match[1]);

            assertEqual('Reference,Access', titles.join());
            assertEqual('Style Guide,User Invites,Background Jobs', cards.join());
            assertEqual(1, count(html, '<ul class="grid-auto list-unstyled">'));
            assert(html.includes('<a class="admin-nav__link" href="/admin/style-guide">Style Guide</a>'));
            assert(html.includes('<a class="admin-nav__link" href="/admin/jobs">Background Jobs</a>'));
        });

        it('shows the style guide\'s own menu on a style guide page', async () => {
            const html = await renderer.render('/admin', 'admin.html', {
                subpage: { section: 'style-guide' },
                adminNav: { groups: [ { title: 'Access', items: [ INVITES_ITEM ] } ] },
            });
            const nav = html.slice(html.indexOf('<nav'), html.indexOf('</nav>'));

            assert(nav.includes('<p class="admin-nav__title">Style guide</p>'));
            assertFalsy(nav.includes('User Invites'));
        });

        it('lists all 13 pages in the style guide\'s menu, and marks the one it is on', async () => {
            for (const { pathname } of STYLE_GUIDE_PAGES) {
                // eslint-disable-next-line no-await-in-loop
                const html = await renderer.render(pathname, 'admin.html');
                const nav = html.slice(html.indexOf('<nav'), html.indexOf('</nav>'));
                const links = Array.from(
                    nav.matchAll(/<a class="admin-nav__link"( aria-current="page")? href="([^"]+)">([^<]+)</g),
                    ([ , current, href, label ]) => ({ current: Boolean(current), pathname: href, label }),
                ).slice(2);

                assertEqual(
                    JSON.stringify(STYLE_GUIDE_PAGES),
                    JSON.stringify(links.map((link) => ({ pathname: link.pathname, label: link.label }))),
                );
                assertEqual(pathname, links.filter(({ current }) => current).map((link) => link.pathname).join());
                assertEqual(2, listChildTags(html, LAYOUT_TAG).length, pathname);
            }
        });

        it('shows who is signed in, with a protected form to sign out', async () => {
            const html = await renderer.render('/admin', 'admin.html', {
                adminAccount: {
                    emailAddress: 'ada@example.com',
                    logoutForm: {
                        url: '/logout/admin',
                        csrf: { fieldName: 'csrf_token', token: 'a-csrf-token' },
                    },
                },
            });

            assert(html.includes('ada@example.com'));
            assert(html.includes('<form method="post" action="/logout/admin">'));
            assert(html.includes('<input type="hidden" name="csrf_token" value="a-csrf-token">'));
        });
    });

    group('the sign-in and sign-up pages', ({ before, it }) => {
        let renderer;

        function renderLogin(props) {
            return renderer.render('/login/admin/new', 'admin-login.html', props);
        }

        function renderSignup(props) {
            return renderer.render('/users/admin/new', 'admin-login.html', props);
        }

        before(async () => {
            renderer = await createContentRenderer();
        });

        it('render their forms with the anti-forgery token, and never a password', async () => {
            const login = await renderLogin({ form: makeForm('/login/admin/new', 'ada@example.com') });
            const signup = await renderSignup({
                inviteValid: true,
                form: makeForm('/users/admin/new', 'ada@example.com'),
                links: { loginForm: '/login/admin/new' },
            });

            for (const html of [ login, signup ]) {
                assert(html.includes('name="csrf_token" value="a-csrf-token"'));
                assert(html.includes('value="ada@example.com"'));
                assertFalsy(/name="password"[^>]* value=/.test(html));
            }

            assert(login.includes('action="/login/admin/new"'));
            assert(signup.includes('action="/users/admin/new"'));
            assert(signup.includes('name="invite_token" value="an-invite-token"'));
            assert(signup.includes('<a href="/login/admin/new">Log in</a>'));
        });

        it('render each state that has no form', async () => {
            const invalid = await renderSignup({ inviteValid: false });
            const spent = await renderSignup({ inviteValid: false, inviteSpentByRace: true });
            const throttled = await renderSignup({
                inviteValid: false,
                throttled: true,
                throttleMessage: 'Try again in 15 minutes.',
            });
            const signedIn = await renderLogin({
                signedInAs: { emailAddress: 'ada@example.com' },
                adminPanelLink: '/admin',
                logoutForm: { url: '/logout/admin', csrf: { fieldName: 'csrf_token', token: 'a-csrf-token' } },
            });

            assert(invalid.includes('Invalid invite'));
            assert(spent.includes('Email address already taken'));
            assert(throttled.includes('Try again in 15 minutes.'));
            assert(signedIn.includes('Already logged in'));

            for (const html of [ invalid, spent, throttled, signedIn ]) {
                assertFalsy(html.includes('name="password"'));
            }
        });
    });

    group('escaping', ({ before, it }) => {
        let renderer;

        async function assertEscaped(pathname, baseTemplateId, props, expectedCount) {
            const html = await renderer.render(pathname, baseTemplateId, props);

            assertFalsy(html.includes('<script>alert(1)'), pathname);
            assertEqual(expectedCount, count(html, ESCAPED_HOSTILE), pathname);
        }

        before(async () => {
            renderer = await createContentRenderer();
        });

        it('escapes what a request put in a form', async () => {
            const form = makeForm('/login/admin/new', HOSTILE);

            form.fields.email_address.error = HOSTILE;
            form.fields.invite_token.value = HOSTILE;

            await assertEscaped('/login/admin/new', 'admin-login.html', { form }, 2);
            await assertEscaped('/users/admin/new', 'admin-login.html', { inviteValid: true, form }, 3);
        });

        it('escapes the page to return to after signing out', async () => {
            await assertEscaped('/users/admin/new', 'admin-login.html', {
                signedInAs: { emailAddress: HOSTILE },
                logoutForm: {
                    url: '/logout/admin',
                    csrf: { fieldName: 'csrf_token', token: 'a-csrf-token' },
                    returnTo: { fieldName: 'return_to', value: HOSTILE },
                },
            }, 2);
        });

        it('escapes an error\'s heading and message', async () => {
            const error = { statusCode: 400, heading: HOSTILE, message: HOSTILE, classification: 'warning' };

            await assertEscaped('/admin/errors', 'admin.html', { error }, 2);
            await assertEscaped('/login/admin/errors', 'admin-login.html', { error }, 2);
        });

        it('escapes navigation and the signed-in account', async () => {
            const item = { label: HOSTILE, description: HOSTILE, href: HOSTILE, current: false };

            // The group's title; the item's label and href in the navigation;
            // its label twice, its description, and its href in the card; and
            // the account's address.
            await assertEscaped('/admin', 'admin.html', {
                adminNav: { groups: [ { title: HOSTILE, items: [ item ] } ] },
                adminAccount: { emailAddress: HOSTILE },
            }, 8);
        });
    });
});
