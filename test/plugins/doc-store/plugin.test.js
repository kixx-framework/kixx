import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import { validatePluginManifest } from '../../../kixx/tooling/plugin-manifest.js';
import { readInstallation } from '../../../kixx/tooling/generate-project-files.js';
import { renderRegistryFiles } from '../../../kixx/tooling/render-registries.js';
import { createProjectFileSystem } from '../../../kixx/adapters/node/tooling/lib/project-file-system.js';
import { readConfig } from '../../../kixx/config/read-config.js';
import { parseSecretsManifest } from '../../../kixx/config/secrets-manifest.js';
import { bootApplication } from '../../../kixx/context/boot-application.js';
import { createFakeD1Database } from '../../fakes/d1-database.js';
import { createFakeKVNamespace } from '../../fakes/workers-kv.js';
import { createFakeDurableObjectNamespace } from '../../fakes/durable-object.js';
import ContentAddressableIndexStoreCore from '../../../kixx/adapters/cloudflare/content-store/lib/content-addressable-index-store-core.js';


// The repository root is a project: core in kixx/, the plugins in plugins/.
// Only plugin directories with a plugin.json count, so it holds core and
// the first-party plugins that have one.
const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../../../', import.meta.url));
const MANIFEST_FILE = path.join(REPOSITORY_DIRECTORY, 'plugins/doc-store/plugin.json');

// What the other first-party plugins and core require outside development.
const BOOT_SECRETS = {
    DEPLOY_KEY_HASH: 'a'.repeat(64),
    CSRF_TOKEN_SIGNING_SECRET: 'a-csrf-secret-for-this-test',
};

class SilentLoggerWriter {
    write() {}
}

async function readRepositoryInstallation() {
    return readInstallation({ fileSystem: createProjectFileSystem(REPOSITORY_DIRECTORY) });
}

// The lifecycle modules of core and every first-party plugin for one target,
// in the order a generated registry lists them.
async function loadPlugins(installation, target) {
    const plugins = new Map();

    for (const { owner, module } of installation.targets[target].lifecycle) {
        const ownerDirectory = owner === 'kixx' ? 'kixx' : `plugins/${ owner }`;
        const file = path.join(REPOSITORY_DIRECTORY, ownerDirectory, module);
        plugins.set(`${ owner }:${ module }`, await import(pathToFileURL(file).href));
    }

    return plugins;
}

function readSecrets(installation) {
    return parseSecretsManifest(renderRegistryFiles(installation).get('example.env.secrets'));
}

function makeConfig(installation, target, environment, options) {
    const source = {
        name: 'doc-store-test',
        environments: { [environment]: { LOGGER: { level: 'error' } } },
    };

    return readConfig(source, environment, {
        defaults: installation.targets[target].configDefaults,
        resolveFilepath: options?.resolveFilepath,
    });
}

function makeCloudflareEnv(d1) {
    return {
        DOCUMENT_STORE: d1,
        KEY_VALUE_STORE: createFakeKVNamespace(),
        CA_STORE_KV_STORE: createFakeKVNamespace(),
        CA_STORE_DURABLE_OBJECT: createFakeDurableObjectNamespace((state) => {
            return new ContentAddressableIndexStoreCore({ ctx: state, env: {} });
        }),
    };
}

async function catchRejection(promise) {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    return null;
}


describe('doc-store plugin', ({ describe }) => {

    describe('manifest', ({ it }) => {
        it('validates with core\'s validator', () => {
            const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
            const validated = validatePluginManifest(manifest, {
                file: 'plugins/doc-store/plugin.json',
                directoryName: 'doc-store',
            });

            assertEqual('doc-store', validated.name);
            assertEqual(0, validated.secrets.length, 'declares no secret');
            assertEqual(1, validated.routes.length);
            assertEqual('/admin-api/v1/migrations', validated.routes[0].mount);
            assertEqual('admin-api-migrations', validated.routes[0].name);
            assertEqual(0, validated.migrations.length);
        });

        it('resolves with core\'s manifest, with its D1 database and no secret', async () => {
            const installation = await readRepositoryInstallation();

            assert(installation.entries.some(({ name }) => name === 'doc-store'));
            assertEqual(
                JSON.stringify([ { owner: 'doc-store', config: 'DOCUMENT_STORE' } ]),
                JSON.stringify(installation.d1Databases),
            );
            assertEqual(false, installation.secrets.some(({ owner }) => owner === 'doc-store'));

            const secretsManifest = renderRegistryFiles(installation).get('example.env.secrets');
            assertEqual(false, /doc-store|DOCUMENT_STORE/.test(secretsManifest), 'example.env.secrets has no doc-store entry');

            assertEqual('data/document-store.sqlite', installation.targets.node.configDefaults.DOCUMENT_STORE.path);
            assertEqual('DOCUMENT_STORE', installation.targets.cloudflare.configDefaults.DOCUMENT_STORE.bindingName);
        });
    });

    describe('boot on Node.js', ({ it, after }) => {
        const directories = [];

        after(async () => {
            for (const directory of directories) {
                await fsp.rm(directory, { recursive: true, force: true });
            }
        });

        it('opens the database on the first operation and closes it with the app', async () => {
            const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-doc-store-boot-'));
            directories.push(directory);

            const installation = await readRepositoryInstallation();
            const config = makeConfig(installation, 'node', 'production', {
                resolveFilepath: (filepath) => path.join(directory, filepath),
            });
            const databaseFile = path.join(directory, 'data/document-store.sqlite');

            const migrate = async () => ({ done: true, cursor: null, stats: {} });
            const { appContext } = bootApplication({
                env: { ...BOOT_SECRETS },
                config,
                LoggerWriter: SilentLoggerWriter,
                plugins: await loadPlugins(installation, 'node'),
                app: {},
                secrets: readSecrets(installation),
                migrations: [ { owner: 'app', id: '2026-12-17-seed', module: { description: 'Seeds.', migrate } } ],
            });

            assertEqual(false, fs.existsSync(databaseFile), 'register and initialize open no database');

            // The Migration ledger holds the declared migrations; none has run.
            const ledger = appContext.getCollection('Migration');
            assertEqual('app:2026-12-17-seed', ledger.registry.list().map(({ owner, id }) => `${ owner }:${ id }`).join(','));

            const store = appContext.getService('DocumentStore');
            const context = appContext.createRequestContext({});
            await store.put(context, { type: 'Note', id: 'n1', title: 'Hello' });

            assertEqual(true, fs.existsSync(databaseFile), 'the first operation opens it');
            assertEqual('Hello', (await store.get(context, 'Note', 'n1')).doc.title);

            // DocStoreDatabase runs SQL on the same database.
            const db = appContext.getService('DocStoreDatabase').getDatabase(context);
            assertEqual('n1', await db.prepare('SELECT id FROM documents WHERE type = ?').bind('Note').first('id'));

            await appContext.close();

            const error = await catchRejection(store.get(context, 'Note', 'n1'));
            assertEqual('AssertionError', error?.name);
            assertMatches('has been closed', error.message);

            const sqlError = await catchRejection(db.prepare('SELECT 1').all());
            assertEqual('AssertionError', sqlError?.name, 'closing the app closes the shared connection');
        });
    });

    describe('boot on Cloudflare', ({ it }) => {
        it('reads the D1 binding only when an operation runs', async () => {
            const installation = await readRepositoryInstallation();
            const d1 = createFakeD1Database();
            let prepareCount = 0;
            const binding = {
                prepare(sql) {
                    prepareCount += 1;
                    return d1.prepare(sql);
                },
                batch: (statements) => d1.batch(statements),
            };
            const env = Object.assign(makeCloudflareEnv(binding), BOOT_SECRETS);

            try {
                const { appContext } = bootApplication({
                    env,
                    config: makeConfig(installation, 'cloudflare', 'production'),
                    LoggerWriter: SilentLoggerWriter,
                    plugins: await loadPlugins(installation, 'cloudflare'),
                    app: {},
                    secrets: readSecrets(installation),
                });

                assertEqual(0, prepareCount, 'register and initialize touch no database');

                const store = appContext.getService('DocumentStore');
                const context = appContext.createRequestContext(env);
                await store.put(context, { type: 'Note', id: 'n1', title: 'Hello' });

                assert(prepareCount > 0, 'the first operation uses the binding');
                assertEqual('Hello', (await store.get(context, 'Note', 'n1')).doc.title);

                assertEqual(binding, appContext.getService('DocStoreDatabase').getDatabase(context));

                await appContext.close();
            } finally {
                d1.close();
            }
        });
    });

    describe('indexes', ({ it }) => {
        it('takes indexes from an app hook that runs after the plugin initialized', async () => {
            const installation = await readRepositoryInstallation();
            const d1 = createFakeD1Database();
            const env = makeCloudflareEnv(d1);

            try {
                const { appContext } = bootApplication({
                    env,
                    config: makeConfig(installation, 'cloudflare', 'development'),
                    LoggerWriter: SilentLoggerWriter,
                    plugins: await loadPlugins(installation, 'cloudflare'),
                    app: {
                        register(context) {
                            context.getService('DocumentStore').defineIndexes([ { name: 'by_title', jsonPath: '$.title' } ]);
                        },
                    },
                    secrets: readSecrets(installation),
                });

                const store = appContext.getService('DocumentStore');
                const context = appContext.createRequestContext(env);
                await store.put(context, { type: 'Note', id: 'n1', title: 'b' });
                await store.put(context, { type: 'Note', id: 'n2', title: 'a' });

                const { records } = await store.query(context, 'Note', { index: 'by_title' });
                assertEqual('n2,n1', records.map(({ id }) => id).join(','));

                await appContext.close();
            } finally {
                d1.close();
            }
        });
    });
});
