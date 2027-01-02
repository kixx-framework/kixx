import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';

import IntegrationProbeSqlStoreCore from '../../test-app/integration-probe/adapters/cloudflare/lib/integration-probe-sql-store-core.js';
import { comparePlatformObservation } from '../../test-app/integration-probe/lib/platform-expectations.js';
import { createFakeD1Database } from '../fakes/d1-database.js';
import { createFakeDurableObjectNamespace, fireFakeAlarm } from '../fakes/durable-object.js';
import { FakeFixedLengthStream, createFakeR2Bucket } from '../fakes/r2-bucket.js';
import { createFirstAdministrator } from '../../test-app/lib/first-administrator.js';
import { createProbeClient } from '../../test-app/probe/probe-client.js';
import { MEDIA_IMAGES, getMediaPath } from '../../test-app/test/test-helpers/media-fixtures.js';
import {
    PLUGIN_CONTENT_ROOTS,
    publishContent,
    publishTestAppContent,
    readTestAppContent,
} from '../../test-app/test/test-helpers/publish.js';
import { assembleTestApp } from '../../tools/lib/assemble-project.js';
import {
    BUILD_ID,
    DEPLOY_KEY,
    DEPLOY_KEY_HASH,
    assembleAndLoad,
    bootOnCloudflare,
    bootOnNode,
} from './assembled-project-boot.js';


const SKELETON_DIRECTORY = fileURLToPath(new URL('../../devkit/templates/project/', import.meta.url));
const THEME_DIRECTORY = fileURLToPath(new URL('../../themes/2027/', import.meta.url));
const ABOUT_PAGE_DIRECTORY = fileURLToPath(new URL('../../test-app/pages/about/', import.meta.url));
const PLUGINS_DIRECTORY = fileURLToPath(new URL('../../plugins/', import.meta.url));
const CLOUDFLARE_CONFIG_FILE = fileURLToPath(new URL('../../test-app/cloudflare-config.jsonc', import.meta.url));

const PROBE_PATHNAME = '/integration-probe/probe';
const ENVIRONMENT_PATHNAME = '/integration-probe/environment';

const PLATFORM_CHECKS_PATHNAME = '/integration-probe/platform-checks';
const PLATFORM_CHECKS = [ 'kv-get-empty-array', 'sql-transaction-rollback', 'environment-bindings' ];

// The page the plugin's content root supplies.
const PLUGIN_PAGE_PATHNAME = '/integration-probe-page';

const LOGIN_PATHNAME = '/login/admin/new';

// The page the plugin adds to the Admin Panel.
const PANEL_PAGE_PATHNAME = '/admin/integration-probe';

// Made up. No log may hold one.
const CSRF_TOKEN_SIGNING_SECRET = 'made-up-csrf-signing-secret';
const ADMIN_BOOTSTRAP_TOKEN = 'made-up-bootstrap-token';
const ADMINISTRATOR = { emailAddress: 'first@example.com', password: 'made-up-password' };

// Hyperview's rendered-page cache keys, in the key/value store.
const PAGE_CACHE_PREFIX = 'hyperview_page_cache#';

// One test that only reads, and one that writes and reads back.
const READ_TEST = 'resolves null for a missing key';
const WRITE_TEST = 'round-trips a text value by default';


// Every file under a directory, at any depth, as sorted POSIX paths
// relative to it.
function listFiles(directory) {
    return fs.readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
        .sort();
}

async function fetchJSON(fetch, url, deployKey) {
    const response = await fetch(url, {
        headers: deployKey ? { authorization: `Bearer ${ deployKey }` } : {},
    });

    return { status: response.status, body: await response.json() };
}

// What a target must answer through the probe, read through a fetch
// function.
async function useProbe(fetch, origin, testNames) {
    const client = createProbeClient({ url: `${ origin }${ PROBE_PATHNAME }`, deployKey: DEPLOY_KEY, fetch });
    const tests = await client.listTests('key-value-store');
    const results = [];

    for (const name of testNames) {
        results.push(await client.runTest('key-value-store', tests.find((testPath) => testPath.at(-1) === name)));
    }

    // A content store is built inside the request, after boot. Its first
    // test builds one.
    const [ contentStoreTest ] = await client.listTests('content-store');

    results.push(await client.runTest('content-store', contentStoreTest));

    return {
        tests,
        results,
        withoutKey: await fetchJSON(fetch, `${ origin }${ PROBE_PATHNAME }?suite=key-value-store`, null),
        environment: await fetchJSON(fetch, `${ origin }${ ENVIRONMENT_PATHNAME }`, DEPLOY_KEY),
        home: await fetchJSON(fetch, `${ origin }/`, null),
    };
}

function assertProbe({ tests, results, withoutKey, environment, home }, target) {
    assert(tests.length > 0, 'the probe listed no key-value-store test');

    for (const result of results) {
        assertEqual('passed', result.status, result.error?.message);
    }

    assertEqual(401, withoutKey.status);
    assertEqual('DeployKeyRequired', withoutKey.body.errors[0].code);

    assertEqual(200, environment.status);
    assertEqual(JSON.stringify({ target, environment: 'production', buildId: BUILD_ID }), JSON.stringify(environment.body));

    // The theme's pages are behind the same catch-all as in a project
    // with no plugins: no Release is assigned, so the build can't serve.
    assertEqual(503, home.status);
    assertEqual('BuildNotServable', home.body.errors[0].code);
}

// Uploads an image as media, and takes a File from its creation to its
// deletion, through a fetch function.
async function useObjectStore(fetch, origin) {
    const [ jpeg, png ] = MEDIA_IMAGES;

    const send = async (method, pathname, body) => {
        const response = await fetch(`${ origin }${ pathname }`, {
            method,
            body,
            headers: {
                authorization: `Bearer ${ DEPLOY_KEY }`,
                'content-length': String(body?.byteLength ?? 0),
            },
        });

        return { status: response.status, body: await response.json() };
    };

    const read = async (pathname) => {
        const response = await fetch(`${ origin }${ pathname }`);
        const bytes = new Uint8Array(await response.arrayBuffer());

        return `${ response.status } ${ response.headers.get('content-type') } ${ bytes.join(',') }`;
    };

    const uploaded = await send('POST', '/admin-api/v1/media', png.bytes);
    const media = await read(await getMediaPath(png));

    const created = await send('POST', '/integration-probe/files?filename=pixel.png', png.bytes);
    const { id } = created.body;
    const reads = {};

    reads.created = await read(`/files/${ id }`);

    const statuses = [ created.status ];

    for (const [ name, method, suffix, body ] of [
        [ 'published', 'POST', '/publish' ],
        [ 'replaced', 'PUT', '?filename=pixel.jpg', jpeg.bytes ],
        [ 'deletedPublished', 'DELETE', '' ],
        [ 'unpublished', 'POST', '/unpublish' ],
        [ 'deleted', 'DELETE', '' ],
        [ 'publishedAgain', 'POST', '/publish' ],
    ]) {
        statuses.push((await send(method, `/integration-probe/files/${ id }${ suffix }`, body)).status);
        reads[name] = await read(`/files/${ id }`);
    }

    const withoutKey = await fetch(`${ origin }/integration-probe/files/${ id }`, { method: 'DELETE' });

    await withoutKey.arrayBuffer();

    return { uploaded, media, statuses, reads, withoutKey: withoutKey.status };
}

function assertObjectStore({ uploaded, media, statuses, reads, withoutKey }) {
    const [ jpeg, png ] = MEDIA_IMAGES;
    const servedPng = `200 image/png ${ png.bytes.join(',') }`;
    const servedJpeg = `200 image/jpeg ${ jpeg.bytes.join(',') }`;

    assertEqual(201, uploaded.status);
    assertEqual(servedPng, media);

    assertEqual('201,200,200,409,200,200,404', statuses.join(','));
    assertEqual(servedPng, reads.published);
    assertEqual(servedJpeg, reads.replaced);
    assertEqual(servedJpeg, reads.deletedPublished);

    for (const name of [ 'created', 'unpublished', 'deleted', 'publishedAgain' ]) {
        assert(reads[name].startsWith('404 '), `${ name }: ${ reads[name] }`);
    }

    assertEqual(401, withoutKey);
}

// Enqueues a job through the probe's route, reads it back through the jobs
// endpoints, and asks both without the key. `runJobs()` runs what is due.
async function useJobQueue(fetch, origin, runJobs) {
    const send = async (method, pathname, { body, withKey = true } = {}) => {
        const headers = { 'content-type': 'application/json' };

        if (withKey) {
            headers.authorization = `Bearer ${ DEPLOY_KEY }`;
        }

        const response = await fetch(`${ origin }${ pathname }`, { method, headers, body: body && JSON.stringify(body) });

        return { status: response.status, body: await response.json() };
    };

    const body = { name: 'integration-probe-fails', payload: { n: 1 } };
    const enqueued = await send('POST', '/integration-probe/jobs', { body });

    await runJobs();

    return {
        enqueued,
        job: await send('GET', `/admin-api/v1/jobs/${ enqueued.body.id }`),
        schedules: await send('GET', '/admin-api/v1/jobs/schedules'),
        withoutKey: [
            (await send('POST', '/integration-probe/jobs', { body, withKey: false })).status,
            (await send('GET', '/admin-api/v1/jobs', { withKey: false })).status,
        ],
    };
}

function assertJobQueue({ enqueued, job, schedules, withoutKey }) {
    assertEqual(201, enqueued.status);
    assertEqual(200, job.status);

    const { status, attempt, payload, lastError } = job.body.data.attributes;

    assertEqual('failed 1 1 OperationalError', `${ status } ${ attempt } ${ payload.n } ${ lastError?.name }`);
    assertEqual('integration-probe-scheduled', schedules.body.data.map(({ id }) => id).join(','));
    assertEqual('401,401', withoutKey.join(','));
}

// Opens the panel's pages signed out, creates the first administrator as
// run-local.js does, signs in through the form, and opens the plugin's page.
async function useAdminPanel(fetch, origin) {
    const read = async (pathname, init) => {
        const response = await fetch(`${ origin }${ pathname }`, { redirect: 'manual', ...init });

        return { status: response.status, headers: response.headers, text: await response.text() };
    };

    const signedOut = [ await read('/admin'), await read(PANEL_PAGE_PATHNAME) ];

    const account = { fetch, baseUrl: origin, bootstrapToken: ADMIN_BOOTSTRAP_TOKEN, ...ADMINISTRATOR };

    await createFirstAdministrator(account);

    let secondError = null;

    try {
        await createFirstAdministrator({ ...account, emailAddress: 'second@example.com' });
    } catch (error) {
        secondError = error;
    }

    const login = await read(LOGIN_PATHNAME);
    const [ , csrfToken ] = login.text.match(/<input type="hidden" name="csrf_token" value="([^"]+)">/) ?? [];
    const loginCookies = readCookies(login.headers);

    const body = new FormData();

    body.set('csrf_token', csrfToken ?? '');
    body.set('email_address', ADMINISTRATOR.emailAddress);
    body.set('password', ADMINISTRATOR.password);

    const signedIn = await read(LOGIN_PATHNAME, { method: 'POST', body, headers: { cookie: loginCookies } });

    const page = await read(PANEL_PAGE_PATHNAME, {
        headers: { cookie: [ loginCookies, readCookies(signedIn.headers) ].filter(Boolean).join('; ') },
    });

    return { signedOut, secondError, login, hasCsrfField: Boolean(csrfToken), signedIn, page };
}

function readCookies(headers) {
    return headers.getSetCookie().map((header) => header.split(';')[0]).join('; ');
}

function assertAdminPanel({ signedOut, secondError, login, hasCsrfField, signedIn, page }, { target, logLines }) {
    for (const { status, headers } of signedOut) {
        assertEqual(`303 ${ LOGIN_PATHNAME }`, `${ status } ${ headers.get('location') }`);
    }

    assertEqual('POST /admin-api/v1/users/invite answered 403 (InvalidInvite)', secondError?.message);

    assertEqual(200, login.status);
    assert(hasCsrfField, 'the sign-in form has no CSRF field');
    assertEqual(303, signedIn.status);

    assertEqual(200, page.status);
    assertMatches('<title>Integration probe | Admin</title>', page.text);
    assertMatches(`<code id="integration-probe-target">${ target }</code>`, page.text);
    assertMatches(
        `<a class="admin-nav__link" aria-current="page" href="${ PANEL_PAGE_PATHNAME }">Integration probe</a>`,
        page.text,
    );

    const logged = logLines.join('\n');

    assert(logged.length > 0);

    for (const secret of [ CSRF_TOKEN_SIGNING_SECRET, ADMIN_BOOTSTRAP_TOKEN, ...Object.values(ADMINISTRATOR) ]) {
        assertFalsy(logged.includes(secret), 'the log holds a secret or the email address');
    }
}

// Assembling copies about 250 files, which a busy CI runner doesn't always
// do inside the default second. Every block here gets this much.
const TIMEOUT = { timeout: 5000 };


// The integration suite's test app: the skeleton, core, the theme, the admin,
// doc-store, job-queue, and object-store plugins, an /about page, and the
// integration-probe plugin, assembled once for this file and booted the way
// the core-only project is. The integration suite runs it on real hosts.
describe('test app', ({ before, after, describe, it }) => {
    let project;

    before(async () => {
        project = await assembleAndLoad(assembleTestApp);
    });

    after(async () => {
        await project.remove();
    });

    // The test app's own cloudflare-config.jsonc replaces the skeleton's,
    // and three files carry the project name (A-SUBST).
    const CHANGED_SKELETON_FILES = [ 'cloudflare-config.jsonc', 'node-config.jsonc', 'virtual-hosts.js', 'README.md' ];

    it('holds every skeleton file byte for byte, but for the named and replaced ones', () => {
        const names = listFiles(SKELETON_DIRECTORY);

        assert(names.length > 0);

        for (const name of names) {
            const built = project.readFile(name === 'gitignore' ? '.gitignore' : name);
            const same = built === fs.readFileSync(path.join(SKELETON_DIRECTORY, ...name.split('/')), 'utf8');

            assertEqual(!CHANGED_SKELETON_FILES.includes(name), same, `${ name }: unexpected ${ same ? 'match' : 'difference' }`);
        }
    });

    it('is named kixx-test-app', () => {
        assertEqual('kixx-test-app', project.parseJsonc(project.readFile('node-config.jsonc')).name);
        assertMatches('name: \'kixx-test-app\'', project.readFile('virtual-hosts.js'));
        assertMatches(/^# kixx-test-app\n/, project.readFile('README.md'));
    });

    it('locks core and its five plugins with their versions (A-LOCK)', () => {
        const lockfile = JSON.parse(project.readFile('kixx.lock.json'));
        const names = Object.keys(lockfile.files);

        assertEqual('admin,doc-store,integration-probe,job-queue,object-store', Object.keys(lockfile.plugins).sort().join(','));

        for (const [ name, { version } ] of Object.entries(lockfile.plugins)) {
            assertEqual(JSON.parse(project.readFile(`plugins/${ name }/plugin.json`)).version, version, name);
            assert(names.includes(`plugins/${ name }/plugin.json`), `${ name } is locked`);
        }

        assert(names.includes('kixx/plugin.json'), 'core is locked');
        assertFalsy(names.some((name) => !name.startsWith('kixx/') && !name.startsWith('plugins/')), 'only vendored files');
    });

    it('holds the theme\'s content files byte for byte, and not its README', () => {
        const names = listFiles(THEME_DIRECTORY).filter((name) => name !== 'README.md');

        assert(names.includes('templates/base/default.html'));
        // README.md is the skeleton's.
        assertFalsy(project.readFile('README.md').includes('2027 Theme'));

        for (const name of names) {
            assert(project.written.includes(name), `${ name } was not written`);
            assert(
                fs.readFileSync(path.join(THEME_DIRECTORY, ...name.split('/'))).equals(
                    fs.readFileSync(path.join(project.directory, ...name.split('/'))),
                ),
                `${ name } differs from the theme`,
            );
        }
    });

    it('holds the test app\'s /about page at pages/about/', () => {
        for (const name of listFiles(ABOUT_PAGE_DIRECTORY)) {
            assertEqual(
                fs.readFileSync(path.join(ABOUT_PAGE_DIRECTORY, name), 'utf8'),
                project.readFile(`pages/about/${ name }`),
            );
        }
    });

    it('names its own Cloudflare resources', () => {
        const config = project.parseJsonc(project.readFile('cloudflare-config.jsonc'));

        assertEqual('kixx-test-app', config.name);
        assertEqual('kixx-test-app', config.environments.production.WORKER.name);
        assertEqual('kixx-test-app-document-store', config.environments.production.DOCUMENT_STORE.databaseName);
        assertEqual('DOCUMENT_STORE', config.environments.production.DOCUMENT_STORE.bindingName);
    });

    // The ids are the operator's test account's, and not secret.
    it('records its Cloudflare account and namespace ids', () => {
        const source = project.readFile('cloudflare-config.jsonc');
        const config = project.parseJsonc(source);
        const { KEY_VALUE_STORE, CONTENT_STORE } = config.environments.production;

        assertEqual('caddcea86b70af9ab3fab492f5eb8467', config.accountId);
        assertEqual('bc35a1b987f84ae482b39fc1aa14b49f', KEY_VALUE_STORE.namespaceId);
        assertEqual('461b7346f41a4a63b6363b433134fbb9', CONTENT_STORE.kvNamespace.namespaceId);
        assertFalsy(source.includes('replace-with-'));
    });

    it('holds the plugin, the probe, and the suites the probe runs', () => {
        for (const name of [
            'plugins/integration-probe/plugin.json',
            'plugins/integration-probe/routes.js',
            'plugins/integration-probe/adapters/node/plugin.js',
            'plugins/integration-probe/adapters/cloudflare/plugin.js',
            'test-app/probe/probe-handler.js',
            'test-app/probe/probe-suites.js',
            'test/kixx/key-value-store/key-value-store-conformance.js',
            'test/kixx/content-addressable-store/content-store-conformance.js',
            'test/plugins/doc-store/lib/document-store/document-store-engine-conformance.js',
            'test/plugins/doc-store/lib/database/doc-store-database-conformance.js',
            'test/plugins/job-queue/lib/job-queue-conformance.js',
            'test/plugins/object-store/lib/object-store/object-store-conformance.js',
        ]) {
            assert(project.written.includes(name), `${ name } was not written`);
        }
    });

    // The suite's publish helper compiles with a list of its own.
    it('lists the content roots the integration suite publishes with: admin\'s, the plugin\'s, and its panel page\'s', () => {
        assertEqual(
            'admin plugins/admin/pages,integration-probe plugins/integration-probe/pages,'
            + 'integration-probe plugins/integration-probe/panel/pages',
            PLUGIN_CONTENT_ROOTS.map(({ plugin, pagesDirectory }) => `${ plugin } ${ pagesDirectory }`).join(','),
        );
        assertEqual(JSON.stringify(PLUGIN_CONTENT_ROOTS), JSON.stringify(project.nodeRegistry.contentRoots));
    });

    // Read as text: only Cloudflare can load it.
    it('exports core\'s Durable Object class and the plugins\' from the generated registry', () => {
        const source = project.readFile('cloudflare-durable-objects.generated.js');
        const exported = [ ...source.matchAll(/^export \{ default as (\w+) \} from "([^"]+)";$/gm) ]
            .map(([ , className, module ]) => `${ className } ${ module }`);

        assertEqual(
            [
                'ContentAddressableIndexStore ./kixx/adapters/cloudflare/content-store/lib/content-addressable-index-store.js',
                'JobQueueStore ./plugins/job-queue/adapters/cloudflare/lib/job-queue-store.js',
                'IntegrationProbeSqlStore ./plugins/integration-probe/adapters/cloudflare/lib/integration-probe-sql-store.js',
            ].join('\n'),
            exported.join('\n'),
        );
    });

    it('gives the plugin\'s Durable Object a binding name on Cloudflare only', () => {
        assertEqual(
            'INTEGRATION_PROBE_SQL_STORE',
            project.cloudflareRegistry.configDefaults.INTEGRATION_PROBE.durableObject.bindingName,
        );
        assertEqual(undefined, project.nodeRegistry.configDefaults.INTEGRATION_PROBE);
    });

    // PLUG-3: the project writer installs them from the payload, as
    // `kixx-dev add` does. The probe's imports of their files copy nothing
    // over them.
    it('installs admin, doc-store, job-queue, and object-store as plugins, with no extra or missing file, byte for byte (PLUG-3)', () => {
        for (const plugin of [ 'admin', 'doc-store', 'job-queue', 'object-store' ]) {
            const source = path.join(PLUGINS_DIRECTORY, plugin);
            const installed = path.join(project.directory, 'plugins', plugin);
            const names = listFiles(source);

            assertEqual(names.join('\n'), listFiles(installed).join('\n'));

            for (const name of names) {
                assert(
                    fs.readFileSync(path.join(source, ...name.split('/')))
                        .equals(fs.readFileSync(path.join(installed, ...name.split('/')))),
                    `plugins/${ plugin }/${ name } differs from the plugin`,
                );
            }

            // Admin has no adapter of its own.
            const [ onNode, onCloudflare ] = plugin === 'admin'
                ? [ './plugin.js', './plugin.js' ]
                : [ './adapters/node/plugin.js', './adapters/cloudflare/plugin.js' ];

            assert(project.nodeRegistry.plugins.has(`${ plugin }:${ onNode }`));
            assert(project.cloudflareRegistry.plugins.has(`${ plugin }:${ onCloudflare }`));
        }
    });

    it('nests the plugin\'s panel page in the Admin Panel\'s shell, behind the sign-in and ahead of its last route (ADM-1)', () => {
        const [ { routes } ] = project.tooling.describeVirtualHosts(project.virtualHosts);
        const panel = routes.filter(({ name }) => name.startsWith('admin-panel/'));

        assertEqual(
            'admin-panel/integration-probe/page /admin/integration-probe{.:suffix}{/},admin-panel/static-pages /admin{/*path}',
            panel.slice(-2).map(({ name, pattern }) => `${ name } ${ pattern }`).join(','),
        );


        for (const { name, inboundMiddleware } of panel) {
            assertEqual('authenticateAdminUser', inboundMiddleware[0], `${ name } is not behind the sign-in`);
        }
    });

    it('carries the plugin\'s panel link and grant in both registries (ADM-14)', () => {
        for (const { adminPanel, permissions } of [ project.nodeRegistry, project.cloudflareRegistry ]) {
            const [ link, ...otherLinks ] = adminPanel.navigation.filter(({ owner }) => owner === 'integration-probe');
            const [ grant, ...otherGrants ] = permissions.filter(({ owner }) => owner === 'integration-probe');

            assertEqual(0, otherLinks.length + otherGrants.length);
            assertEqual('developers /integration-probe', `${ link.group } ${ link.path }`);
            assertEqual('developer', grant.role);
            assertEqual(JSON.stringify([ link.permission ]), JSON.stringify(grant.grants));
        }
    });

    it('wires the routes of both plugins, Files\' among them, which needs both (DATA-3, DATA-5)', () => {
        const routes = project.readFile('routes.generated.js');

        for (const name of [
            'doc-store/routes.js',
            'object-store/media-routes.js',
            'object-store/admin-media-routes.js',
            'object-store/files-routes.js',
        ]) {
            assert(routes.includes(`./plugins/${ name }`), `${ name } is not in the routes`);
        }
    });

    // The writer adds the names of object-store's buckets, which the tracked
    // file doesn't hold. It names the document store's database already.
    it('holds its own cloudflare-config.jsonc, with the names of its two buckets added and nothing else (CF-1)', () => {
        const source = project.readFile('cloudflare-config.jsonc');
        const tracked = project.parseJsonc(fs.readFileSync(CLOUDFLARE_CONFIG_FILE, 'utf8'));
        const built = project.parseJsonc(source);

        const { OBJECT_STORE, ...production } = built.environments.production;

        assertEqual(
            JSON.stringify({
                buckets: {
                    files: { bucketName: 'kixx-test-app-files' },
                    media: { bucketName: 'kixx-test-app-media' },
                },
            }),
            JSON.stringify(OBJECT_STORE),
        );

        built.environments.production = production;

        assertEqual(JSON.stringify(tracked), JSON.stringify(built));
        assertFalsy(source.includes('replace-with-'));
    });

    it('lists the probe\'s two migrations in both registries, by id', () => {
        for (const registry of [ project.nodeRegistry, project.cloudflareRegistry ]) {
            assertEqual(
                'integration-probe 2026-12-18-create-probe-rows,integration-probe 2026-12-18-fill-probe-rows',
                registry.migrations.map(({ owner, id }) => `${ owner } ${ id }`).join(','),
            );
            assert(registry.migrations.every(({ module }) => typeof module.migrate === 'function'), 'a migration module has no migrate()');
        }
    });

    it('lists the probe\'s jobs in both registries, by name, and one of them has the only schedule (DATA-4)', () => {
        for (const registry of [ project.nodeRegistry, project.cloudflareRegistry ]) {
            assertEqual(
                'fails,scheduled,slow,succeeds,times-out',
                registry.jobs.map(({ name }) => name.replace('integration-probe-', '')).join(','),
            );
            assert(registry.jobs.every(({ owner }) => owner === 'integration-probe'), 'another plugin declares a job');
            assertEqual(
                'integration-probe-scheduled */15 * * * *',
                registry.jobs
                    .filter(({ module }) => module.schedule)
                    .map(({ name, module }) => `${ name } ${ module.schedule.cron }`)
                    .join(','),
            );
        }
    });

    it('wires the plugin through the generated registries', () => {
        assert(project.nodeRegistry.plugins.has('integration-probe:./adapters/node/plugin.js'));
        assert(project.cloudflareRegistry.plugins.has('integration-probe:./adapters/cloudflare/plugin.js'));
        assertMatches('./plugins/integration-probe/routes.js', project.readFile('routes.generated.js'));
    });

    describe('in production on the Node.js adapters', ({ before, after, it }) => {
        let booted;
        let used;
        let published;
        let home;
        let pluginPage;
        let held;
        let cachedPages;
        let platformCheck;
        let objectStoreUse;
        let jobQueueUse;
        let adminPanelUse;

        before(async () => {
            booted = await bootOnNode(project, {
                environment: 'production',
                env: {
                    DATA_DIRECTORY: path.join(project.temporaryDirectory, 'data'),
                    BUILD_ID,
                    DEPLOY_KEY_HASH,
                    CSRF_TOKEN_SIGNING_SECRET,
                    ADMIN_BOOTSTRAP_TOKEN,
                },
            });

            used = await useProbe(fetch, booted.origin, [ READ_TEST, WRITE_TEST ]);

            // After the probe: a publish ends the 503 it looks for.
            published = await publishTestAppContent({}, { baseUrl: booted.origin, deployKey: DEPLOY_KEY });

            home = await fetch(`${ booted.origin }/`);
            await home.arrayBuffer();

            const response = await fetch(`${ booted.origin }${ PLUGIN_PAGE_PATHNAME }`);

            pluginPage = { status: response.status, text: await response.text() };

            held = await fetchJSON(fetch, `${ booted.origin }/integration-probe/hold?ms=20`, DEPLOY_KEY);

            cachedPages = await fetchJSON(
                fetch,
                `${ booted.origin }/integration-probe/key-value-keys?prefix=${ encodeURIComponent(PAGE_CACHE_PREFIX) }`,
                DEPLOY_KEY,
            );

            platformCheck = await fetch(`${ booted.origin }${ PLATFORM_CHECKS_PATHNAME }/kv-get-empty-array`, {
                method: 'POST',
                headers: { authorization: `Bearer ${ DEPLOY_KEY }` },
            });

            await platformCheck.arrayBuffer();

            objectStoreUse = await useObjectStore(fetch, booted.origin);

            // The server's own loop would run the job within a second. A pass
            // here is the same work with no wait.
            jobQueueUse = await useJobQueue(fetch, booted.origin, () => {
                return booted.appContext.getService('JobQueue').processDueJobs();
            });

            adminPanelUse = await useAdminPanel(fetch, booted.origin);
        });

        after(async () => {
            await booted.close();
        });

        it('runs probe tests with the deploy key, refuses without it, and says what it is', () => {
            assertProbe(used, 'node');
        });

        it('takes the integration suite\'s publish as a pre-stage of the running build', () => {
            assertEqual('prestage', published.intent);
            assertEqual(BUILD_ID, published.buildId);
        });

        it('renders the theme\'s home page and the plugin\'s page from the Release', () => {
            assertEqual(200, home.status);
            assertEqual(200, pluginPage.status);
            assertMatches('<h1>Integration probe page</h1>', pluginPage.text);
            assertMatches('<title>Integration probe page</title>', pluginPage.text);
        });

        it('takes and serves an image, and a File through its life (DATA-3, DATA-5)', () => {
            assertObjectStore(objectStoreUse);
        });

        it('takes a job, runs it, and shows it to the deploy key only (DATA-4, ADM-12)', () => {
            assertJobQueue(jobQueueUse);
        });

        it('creates the first administrator once, and shows a signed-in user the page the plugin adds to the panel (ADM-1)', () => {
            assertAdminPanel(adminPanelUse, { target: 'node', logLines: booted.logLines });
        });

        it('holds a request for the time asked', () => {
            assertEqual(200, held.status);
            assertEqual(20, held.body.held);
        });

        it('has no platform check: those are Cloudflare\'s', () => {
            assertEqual(404, platformCheck.status);
        });

        it('counts no page cache key: the page cache is off by default', () => {
            assertEqual(200, cachedPages.status);
            assertEqual(0, cachedPages.body.count);
        });

        it('keeps the server running', () => {
            assert(booted.server.listening);
            assertEqual(0, booted.fakeProcess.exitCodes.length);
        });
    });

    // No BUILD_ID, no secret, and no publish: the working tree is the
    // content, and the plugin's routes are open.
    describe('in development on the Node.js adapters', ({ before, after, it }) => {
        let booted;
        let pluginPage;
        let environment;
        let login;

        before(async () => {
            booted = await bootOnNode(project, {
                environment: 'development',
                env: { DATA_DIRECTORY: path.join(project.temporaryDirectory, 'development-data') },
            });

            const response = await fetch(`${ booted.origin }${ PLUGIN_PAGE_PATHNAME }`);

            pluginPage = { status: response.status, text: await response.text() };
            environment = await fetchJSON(fetch, `${ booted.origin }${ ENVIRONMENT_PATHNAME }`, null);
            login = await fetch(`${ booted.origin }${ LOGIN_PATHNAME }`);
            await login.arrayBuffer();
        });

        after(async () => {
            await booted.close();
        });

        it('renders the plugin\'s page from the working tree, in the project\'s base template', () => {
            assertEqual(200, pluginPage.status);
            assertMatches('<h1>Integration probe page</h1>', pluginPage.text);
            assertMatches('<title>Integration probe page</title>', pluginPage.text);
        });

        it('serves the admin sign-in form with no CSRF signing secret, and warns (SCAF-7)', () => {
            assertEqual(200, login.status);
            assertMatches('CSRF_TOKEN_SIGNING_SECRET is not set', booted.logLines.join('\n'));
        });

        it('opens the plugin\'s routes with no deploy key', () => {
            assertEqual(200, environment.status);
            assertEqual(
                JSON.stringify({ target: 'node', environment: 'development', buildId: null }),
                JSON.stringify(environment.body),
            );
        });
    });

    // Nothing listens: the Worker is called directly. The write test isn't
    // run here: it waits a real second through the Workers scheduler, which
    // only Cloudflare has. The Cloudflare factories run every test against
    // fakes in test/test-app/integration-probe/.
    describe('in production as a Worker against fakes', ({ before, after, it }) => {
        let used;
        let objectStoreUse;
        let jobQueueUse;
        let adminPanelUse;
        let logLines;
        const platformChecks = [];

        // A Worker has this global, and object-store's adapter reads it when
        // the Worker boots.
        const realFixedLengthStream = globalThis.FixedLengthStream;

        before(async () => {
            globalThis.FixedLengthStream = FakeFixedLengthStream;

            const modulePath = path.join(project.directory, 'plugins/job-queue/adapters/cloudflare/lib/job-queue-store-core.js');
            const { default: JobQueueStoreCore } = await import(pathToFileURL(modulePath).href);
            let jobQueueObject;

            const booted = bootOnCloudflare(project, {
                env: {
                    ENVIRONMENT: 'production',
                    BUILD_ID,
                    DEPLOY_KEY_HASH,
                    CSRF_TOKEN_SIGNING_SECRET,
                    ADMIN_BOOTSTRAP_TOKEN,
                    DOCUMENT_STORE: createFakeD1Database(),
                    FILES_BUCKET: createFakeR2Bucket(),
                    MEDIA_BUCKET: createFakeR2Bucket(),
                    JOB_QUEUE_DURABLE_OBJECT: createFakeDurableObjectNamespace((state) => {
                        jobQueueObject = { state, object: new JobQueueStoreCore({ ctx: state, env: booted.env }) };

                        return jobQueueObject.object;
                    }),
                    // The probe's own Durable Object, under the binding
                    // name its manifest defaults to.
                    INTEGRATION_PROBE_SQL_STORE: createFakeDurableObjectNamespace((state) => {
                        return new IntegrationProbeSqlStoreCore({ ctx: state, env: {} });
                    }),
                },
            });

            used = await useProbe(booted.fetch, booted.origin, [ READ_TEST ]);
            objectStoreUse = await useObjectStore(booted.fetch, booted.origin);

            jobQueueUse = await useJobQueue(booted.fetch, booted.origin, async () => {
                const fired = await fireFakeAlarm({ ...jobQueueObject, now: () => Date.now() });

                assertEqual(null, fired.error);
            });

            for (const name of PLATFORM_CHECKS) {
                const response = await booted.fetch(`${ booted.origin }${ PLATFORM_CHECKS_PATHNAME }/${ name }`, {
                    method: 'POST',
                    headers: { authorization: `Bearer ${ DEPLOY_KEY }` },
                });

                platformChecks.push({ name, status: response.status, body: await response.json() });
            }

            // Last: a publish ends the 503 the probe's tests look for.
            await publishContent({
                baseUrl: booted.origin,
                deployKey: DEPLOY_KEY,
                files: await readTestAppContent(),
                pluginContentRoots: PLUGIN_CONTENT_ROOTS,
                templateHelpers: project.cloudflareRegistry.templateHelpers,
                fetch: booted.fetch,
            });

            adminPanelUse = await useAdminPanel(booted.fetch, booted.origin);
            logLines = booted.logLines;
        });

        after(() => {
            if (realFixedLengthStream === undefined) {
                delete globalThis.FixedLengthStream;
            } else {
                globalThis.FixedLengthStream = realFixedLengthStream;
            }
        });

        it('takes and serves an image, and a File through its life (DATA-3, DATA-5)', () => {
            assertObjectStore(objectStoreUse);
        });

        it('takes a job, runs it in an alarm, and shows it to the deploy key only (DATA-4, ADM-12)', () => {
            assertJobQueue(jobQueueUse);
        });

        it('creates the first administrator once, and shows a signed-in user the page the plugin adds to the panel (ADM-1)', () => {
            assertAdminPanel(adminPanelUse, { target: 'cloudflare', logLines });
        });

        it('runs a probe test with the deploy key, refuses without it, and says what it is', () => {
            assertProbe(used, 'cloudflare');
        });

        // One check on a KV binding, one inside the plugin's Durable
        // Object, and the one that compares the two environments.
        it('runs platform checks through the route, as the expectations say', () => {
            for (const { name, status, body } of platformChecks) {
                assertEqual(200, status, name);
                assertEqual(name, body.name);
                assertEqual('', comparePlatformObservation(name, body.observation).join('; '), name);
            }
        });
    });
}, TIMEOUT);
