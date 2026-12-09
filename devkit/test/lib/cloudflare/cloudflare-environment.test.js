import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { readCloudflareEnvironment } from '../../../lib/cloudflare/cloudflare-environment.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';
import { parseJsonc, parseSecretsManifest } from '../../helpers/fake-parsers.js';


const PROJECT = '/work/my-site';
const CONFIG_FILEPATH = `${ PROJECT }/cloudflare-config.jsonc`;
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const TOKEN = `sentinel-token-${ Math.random().toString(16).slice(2) }`;
const ENV = Object.freeze({ CLOUDFLARE_API_TOKEN: TOKEN });

// Core's manifest, as readInstallation() resolves it.
function makeInstallation(extra) {
    return {
        kvNamespaces: [
            { owner: 'kixx', config: 'KEY_VALUE_STORE' },
            { owner: 'kixx', config: 'CONTENT_STORE.kvNamespace' },
            ...(extra?.kvNamespaces ?? []),
        ],
        durableObjects: [
            { owner: 'kixx', className: 'ContentAddressableIndexStore', module: 'x.js', config: 'CONTENT_STORE.durableObject' },
            ...(extra?.durableObjects ?? []),
        ],
        targets: {
            cloudflare: {
                configDefaults: mergeRecords({
                    KEY_VALUE_STORE: { bindingName: 'KEY_VALUE_STORE' },
                    CONTENT_STORE: {
                        kvNamespace: { bindingName: 'CA_STORE_KV_STORE' },
                        durableObject: { bindingName: 'CA_STORE_DURABLE_OBJECT' },
                    },
                }, extra?.configDefaults ?? {}),
            },
        },
    };
}

// The skeleton's production block, completed as `new` completes it.
function makeEnvironmentBlock(prefix = 'my-site') {
    return {
        WORKER: { name: prefix },
        KEY_VALUE_STORE: { namespaceName: `${ prefix }-key-value-store`, namespaceId: 'replace-with-key-value-namespace-id' },
        CONTENT_STORE: {
            kvNamespace: { namespaceName: `${ prefix }-content-store`, namespaceId: 'replace-with-content-namespace-id' },
        },
    };
}

function mergeRecords(base, override) {
    const result = { ...base };

    for (const [ key, value ] of Object.entries(override)) {
        const isObject = value && typeof value === 'object' && !Array.isArray(value);
        result[key] = isObject && result[key] && typeof result[key] === 'object' ? mergeRecords(result[key], value) : value;
    }

    return result;
}

function makeTooling(installation) {
    const readConfigCalls = [];

    const readConfig = (config, environment, options) => {
        readConfigCalls.push({ config, environment, options });
        return { env: mergeRecords(options.defaults, config.environments[environment]) };
    };

    return {
        readConfigCalls,
        tooling: {
            parseJsonc,
            parseSecretsManifest,
            readInstallation: async ({ fileSystem }) => {
                assertEqual(PROJECT, fileSystem.directory);
                return installation;
            },
        },
        createProjectFileSystem: (directory) => ({ directory }),
        loadConfigReader: async () => Object.freeze({ readConfig }),
    };
}

async function read(options) {
    const {
        environments = { production: makeEnvironmentBlock() },
        cloudflareConfig = { name: 'my-site', accountId: ACCOUNT_ID, environments },
        installation = makeInstallation(),
        secretsManifest = '# @required-outside-development\nDEPLOY_KEY_HASH=\n',
        environment = 'production',
        config = {},
        env = ENV,
        files,
    } = options ?? {};

    const fileSystem = createMemoryFileSystem(files ?? {
        [CONFIG_FILEPATH]: `// A comment\n${ JSON.stringify(cloudflareConfig, null, 4) }\n`,
        [`${ PROJECT }/example.env.secrets`]: secretsManifest,
    });
    const tooling = makeTooling(installation);

    const model = await readCloudflareEnvironment({
        projectDirectory: PROJECT,
        environment,
        tooling,
        config,
        secrets: {},
        env,
        fileSystem,
    });

    return { model, tooling };
}

async function catchRead(options) {
    try {
        await read(options);
    } catch (error) {
        return error;
    }
    return null;
}

function withBlock(change) {
    const block = makeEnvironmentBlock();
    change(block);
    return { production: block };
}


describe('cloudflare/readCloudflareEnvironment()', ({ it }) => {
    it('reads core\'s resources for production, merged over the manifests\' defaults', async () => {
        const { model, tooling } = await read();

        assertEqual('production', model.environment.name);
        assertEqual(CONFIG_FILEPATH, model.configFilepath);
        assertMatches('// A comment', model.configText);
        assertEqual('my-site', model.workerName);
        assertEqual(ACCOUNT_ID, model.credentials.accountId);
        assertEqual('KEY_VALUE_STORE,CA_STORE_KV_STORE', model.kvNamespaces.map(({ bindingName }) => bindingName).join(','));
        assertEqual('my-site-key-value-store', model.kvNamespaces[0].namespaceName);
        assertEqual(null, model.kvNamespaces[0].namespaceId);
        assertEqual('CONTENT_STORE.kvNamespace', model.kvNamespaces[1].config);
        assertEqual('CA_STORE_DURABLE_OBJECT', model.durableObjects[0].bindingName);
        assertEqual('ContentAddressableIndexStore', model.durableObjects[0].className);
        assertEqual('DEPLOY_KEY_HASH', model.secretsManifest.requiredOutsideDevelopment.join(','));
        assert(Object.isFrozen(model.kvNamespaces[0]), 'deeply frozen');

        // The project's own readConfig() merges, with the manifests' defaults.
        assertEqual(1, tooling.readConfigCalls.length);
        assertEqual('production', tooling.readConfigCalls[0].environment);
        assertEqual('KEY_VALUE_STORE', tooling.readConfigCalls[0].options.defaults.KEY_VALUE_STORE.bindingName);
    });

    it('reads a plugin\'s KV namespace and Durable Object, and a recorded id', async () => {
        const installation = makeInstallation({
            kvNamespaces: [ { owner: 'blog', config: 'BLOG.cache' } ],
            durableObjects: [ { owner: 'blog', className: 'BlogCounter', module: 'c.js', config: 'BLOG.counter' } ],
            configDefaults: { BLOG: { cache: { bindingName: 'BLOG_CACHE' }, counter: { bindingName: 'BLOG_COUNTER' } } },
        });
        const environments = withBlock((block) => {
            block.BLOG = { cache: { namespaceName: 'my-site-blog-cache', namespaceId: 'abc123' } };
        });

        const { model } = await read({ installation, environments });

        assertEqual('BLOG_CACHE', model.kvNamespaces[2].bindingName);
        assertEqual('abc123', model.kvNamespaces[2].namespaceId);
        assertEqual('blog', model.kvNamespaces[2].owner);
        assertEqual('BLOG_COUNTER', model.durableObjects[1].bindingName);
    });

    it('reads an environment named constructor', async () => {
        const environments = { production: makeEnvironmentBlock(), constructor: makeEnvironmentBlock('my-site-constructor') };
        const config = { app: { environments: { constructor: { branch: 'next' } } } };

        const { model } = await read({ environments, environment: 'constructor', config });

        assertEqual('my-site-constructor', model.workerName);
    });

    it('refuses a project with no cloudflare-config.jsonc', async () => {
        const error = await catchRead({ files: { [`${ PROJECT }/example.env.secrets`]: '' } });

        assertEqual('UsageError', error.name);
        assertMatches('wasn\'t created for Cloudflare', error.message);
        assertMatches('cloudflare-server.js', error.message);
    });

    it('refuses an environment with no block', async () => {
        const error = await catchRead({
            environment: 'staging',
            config: { app: { environments: { staging: { branch: 'staging' } } } },
        });

        assertMatches('"environments.staging"', error.message);
        assertMatches('kixx-dev env create staging', error.message);
    });

    it('refuses missing credentials before reading the manifests', async () => {
        const error = await catchRead({ env: {} });

        assertMatches('No Cloudflare API token', error.message);
    });

    it('refuses a bad Worker name', async () => {
        const cases = [
            [ 'replace-with-worker-name', 'must name the environment\'s Worker' ],
            [ 'a'.repeat(64), 'at most 63' ],
            [ 'My_Site', 'lowercase letters, digits, and hyphens' ],
            [ '-my-site', 'no hyphen first or last' ],
        ];

        for (const [ name, message ] of cases) {
            // eslint-disable-next-line no-await-in-loop
            const error = await catchRead({ environments: withBlock((block) => {
                block.WORKER.name = name;
            }) });

            assertEqual('UsageError', error.name, name);
            assertMatches('environments.production.WORKER.name', error.message);
            assertMatches(CONFIG_FILEPATH, error.message);
            assertMatches(message, error.message);
        }
    });

    it('refuses a Worker name another environment uses', async () => {
        const environments = { production: makeEnvironmentBlock(), constructor: makeEnvironmentBlock() };
        const error = await catchRead({ environments });

        assertMatches('environments.constructor.WORKER.name also names', error.message);
    });

    it('refuses a plugin KV namespace with no block or no namespaceName, deriving nothing', async () => {
        const installation = makeInstallation({
            kvNamespaces: [ { owner: 'blog', config: 'BLOG.cache' } ],
            configDefaults: { BLOG: { cache: { bindingName: 'BLOG_CACHE' } } },
        });

        // The defaults give the block a binding name only.
        const noName = await catchRead({ installation });

        assertMatches('environments.production.BLOG.cache.namespaceName', noName.message);
        assertMatches('Add "namespaceName"', noName.message);

        const noBlock = await catchRead({
            installation: makeInstallation({ kvNamespaces: [ { owner: 'blog', config: 'BLOG.cache' } ] }),
        });

        assertMatches('environments.production.BLOG.cache in', noBlock.message);
        assertMatches('is missing', noBlock.message);
        assertMatches('Add "namespaceName"', noBlock.message);
    });

    it('refuses a placeholder or over-long namespace name, and a non-string id', async () => {
        const placeholder = await catchRead({
            environments: withBlock((block) => {
                block.KEY_VALUE_STORE.namespaceName = 'replace-with-key-value-namespace-name';
            }),
        });
        const tooLong = await catchRead({
            environments: withBlock((block) => {
                block.KEY_VALUE_STORE.namespaceName = 'n'.repeat(513);
            }),
        });
        const numericId = await catchRead({
            environments: withBlock((block) => {
                block.KEY_VALUE_STORE.namespaceId = 12;
            }),
        });

        assertMatches('KEY_VALUE_STORE.namespaceName', placeholder.message);
        assertMatches('at most 512', tooLong.message);
        assertMatches('KEY_VALUE_STORE.namespaceId', numericId.message);
    });

    it('refuses a reserved, malformed, or missing binding name', async () => {
        const cases = [
            [ 'BUILD_ID', 'kixx-dev binds itself' ],
            [ 'BRANCH', 'kixx-dev binds itself' ],
            [ '1KV', 'a letter or underscore' ],
            [ '', 'is missing' ],
        ];

        for (const [ bindingName, message ] of cases) {
            // eslint-disable-next-line no-await-in-loop
            const error = await catchRead({
                environments: withBlock((block) => {
                    block.KEY_VALUE_STORE.bindingName = bindingName;
                }),
            });

            assertMatches('environments.production.KEY_VALUE_STORE.bindingName', error.message);
            assertMatches(message, error.message);
        }
    });

    it('refuses two bindings with one name, a declared secret included', async () => {
        const kvAndObject = await catchRead({
            environments: withBlock((block) => {
                block.CONTENT_STORE.durableObject = { bindingName: 'KEY_VALUE_STORE' };
            }),
        });
        const withSecret = await catchRead({ secretsManifest: 'KEY_VALUE_STORE=\n' });

        assertMatches('CONTENT_STORE.durableObject.bindingName', kvAndObject.message);
        assertMatches('KEY_VALUE_STORE.bindingName also binds', kvAndObject.message);
        assertMatches('a secret declared in example.env.secrets', withSecret.message);
    });

    it('refuses a declared secret named BRANCH, which the deploy binds itself', async () => {
        const error = await catchRead({ secretsManifest: 'BRANCH=\n' });

        assertEqual('UsageError', error?.name);
        assertMatches('BRANCH', error.message);
        assertMatches('is reserved', error.message);
    });

    it('refuses a KV name or id used twice in the environment', async () => {
        const sameName = await catchRead({
            environments: withBlock((block) => {
                block.CONTENT_STORE.kvNamespace.namespaceName = 'my-site-key-value-store';
            }),
        });
        const sameId = await catchRead({
            environments: withBlock((block) => {
                block.KEY_VALUE_STORE.namespaceId = 'id-1';
                block.CONTENT_STORE.kvNamespace.namespaceId = 'id-1';
            }),
        });

        assertMatches('CONTENT_STORE.kvNamespace.namespaceName', sameName.message);
        assertMatches('also names', sameName.message);
        assertMatches('CONTENT_STORE.kvNamespace.namespaceId', sameId.message);
        assertMatches('also records', sameId.message);
    });

    it('refuses a KV id another environment records', async () => {
        const production = makeEnvironmentBlock();
        const staging = makeEnvironmentBlock('my-site-staging');

        production.KEY_VALUE_STORE.namespaceId = 'shared-id';
        staging.KEY_VALUE_STORE.namespaceId = 'shared-id';

        const error = await catchRead({ environments: { production, staging } });

        assertMatches('environments.staging.KEY_VALUE_STORE.namespaceId', error.message);
        assertMatches('replace-with-', error.message);
    });

    it('refuses a KV name another environment names, under any block', async () => {
        const production = makeEnvironmentBlock();
        const staging = makeEnvironmentBlock('my-site-staging');

        // A copied block with the id placeholder put back.
        production.KEY_VALUE_STORE.namespaceName = staging.KEY_VALUE_STORE.namespaceName;

        const samePath = await catchRead({ environments: { production, staging } });

        assertMatches('environments.production.KEY_VALUE_STORE.namespaceName', samePath.message);
        assertMatches('environments.staging.KEY_VALUE_STORE.namespaceName also names', samePath.message);

        production.KEY_VALUE_STORE.namespaceName = staging.CONTENT_STORE.kvNamespace.namespaceName;

        const otherPath = await catchRead({ environments: { production, staging } });

        assertMatches('environments.staging.CONTENT_STORE.kvNamespace.namespaceName also names', otherPath.message);
    });

    it('lists the KV ids the other environments record, placeholders left out', async () => {
        const production = makeEnvironmentBlock();
        const staging = makeEnvironmentBlock('my-site-staging');

        staging.KEY_VALUE_STORE.namespaceId = 'staging-id';

        const { model } = await read({ environments: { production, staging } });

        assertEqual(1, model.kvNamespaceIdsElsewhere.length);
        assertEqual('staging-id', model.kvNamespaceIdsElsewhere[0].namespaceId);
        assertEqual('environments.staging.KEY_VALUE_STORE.namespaceId', model.kvNamespaceIdsElsewhere[0].path);
    });

    it('never puts the token in the model\'s errors', async () => {
        const error = await catchRead({ environments: withBlock((block) => {
            block.WORKER.name = 'BAD';
        }) });

        assertNotMatches(TOKEN, error.message);
    });
});
