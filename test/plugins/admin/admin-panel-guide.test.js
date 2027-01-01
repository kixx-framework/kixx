import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';

import { mountRoutes } from '../../../kixx/http-router/mount-routes.js';
import { validatePluginManifest } from '../../../kixx/tooling/mod.js';
import { buildAdminNavigation } from '../../../plugins/admin/lib/navigation.js';
import { createAdminInvite } from '../../../plugins/admin/lib/transaction-scripts/admin-invites/create-admin-invite.js';
import { compileFiles, listChildTags, readAdminContent, readThemeContent } from './helpers/admin-content.js';
import { LOGIN_PATH, SIGNUP_PATH, useAdminSite } from './helpers/admin-site.js';


// The guide for plugin authors. These tests run its example as it is written,
// so it can't drift from the code.
const GUIDE_URL = new URL('../../../plugins/admin/docs/admin-panel.md', import.meta.url);
const PLUGIN_URL = new URL('../../../plugins/visits/', import.meta.url);

const PAGE_PATH = '/admin/visits';
const PASSWORD = 'a-password-of-this-test';


// The fenced blocks of one language, in order.
function readExamples(guide, language) {
    return Array.from(
        guide.matchAll(new RegExp(`^\`\`\`${ language }\\n([\\s\\S]*?)^\`\`\`$`, 'gm')),
        ([ , text ]) => text,
    );
}

function readGuide() {
    const guide = fs.readFileSync(GUIDE_URL, 'utf8');
    const [ manifest, pageData, ...otherJson ] = readExamples(guide, 'json');
    const [ routes, script, ...otherJs ] = readExamples(guide, 'js');
    const [ template, ...otherHtml ] = readExamples(guide, 'html');
    const [ styles, ...otherCss ] = readExamples(guide, 'css');

    assertEqual(0, [ ...otherJson, ...otherJs, ...otherHtml, ...otherCss ].length, 'every example is tested');

    return { guide, manifest: JSON.parse(manifest), pageData, routes, script, template, styles };
}

// The example's content, by path from a project's root.
function getContent({ pageData, template, styles, script }, pagesDirectory, assetsDirectory) {
    return {
        [`${ pagesDirectory }/admin/visits/page.json`]: pageData,
        [`${ pagesDirectory }/admin/visits/page.html`]: template,
        [`${ pagesDirectory }/admin/visits/page.css`]: styles,
        [`${ assetsDirectory }/visits/panel.js`]: script,
    };
}

function getAddedContent(example) {
    const { content } = example.manifest.whenInstalled.admin;
    const contentRoot = { plugin: 'visits' };

    for (const [ key, directory ] of Object.entries(content)) {
        contentRoot[key] = directory.replace('./', 'plugins/visits/');
    }

    return {
        files: getContent(example, contentRoot.pagesDirectory, contentRoot.staticAssetsDirectory),
        contentRoots: [ contentRoot ],
    };
}

// Imports the example's route module as if it were in plugins/visits/.
async function importRoutes(source) {
    const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-admin-guide-'));

    try {
        const filepath = path.join(directory, 'panel-routes.mjs');

        await fsp.writeFile(filepath, source.replace(/ from '(\.[^']+)'/g, (_match, specifier) => {
            return ` from '${ new URL(specifier, PLUGIN_URL).href }'`;
        }));

        const { default: routes } = await import(pathToFileURL(filepath).href);
        return routes;
    } finally {
        await fsp.rm(directory, { recursive: true });
    }
}

async function signInAs(site, roleId) {
    const browser = site.openBrowser();
    const { token } = await createAdminInvite(site.context, { createdBy: 'an-admin-id', roleId });

    const { status } = await browser.submit(
        `${ SIGNUP_PATH }?invite=${ token }`,
        { invite_token: token, email_address: `${ roleId }@example.com`, password: PASSWORD },
        { to: SIGNUP_PATH },
    );

    assertEqual(303, status);

    return browser;
}


describe('plugins/admin/docs/admin-panel.md', ({ before, it }) => {
    let example;
    let manifest;
    let contribution;

    before(async () => {
        example = readGuide();

        manifest = validatePluginManifest(example.manifest, {
            file: 'plugins/visits/plugin.json',
            directoryName: 'visits',
        });

        const routes = await importRoutes(example.routes);

        contribution = {
            addedContent: getAddedContent(example),
            panelRoutes: manifest.adminPanel.routes.flatMap((entry) => {
                return mountRoutes({ plugin: 'visits', ...entry, routes });
            }),
            navigation: manifest.adminPanel.navigation.map((item) => ({ owner: 'visits', ...item })),
            permissions: manifest.permissions.map((entry) => ({ owner: 'visits', ...entry })),
        };
    });

    it('has a manifest example that validates', () => {
        assertEqual('/visits', manifest.adminPanel.routes[0].mount);
        assertEqual('developer', manifest.permissions[0].role);
        assertEqual('./panel/pages', manifest.whenInstalled.admin.content.pagesDirectory);
    });

    it('asks for the same decision in the link, the grant, and the route', () => {
        const [ gate ] = contribution.panelRoutes[0].routes[0].targets[0].requestHandlers;
        const decision = JSON.stringify(manifest.adminPanel.navigation[0].permission);

        assertEqual(`[${ decision }]`, JSON.stringify(gate.decisions));
        assertEqual(`[${ decision }]`, JSON.stringify(manifest.permissions[0].grants));
    });

    it('lists the navigation groups there are, in order, with their titles', () => {
        const rows = Array.from(
            example.guide.matchAll(/^\| `([a-z]+)` \| ([A-Z][a-z]+) \|/gm),
            ([ , id, title ]) => ({ id, title }),
        ).slice(1);

        // The first match is the table's header.
        assertEqual(4, rows.length);

        const { groups } = buildAdminNavigation(rows.map(({ id }) => {
            return { owner: 'test', group: id, label: id, description: id, path: `/${ id }` };
        })).forUser({ permissions: [] }, '/admin');

        assertEqual(
            JSON.stringify(rows),
            JSON.stringify(groups.map(({ title, items }) => ({ id: items[0].label, title }))),
        );
    });

    it('renders its page in the panel, with its data, its styles, and its script', async () => {
        await useAdminSite(async (site) => {
            const browser = await signInAs(site, 'developer');
            const { status, html } = await browser.get(PAGE_PATH);

            assertEqual(200, status);
            assertMatches('<title>Visits | Admin</title>', html);
            assertMatches('<a class="admin-nav__link" aria-current="page" href="/admin/visits">Visits</a>', html);
            assertMatches('<th scope="row">/about</th>', html);
            assertMatches('<td class="visits-total">12</td>', html);
            assertMatches('.visits-total {', html);
            assertMatches(/<script type="module" src="\/assets\/[0-9a-z]+\/visits\/panel\.js"><\/script>/, html);
            assertEqual(
                '<nav class="admin-nav" aria-label="Admin sections">,<main class="admin-main">',
                listChildTags(html, '<div class="admin-layout with-sidebar">').join(),
            );

            const dashboard = await browser.get('/admin');
            assertMatches('<a href="/admin/visits">Open Visits</a>', dashboard.html);
        }, contribution);
    });

    it('lets in only the role it grants, at every address of the page', async () => {
        await useAdminSite(async (site) => {
            const admin = await signInAs(site, 'admin');

            assertFalsy((await admin.get('/admin')).html.includes('/admin/visits'));

            for (const address of [ PAGE_PATH, `${ PAGE_PATH }/`, '/Admin/Visits', `${ PAGE_PATH }.json` ]) {
                const { status, html } = await admin.get(address);

                assertEqual(403, status, address);
                assertFalsy(html.includes('visits-caption'), address);
            }

            const signedOut = await site.openBrowser().get(PAGE_PATH);
            assertEqual(303, signedOut.status);
            assertEqual(LOGIN_PATH, signedOut.location);
        }, contribution);
    });

    it('is right that a page with no route is open to every signed-in user, and to nobody else', async () => {
        await useAdminSite(async (site) => {
            const admin = await signInAs(site, 'admin');
            const { status, html } = await admin.get(PAGE_PATH);

            assertEqual(200, status);
            assertMatches('visits-caption', html);

            assertEqual(303, (await site.openBrowser().get(PAGE_PATH)).status);
        }, { addedContent: contribution.addedContent });
    });

    it('has content that compiles as a plugin\'s and as a project\'s own', async () => {
        const site = { ...await readThemeContent(), ...await readAdminContent() };
        const { files, contentRoots } = contribution.addedContent;

        const asPlugin = await compileFiles({ ...site, ...files }, contentRoots);
        const asProject = await compileFiles({ ...site, ...getContent(example, 'pages', 'static-assets') });

        for (const { release, report } of [ asPlugin, asProject ]) {
            assertEqual('[]', JSON.stringify(report.problems));
            assert(release);
        }
    });
});
