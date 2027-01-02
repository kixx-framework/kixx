import { describe } from 'kixx-test';
import {
    assert,
    assertEqual,
    assertMatches,
    assertUndefined,
} from 'kixx-assert';

import {
    validatePluginManifest,
    validateAppManifest,
    resolveInstallation,
} from '../../../kixx/tooling/mod.js';


function makeCore(overrides) {
    const manifest = Object.assign({
        name: 'kixx',
        version: '7.0.0-alpha.0',
        description: 'Kixx core.',
        services: [ 'KeyValueStore' ],
        lifecycle: [ './hyperview/plugin.js' ],
        adapters: {
            node: {
                lifecycle: [ './adapters/node/key-value-store/plugin.js' ],
                loggerWriter: './adapters/node/logger-writer/lib/logger-writer.js',
                serverRequest: './adapters/node/server-request/lib/server-request.js',
            },
            cloudflare: {
                lifecycle: [ './adapters/cloudflare/key-value-store/plugin.js' ],
                loggerWriter: './adapters/cloudflare/logger-writer/lib/logger-writer.js',
                serverRequest: './adapters/cloudflare/server-request/lib/server-request.js',
            },
        },
        config: {
            keys: [ 'HYPERVIEW', 'KEY_VALUE_STORE' ],
            defaults: {
                all: { HYPERVIEW: { useTemplateCache: false, ttlSeconds: 86400 } },
                cloudflare: {
                    HYPERVIEW: { ttlSeconds: 60 },
                    KEY_VALUE_STORE: { bindingName: 'KEY_VALUE_STORE' },
                },
            },
        },
        cloudflare: {
            kvNamespaces: [ { config: 'KEY_VALUE_STORE' } ],
        },
    }, overrides);

    return validatePluginManifest(manifest, { file: 'kixx/plugin.json', isCore: true });
}

function makePlugin(name, overrides) {
    const manifest = Object.assign({
        name,
        version: '7.0.0',
        core: '7.0.0',
        description: `The ${ name } plugin.`,
    }, overrides);

    return validatePluginManifest(manifest, { file: `plugins/${ name }/plugin.json`, directoryName: name });
}

function makeApp(secrets, templateHelpers, migrations, jobs, permissions) {
    return validateAppManifest({ secrets, templateHelpers, migrations, jobs, permissions }, { file: 'app/app.json' });
}

function migration(id) {
    return { id, module: `./migrations/${ id }.js` };
}

function job(name) {
    return { name, module: `./jobs/${ name }.js` };
}

function permission(role, resource) {
    return { role, grants: [ { action: '*', resource } ] };
}

function panelRoute(name) {
    return { module: `./panel-${ name }.js`, mount: `/${ name }`, name };
}

function navigationItem(path) {
    return { group: 'content', label: 'A page', description: 'Shows a page.', path };
}

// A plugin that hosts a panel, with its own page and link.
function makeHost(name, overrides) {
    return makePlugin(name, {
        adminPanel: {
            shell: { module: './shell.js', mount: '/admin', name: 'admin-panel' },
            routes: [ panelRoute(`${ name }-page`) ],
            navigation: [ navigationItem(`/${ name }-page`) ],
            ...overrides,
        },
    });
}

// A plugin that uses every part of a manifest the model reads.
function makeVisits(overrides) {
    return makePlugin('visits', Object.assign({
        services: [ 'Visits' ],
        lifecycle: [ './plugin.js' ],
        adapters: {
            node: { lifecycle: [ './adapters/node/plugin.js' ] },
            cloudflare: { lifecycle: [ './adapters/cloudflare/plugin.js' ] },
        },
        config: {
            keys: [ 'VISITS' ],
            defaults: {
                all: { VISITS: { greeting: 'hello', store: 'memory' } },
                node: { VISITS: { store: 'sqlite' } },
                cloudflare: { VISITS: { durableObject: { bindingName: 'VISITS_DURABLE_OBJECT' } } },
            },
        },
        secrets: [
            { name: 'VISITS_SIGNING_SECRET', description: 'Signs visit tokens.' },
            { name: 'VISITS_DEBUG_TOKEN', required: false, description: 'Unlocks debug output.' },
        ],
        cloudflare: {
            durableObjects: [
                { className: 'VisitsStore', module: './adapters/cloudflare/lib/visits-store.js', config: 'VISITS.durableObject' },
            ],
        },
        routes: [
            { module: './routes.js', mount: '/visits', name: 'visits' },
            { module: './root-routes.js' },
        ],
        content: { pagesDirectory: './pages' },
        whenInstalled: {
            admin: {
                lifecycle: [ './admin-plugin.js' ],
                routes: [ { module: './admin-routes.js', mount: '/admin/visits', name: 'admin-visits' } ],
                content: { templatesDirectory: './admin-templates' },
            },
        },
    }, overrides));
}

function resolve(plugins, options) {
    return resolveInstallation(Object.assign({ core: makeCore(), plugins }, options));
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function names(installation) {
    return installation.entries.map((entry) => entry.name).join(',');
}

function modules(lifecycle) {
    return lifecycle.map((record) => `${ record.owner }:${ record.module }`).join(',');
}

function assertProblems(caught, expected) {
    assert(caught, 'expected an error to be thrown');
    assertEqual('ValidationError', caught.name);
    assertEqual(expected.join(' | '), caught.errors.map((problem) => problem.message).join(' | '));
    assertEqual(`Invalid plugin installation: ${ expected.join('; ') }`, caught.message);
}


describe('resolveInstallation', ({ describe }) => {

    describe('order', ({ it }) => {
        function makePlugins() {
            return [
                makePlugin('zebra'),
                makePlugin('alpha', { dependencies: [ 'zebra' ] }),
                makePlugin('beta'),
                makePlugin('mid', { dependencies: [ 'alpha', 'beta' ] }),
            ];
        }

        it('puts core first with no plugins', () => {
            assertEqual('kixx', names(resolve([])));
        });

        it('puts each dependency before its dependents and breaks ties by name', () => {
            assertEqual('kixx,beta,zebra,alpha,mid', names(resolve(makePlugins())));
        });

        it('gives the same model for the same manifests in any order', () => {
            const expected = JSON.stringify(resolve(makePlugins()));
            const [ zebra, alpha, beta, mid ] = makePlugins();

            assertEqual(expected, JSON.stringify(resolve([ mid, beta, alpha, zebra ])));
            assertEqual(expected, JSON.stringify(resolve([ beta, mid, zebra, alpha ])));
        });

        it('does not reorder the list it is given', () => {
            const plugins = makePlugins();

            resolve(plugins);

            assertEqual('zebra,alpha,beta,mid', plugins.map((manifest) => manifest.name).join(','));
        });

        it('returns a deeply frozen model', () => {
            const installation = resolve([ makeVisits(), makePlugin('admin') ]);

            assert(Object.isFrozen(installation));
            assert(Object.isFrozen(installation.entries));
            assert(Object.isFrozen(installation.entries[1].manifest.lifecycle));
            assert(Object.isFrozen(installation.targets.node.lifecycle[0]));
            assert(Object.isFrozen(installation.targets.cloudflare.configDefaults.VISITS.durableObject));
            assert(Object.isFrozen(installation.secrets[0]));
            assert(Object.isFrozen(installation.routes[0]));
            assert(Object.isFrozen(installation.contentRoots[0]));
            assert(Object.isFrozen(installation.durableObjects[0]));
            assert(Object.isFrozen(installation.kvNamespaces[0]));
        });
    });

    describe('whenInstalled', ({ it }) => {
        it('merges a block when its plugin is installed', () => {
            const installation = resolve([ makeVisits(), makePlugin('admin') ]);
            const { manifest } = installation.entries.find((entry) => entry.name === 'visits');

            assertEqual('./plugin.js,./admin-plugin.js', manifest.lifecycle.join(','));
            assertEqual('./routes.js,./root-routes.js,./admin-routes.js', manifest.routes.map((route) => route.module).join(','));
            assertEqual(2, manifest.contentRoots.length);
            assertEqual('./pages', manifest.contentRoots[0].pagesDirectory);
            assertEqual('./admin-templates', manifest.contentRoots[1].templatesDirectory);
        });

        it('leaves a block out when its plugin is not installed', () => {
            const installation = resolve([ makeVisits() ]);
            const { manifest } = installation.entries[1];

            assertEqual('./plugin.js', manifest.lifecycle.join(','));
            assertEqual('./routes.js,./root-routes.js', manifest.routes.map((route) => route.module).join(','));
            assertEqual(1, manifest.contentRoots.length);
            assertEqual(1, installation.contentRoots.length);
            assertEqual('/visits', installation.routes.filter((route) => route.mount).map((route) => route.mount).join(','));
        });

        it('merges blocks in name order, whatever the manifest\'s key order', () => {
            const visits = makePlugin('visits', {
                whenInstalled: {
                    studio: { lifecycle: [ './studio.js' ] },
                    admin: { lifecycle: [ './admin.js' ] },
                },
            });

            const installation = resolve([ visits, makePlugin('studio'), makePlugin('admin') ]);

            assertEqual('visits:./admin.js,visits:./studio.js', modules(installation.targets.node.lifecycle.slice(-2)));
        });

        it('runs a module once when a block lists one the plugin already runs', () => {
            const visits = makePlugin('visits', {
                lifecycle: [ './plugin.js' ],
                whenInstalled: { admin: { lifecycle: [ './plugin.js', './admin.js' ] } },
            });

            const installation = resolve([ visits, makePlugin('admin') ]);

            assertEqual(
                'kixx:./hyperview/plugin.js,kixx:./adapters/node/key-value-store/plugin.js,visits:./plugin.js,visits:./admin.js',
                modules(installation.targets.node.lifecycle),
            );
        });
    });

    describe('the model', ({ it }) => {
        function resolveExample() {
            return resolve([ makeVisits(), makePlugin('admin', { secrets: [ { name: 'ADMIN_SECRET', description: 'Signs forms.' } ] }) ], {
                app: makeApp([ { name: 'SUPPORT_TOKEN', required: false, description: 'Lets support staff sign in.' } ]),
            });
        }

        it('lists each target\'s lifecycle modules in the order they run', () => {
            const { targets } = resolveExample();

            assertEqual(
                [
                    'kixx:./hyperview/plugin.js',
                    'kixx:./adapters/node/key-value-store/plugin.js',
                    'visits:./plugin.js',
                    'visits:./admin-plugin.js',
                    'visits:./adapters/node/plugin.js',
                ].join(','),
                modules(targets.node.lifecycle),
            );

            assertEqual(
                [
                    'kixx:./hyperview/plugin.js',
                    'kixx:./adapters/cloudflare/key-value-store/plugin.js',
                    'visits:./plugin.js',
                    'visits:./admin-plugin.js',
                    'visits:./adapters/cloudflare/plugin.js',
                ].join(','),
                modules(targets.cloudflare.lifecycle),
            );
        });

        it('names core\'s logger writer and server request for each target', () => {
            const { targets } = resolveExample();

            assertEqual('./adapters/node/logger-writer/lib/logger-writer.js', targets.node.loggerWriter);
            assertEqual('./adapters/node/server-request/lib/server-request.js', targets.node.serverRequest);
            assertEqual('./adapters/cloudflare/logger-writer/lib/logger-writer.js', targets.cloudflare.loggerWriter);
            assertEqual('./adapters/cloudflare/server-request/lib/server-request.js', targets.cloudflare.serverRequest);
        });

        it('merges each target\'s config defaults over the defaults for all targets', () => {
            const { targets } = resolveExample();

            assertEqual(
                JSON.stringify({
                    HYPERVIEW: { useTemplateCache: false, ttlSeconds: 86400 },
                    VISITS: { greeting: 'hello', store: 'sqlite' },
                }),
                JSON.stringify(targets.node.configDefaults),
            );

            assertEqual(
                JSON.stringify({
                    HYPERVIEW: { useTemplateCache: false, ttlSeconds: 60 },
                    KEY_VALUE_STORE: { bindingName: 'KEY_VALUE_STORE' },
                    VISITS: { greeting: 'hello', store: 'memory', durableObject: { bindingName: 'VISITS_DURABLE_OBJECT' } },
                }),
                JSON.stringify(targets.cloudflare.configDefaults),
            );
        });

        it('lists the secrets in entry order with the app\'s last', () => {
            const { secrets } = resolveExample();

            assertEqual(
                JSON.stringify([
                    { owner: 'admin', name: 'ADMIN_SECRET', required: true, description: 'Signs forms.' },
                    { owner: 'visits', name: 'VISITS_SIGNING_SECRET', required: true, description: 'Signs visit tokens.' },
                    { owner: 'visits', name: 'VISITS_DEBUG_TOKEN', required: false, description: 'Unlocks debug output.' },
                    { owner: 'app', name: 'SUPPORT_TOKEN', required: false, description: 'Lets support staff sign in.' },
                ]),
                JSON.stringify(secrets),
            );
        });

        it('lists the routes in entry order, a plugin\'s own before its whenInstalled routes', () => {
            const { routes } = resolveExample();

            assertEqual(
                JSON.stringify([
                    { owner: 'visits', module: './routes.js', mount: '/visits', name: 'visits' },
                    { owner: 'visits', module: './root-routes.js' },
                    { owner: 'visits', module: './admin-routes.js', mount: '/admin/visits', name: 'admin-visits' },
                ]),
                JSON.stringify(routes),
            );
            assertUndefined(routes[1].mount);
        });

        it('lists the content roots, the Durable Object classes, and the KV namespaces with their owners', () => {
            const installation = resolveExample();

            assertEqual(
                JSON.stringify([
                    { owner: 'visits', pagesDirectory: './pages' },
                    { owner: 'visits', templatesDirectory: './admin-templates' },
                ]),
                JSON.stringify(installation.contentRoots),
            );

            assertEqual(
                JSON.stringify([
                    {
                        owner: 'visits',
                        className: 'VisitsStore',
                        module: './adapters/cloudflare/lib/visits-store.js',
                        config: 'VISITS.durableObject',
                    },
                ]),
                JSON.stringify(installation.durableObjects),
            );

            assertEqual(JSON.stringify([ { owner: 'kixx', config: 'KEY_VALUE_STORE' } ]), JSON.stringify(installation.kvNamespaces));
        });

        it('lists the D1 databases with their owners, in entry order', () => {
            const database = (key) => ({
                config: { keys: [ key ] },
                cloudflare: { d1Databases: [ { config: `${ key }.database` } ] },
            });

            const installation = resolve([ makePlugin('visits', database('VISITS')), makePlugin('admin', database('ADMIN')) ]);

            assertEqual(
                JSON.stringify([ { owner: 'admin', config: 'ADMIN.database' }, { owner: 'visits', config: 'VISITS.database' } ]),
                JSON.stringify(installation.d1Databases),
            );

            assert(Object.isFrozen(installation.d1Databases[0]));
        });

        it('lists the R2 bucket maps with their owners, in entry order (PLUG-1)', () => {
            const buckets = (key, entry) => ({
                config: { keys: [ key ], defaults: { cloudflare: { [key]: { buckets: { media: {} } } } } },
                cloudflare: { r2Buckets: [ { configMap: `${ key }.buckets`, ...entry } ] },
            });

            const installation = resolve([
                makePlugin('visits', buckets('VISITS')),
                makePlugin('admin', buckets('ADMIN', { shared: [ 'media' ] })),
            ]);

            assertEqual(
                JSON.stringify([
                    { owner: 'admin', configMap: 'ADMIN.buckets', shared: [ 'media' ] },
                    { owner: 'visits', configMap: 'VISITS.buckets', shared: [] },
                ]),
                JSON.stringify(installation.r2Buckets),
            );

            assert(Object.isFrozen(installation.r2Buckets[0].shared));
        });

        it('lists the migrations of the plugins and the app with their owners, sorted by id', () => {
            const installation = resolve(
                [
                    makePlugin('visits', { migrations: [ migration('2026-12-20-b'), migration('2026-12-10-a') ] }),
                    makePlugin('admin', { migrations: [ migration('2026-12-15-c') ] }),
                ],
                { app: makeApp([], [], [ migration('2026-12-12-d') ]) },
            );

            assertEqual(
                'visits:2026-12-10-a,app:2026-12-12-d,admin:2026-12-15-c,visits:2026-12-20-b',
                installation.migrations.map((m) => `${ m.owner }:${ m.id }`).join(','),
            );

            assertEqual('./migrations/2026-12-12-d.js', installation.migrations[1].module);
            assert(Object.isFrozen(installation.migrations[0]));
        });

        it('lists the jobs of the plugins and the app with their owners, sorted by name', () => {
            const installation = resolve(
                [
                    makePlugin('visits', { jobs: [ job('d-job'), job('a-job') ] }),
                    makePlugin('admin', { jobs: [ job('c-job') ] }),
                ],
                { app: makeApp([], [], [], [ job('b-job') ]) },
            );

            assertEqual(
                'visits:a-job,app:b-job,admin:c-job,visits:d-job',
                installation.jobs.map((item) => `${ item.owner }:${ item.name }`).join(','),
            );

            assertEqual('./jobs/b-job.js', installation.jobs[1].module);
            assert(Object.isFrozen(installation.jobs[0]));
        });

        it('lists the grants of core, the plugins in lifecycle order, and the app, one role shared', () => {
            const installation = resolveInstallation({
                core: makeCore({ permissions: [ permission('developer', 'core') ] }),
                plugins: [
                    // Named first, and last by its dependency.
                    makePlugin('admin', {
                        dependencies: [ 'visits' ],
                        permissions: [ permission('editor', 'admin'), permission('developer', 'admin') ],
                    }),
                    makePlugin('visits', { permissions: [ permission('developer', 'visits') ] }),
                ],
                app: makeApp([], [], [], [], [ permission('developer', 'app') ]),
            });

            assertEqual(
                'kixx:developer,visits:developer,admin:editor,admin:developer,app:developer',
                installation.permissions.map((item) => `${ item.owner }:${ item.role }`).join(','),
            );

            assertEqual('app', installation.permissions[4].grants[0].resource);
            assertEqual('owner,role,grants', Object.keys(installation.permissions[0]).join(','));
            assert(Object.isFrozen(installation.permissions[0].grants[0]));
        });

        it('lists the admin panel\'s routes and navigation: the shell\'s owner, the other plugins, the app', () => {
            const installation = resolve(
                [
                    makePlugin('zebra', { adminPanel: { routes: [ panelRoute('zebra') ], navigation: [ navigationItem('/zebra') ] } }),
                    makeHost('visits'),
                    makePlugin('admin', { adminPanel: { routes: [ panelRoute('admin') ], navigation: [ navigationItem('/admin') ] } }),
                ],
                {
                    app: validateAppManifest({
                        adminPanel: { routes: [ panelRoute('app') ], navigation: [ navigationItem('/app') ] },
                    }, { file: 'app/app.json' }),
                },
            );

            const { shell, routes, navigation } = installation.adminPanel;

            assertEqual('visits:/admin:admin-panel', `${ shell.owner }:${ shell.mount }:${ shell.name }`);
            assertEqual('visits,admin,zebra,app', routes.map(({ owner }) => owner).join(','));
            assertEqual('/visits-page,/admin,/zebra,/app', navigation.map(({ path }) => path).join(','));
            assertEqual('owner,group,label,description,path', Object.keys(navigation[0]).join(','));
            assert(Object.isFrozen(navigation[0]));
        });

        it('keeps entry order in the admin panel when no plugin hosts one', () => {
            const installation = resolve([
                makePlugin('visits', { adminPanel: { navigation: [ navigationItem('/visits') ] } }),
                makePlugin('admin', { adminPanel: { navigation: [ navigationItem('/admin') ] } }),
            ]);

            assertEqual(null, installation.adminPanel.shell);
            assertEqual('admin,visits', installation.adminPanel.navigation.map(({ owner }) => owner).join(','));
        });

        it('lists the template helper names of core, the plugins, and the app, sorted, each once', () => {
            const installation = resolveInstallation({
                core: makeCore({ templateHelpers: [ 'if', 'each', 'formatDate' ] }),
                plugins: [
                    makePlugin('visits', { templateHelpers: [ 'visitCount', 'formatDate' ] }),
                    makePlugin('admin', { templateHelpers: [ 'Ordinal', '_private' ] }),
                ],
                app: makeApp([], [ 'initials', 'each' ]),
            });

            // Code unit order: capitals, then the underscore, then lowercase.
            assertEqual('Ordinal,_private,each,formatDate,if,initials,visitCount', installation.templateHelpers.join(','));
            assert(Object.isFrozen(installation.templateHelpers));
        });

        it('resolves without an app manifest', () => {
            const installation = resolve([]);

            assertEqual(0, installation.secrets.length);
            assertEqual(0, installation.routes.length);
            assertEqual(0, installation.templateHelpers.length);
            assertEqual(0, installation.migrations.length);
            assertEqual(0, installation.jobs.length);
            assertEqual(0, installation.permissions.length);
            assertEqual('{"shell":null,"routes":[],"navigation":[]}', JSON.stringify(installation.adminPanel));
            assertEqual(0, installation.d1Databases.length);
            assertEqual(0, installation.r2Buckets.length);
        });
    });

    describe('core versions', ({ it }) => {
        function resolveWith(coreVersion, pluginCore) {
            return resolveInstallation({
                core: makeCore({ version: coreVersion }),
                plugins: [ makePlugin('visits', { core: pluginCore }) ],
            });
        }

        it('accepts a plugin whose core is the same version, ignoring a prerelease tag', () => {
            assertEqual('kixx,visits', names(resolveWith('7.0.0-alpha.0', '7.0.0')));
        });

        it('accepts a plugin whose core is older within the same major version', () => {
            assertEqual('kixx,visits', names(resolveWith('7.2.1', '7.0.0')));
            assertEqual('kixx,visits', names(resolveWith('7.2.1', '7.2.0')));
            assertEqual('kixx,visits', names(resolveWith('7.10.0', '7.9.5')));
        });

        it('rejects a plugin whose core is newer', () => {
            const caught = catchError(() => resolveWith('7.2.1', '7.3.0'));

            assertProblems(caught, [ 'plugin "visits" needs core 7.3.0 or a later 7.x version, but core is 7.2.1' ]);
        });

        it('rejects a plugin whose core is a newer patch', () => {
            const caught = catchError(() => resolveWith('7.2.1', '7.2.2'));

            assertProblems(caught, [ 'plugin "visits" needs core 7.2.2 or a later 7.x version, but core is 7.2.1' ]);
        });

        it('rejects a plugin whose core has another major version', () => {
            const newer = catchError(() => resolveWith('7.9.0', '8.0.0'));
            const older = catchError(() => resolveWith('7.9.0', '6.0.0'));

            assertProblems(newer, [ 'plugin "visits" needs core 8.0.0 or a later 8.x version, but core is 7.9.0' ]);
            assertProblems(older, [ 'plugin "visits" needs core 6.0.0 or a later 6.x version, but core is 7.9.0' ]);
        });
    });

    describe('problems', ({ it }) => {
        it('reports a dependency that is not installed', () => {
            const caught = catchError(() => resolve([ makePlugin('visits', { dependencies: [ 'admin' ] }) ]));

            assertProblems(caught, [ 'plugin "visits" depends on "admin", which is not installed' ]);
        });

        it('reports a dependency cycle, naming only the plugins in it', () => {
            const caught = catchError(() => resolve([
                makePlugin('alpha', { dependencies: [ 'beta' ] }),
                makePlugin('beta', { dependencies: [ 'gamma' ] }),
                makePlugin('gamma', { dependencies: [ 'alpha' ] }),
                makePlugin('delta', { dependencies: [ 'alpha' ] }),
                makePlugin('free'),
            ]));

            assertProblems(caught, [ 'plugins alpha, beta and gamma depend on each other in a cycle' ]);
        });

        it('reports a service in two manifests', () => {
            const caught = catchError(() => resolve([ makePlugin('visits', { services: [ 'KeyValueStore' ] }) ]));

            assertProblems(caught, [ 'service "KeyValueStore" is provided by kixx and visits' ]);
        });

        it('reports a config key in two manifests', () => {
            const caught = catchError(() => resolve([ makePlugin('visits', { config: { keys: [ 'HYPERVIEW' ] } }) ]));

            assertProblems(caught, [ 'config key "HYPERVIEW" is owned by kixx and visits' ]);
        });

        it('reports a secret in two manifests', () => {
            const secrets = [ { name: 'SHARED_SECRET', description: 'Shared.' } ];
            const caught = catchError(() => resolve([ makePlugin('admin', { secrets }), makePlugin('visits', { secrets }) ]));

            assertProblems(caught, [ 'secret "SHARED_SECRET" is declared by admin and visits' ]);
        });

        it('reports a secret the app declares again', () => {
            const secrets = [ { name: 'SHARED_SECRET', description: 'Shared.' } ];
            const caught = catchError(() => resolve([ makePlugin('visits', { secrets }) ], { app: makeApp(secrets) }));

            assertProblems(caught, [ 'secret "SHARED_SECRET" is declared by visits and the app' ]);
        });

        it('reports a migration id two plugins declare', () => {
            const migrations = [ migration('2026-12-17-shared') ];
            const caught = catchError(() => resolve([ makePlugin('admin', { migrations }), makePlugin('visits', { migrations }) ]));

            assertProblems(caught, [ 'migration id "2026-12-17-shared" is declared by admin and visits' ]);
        });

        it('reports a migration id a plugin and the app declare', () => {
            const migrations = [ migration('2026-12-17-shared') ];
            const caught = catchError(() => resolve([ makePlugin('visits', { migrations }) ], { app: makeApp([], [], migrations) }));

            assertProblems(caught, [ 'migration id "2026-12-17-shared" is declared by visits and the app' ]);
        });

        it('reports a job name two plugins declare', () => {
            const jobs = [ job('send-digest') ];
            const caught = catchError(() => resolve([ makePlugin('admin', { jobs }), makePlugin('visits', { jobs }) ]));

            assertProblems(caught, [ 'job name "send-digest" is declared by admin and visits' ]);
        });

        it('reports a job name a plugin and the app declare', () => {
            const jobs = [ job('send-digest') ];
            const caught = catchError(() => resolve([ makePlugin('visits', { jobs }) ], { app: makeApp([], [], [], jobs) }));

            assertProblems(caught, [ 'job name "send-digest" is declared by visits and the app' ]);
        });

        it('allows a template helper name in several manifests', () => {
            const templateHelpers = [ 'formatMoney' ];

            const installation = resolve(
                [ makePlugin('admin', { templateHelpers }), makePlugin('visits', { templateHelpers }) ],
                { app: makeApp([], templateHelpers) },
            );

            assertEqual('formatMoney', installation.templateHelpers.join(','));
        });

        it('reports a Durable Object class in two manifests', () => {
            function makeWithClass(name, key) {
                return makePlugin(name, {
                    config: { keys: [ key ] },
                    cloudflare: { durableObjects: [ { className: 'SharedStore', module: './store.js', config: key } ] },
                });
            }

            const caught = catchError(() => resolve([ makeWithClass('admin', 'ADMIN'), makeWithClass('visits', 'VISITS') ]));

            assertProblems(caught, [ 'Durable Object class "SharedStore" is declared by admin and visits' ]);
        });

        it('reports a route mount used twice', () => {
            const caught = catchError(() => resolve([
                makePlugin('admin', { routes: [ { module: './routes.js', mount: '/shared', name: 'admin' } ] }),
                makePlugin('visits', { routes: [ { module: './routes.js', mount: '/shared', name: 'visits' } ] }),
            ]));

            assertProblems(caught, [ 'route mount "/shared" is used by admin and visits' ]);
        });

        it('reports a route name used twice, also within one manifest', () => {
            const caught = catchError(() => resolve([
                makePlugin('visits', {
                    routes: [
                        { module: './a.js', mount: '/a', name: 'visits' },
                        { module: './b.js', mount: '/b', name: 'visits' },
                    ],
                }),
            ]));

            assertProblems(caught, [ 'route name "visits" is used by visits more than once' ]);
        });

        it('counts a merged whenInstalled route', () => {
            const caught = catchError(() => resolve([
                makePlugin('admin', { routes: [ { module: './routes.js', mount: '/admin', name: 'admin' } ] }),
                makePlugin('visits', {
                    whenInstalled: { admin: { routes: [ { module: './admin-routes.js', mount: '/admin', name: 'admin-visits' } ] } },
                }),
            ]));

            assertProblems(caught, [ 'route mount "/admin" is used by admin and visits' ]);
        });

        it('reports two admin panel shells', () => {
            const shell = { module: './shell.js', mount: '/other', name: 'other' };
            const caught = catchError(() => resolve([ makeHost('admin'), makeHost('visits', { shell }) ]));

            assertProblems(caught, [ 'the admin panel shell is declared by admin and visits' ]);
        });

        it('reports an admin panel route mount and name used twice, naming both owners', () => {
            const adminPanel = { routes: [ { module: './panel.js', mount: '/shared', name: 'shared' } ] };
            const app = validateAppManifest({ adminPanel }, { file: 'app/app.json' });

            // With a shell or without one.
            for (const plugins of [ [ makeHost('admin') ], [] ]) {
                const caught = catchError(() => resolve([ ...plugins, makePlugin('visits', { adminPanel }) ], { app }));

                assertProblems(caught, [
                    'admin panel route mount "/shared" is used by visits and the app',
                    'admin panel route name "shared" is used by visits and the app',
                ]);
            }
        });

        it('reports a shell whose mount and name clash with a top-level route\'s', () => {
            const caught = catchError(() => resolve([
                makeHost('admin'),
                makePlugin('visits', { routes: [ { module: './routes.js', mount: '/admin', name: 'admin-panel' } ] }),
            ]));

            assertProblems(caught, [
                'route mount "/admin" is used by visits and admin',
                'route name "admin-panel" is used by visits and admin',
            ]);
        });

        it('reports another plugin\'s top-level route under the admin panel\'s mount', () => {
            for (const mount of [ '/admin/visits', '/Admin/visits', '/ADMIN', '/admin{/visits}', '/admin/' ]) {
                const visits = makePlugin('visits', { routes: [ { module: './routes.js', mount, name: 'visits' } ] });
                const caught = catchError(() => resolve([ makeHost('admin'), visits ]));

                assertProblems(caught, [
                    `route mount "${ mount }" of visits is under the admin panel's "/admin", outside its sign-in check: declare the route in adminPanel.routes`,
                ]);

                // With no panel there is no check to be outside of.
                assertEqual(1, resolve([ visits ]).routes.length);
            }
        });

        it('allows a mount beside the panel\'s, and the host\'s own under it', () => {
            const host = makePlugin('admin', {
                routes: [ { module: './sign-in.js', mount: '/admin/sign-in', name: 'sign-in' } ],
                adminPanel: { shell: { module: './shell.js', mount: '/admin', name: 'admin-panel' } },
            });
            const visits = makePlugin('visits', {
                routes: [
                    { module: './a.js', mount: '/admin-api/v1/visits', name: 'visits-api' },
                    { module: './b.js', mount: '/visits/admin', name: 'visits' },
                ],
            });

            assertEqual(3, resolve([ host, visits ]).routes.length);
        });

        it('lets a panel route and a top-level route share a mount and a name', () => {
            const installation = resolve([
                makeHost('admin'),
                makePlugin('visits', {
                    routes: [ { module: './routes.js', mount: '/visits', name: 'visits' } ],
                    adminPanel: { routes: [ panelRoute('visits') ] },
                }),
            ]);

            assertEqual('/visits', installation.adminPanel.routes[1].mount);
        });

        it('allows any number of routes without a mount', () => {
            const installation = resolve([
                makePlugin('admin', { routes: [ { module: './routes.js' } ] }),
                makePlugin('visits', { routes: [ { module: './routes.js' }, { module: './more-routes.js' } ] }),
            ]);

            assertEqual(3, installation.routes.length);
        });

        it('reports every problem in one error', () => {
            const caught = catchError(() => resolve([
                makePlugin('alpha', { dependencies: [ 'beta', 'missing' ], core: '8.0.0' }),
                makePlugin('beta', { dependencies: [ 'alpha' ], services: [ 'KeyValueStore' ] }),
            ]));

            assertProblems(caught, [
                'plugin "alpha" depends on "missing", which is not installed',
                'plugins alpha and beta depend on each other in a cycle',
                'plugin "alpha" needs core 8.0.0 or a later 8.x version, but core is 7.0.0-alpha.0',
                'service "KeyValueStore" is provided by kixx and beta',
            ]);
            assertEqual(4, caught.errors.length);
            assertMatches('Invalid plugin installation: ', caught.message);
        });

        it('throws an AssertionError when plugins is not an Array', () => {
            const caught = catchError(() => resolveInstallation({ core: makeCore(), plugins: {} }));

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
        });
    });
});
