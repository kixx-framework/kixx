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
        ...(extra?.r2Buckets ? { r2Buckets: extra.r2Buckets } : {}),
        ...(extra?.d1Databases ? { d1Databases: extra.d1Databases } : {}),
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


describe('cloudflare/readCloudflareEnvironment()', ({ describe, it }) => {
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

    it('reads no D1 database from an installation that has no d1Databases', async () => {
        const { model } = await read();

        assertEqual(0, model.d1Databases.length);
        assertEqual(0, model.d1DatabaseIdsElsewhere.length);
    });

    describe('D1 databases', ({ it }) => {
        const docStore = () => makeInstallation({
            d1Databases: [ { owner: 'doc-store', config: 'DOCUMENT_STORE' } ],
            configDefaults: { DOCUMENT_STORE: { bindingName: 'DOCUMENT_STORE' } },
        });

        const withDatabase = (database) => withBlock((block) => {
            block.DOCUMENT_STORE = database;
        });

        it('reads a plugin\'s D1 database with its binding default, a placeholder id as none', async () => {
            const { model } = await read({
                installation: docStore(),
                environments: withDatabase({ databaseName: 'my-site-document-store', databaseId: 'replace-with-database-id' }),
            });

            assertEqual(1, model.d1Databases.length);
            assertEqual(JSON.stringify({
                owner: 'doc-store',
                config: 'DOCUMENT_STORE',
                bindingName: 'DOCUMENT_STORE',
                databaseName: 'my-site-document-store',
                databaseId: null,
            }), JSON.stringify(model.d1Databases[0]));
            assert(Object.isFrozen(model.d1Databases[0]), 'deeply frozen');

            const recorded = await read({
                installation: docStore(),
                environments: withDatabase({ databaseName: 'my-site-document-store', databaseId: 'uuid-1' }),
            });

            assertEqual('uuid-1', recorded.model.d1Databases[0].databaseId);
        });

        it('refuses a missing block, or a missing, placeholder, or invalid name, deriving nothing', async () => {
            // The defaults give the block a binding name only.
            const noName = await catchRead({ installation: docStore() });

            assertMatches('environments.production.DOCUMENT_STORE.databaseName', noName.message);
            assertMatches('Add "databaseName"', noName.message);

            const noBlock = await catchRead({
                installation: makeInstallation({ d1Databases: [ { owner: 'doc-store', config: 'DOCUMENT_STORE' } ] }),
            });

            assertMatches('environments.production.DOCUMENT_STORE in', noBlock.message);
            assertMatches('is missing', noBlock.message);
            assertMatches('Add "databaseName" with the database\'s name on Cloudflare, such as "my-site-document-store"', noBlock.message);

            const cases = [
                [ { databaseId: 'replace-with-database-id' }, 'must name the D1 database' ],
                [ { databaseName: 'replace-with-database-name' }, 'must name the D1 database' ],
                [ { databaseName: '-leading-hyphen' }, 'A D1 database name is letters, digits' ],
                [ { databaseName: 'has space' }, 'A D1 database name is letters, digits' ],
                [ { databaseName: 'ok', databaseId: 42 }, 'DOCUMENT_STORE.databaseId' ],
            ];

            for (const [ database, phrase ] of cases) {
                // eslint-disable-next-line no-await-in-loop
                const error = await catchRead({ installation: docStore(), environments: withDatabase(database) });

                assertEqual('UsageError', error?.name, JSON.stringify(database));
                assertMatches(phrase, error.message);
            }
        });

        it('refuses a D1 binding name a KV namespace, a Durable Object, or a secret also binds', async () => {
            const cases = [
                [ { databaseName: 'db', bindingName: 'KEY_VALUE_STORE' }, undefined, 'KEY_VALUE_STORE.bindingName also binds' ],
                [ { databaseName: 'db', bindingName: 'CA_STORE_DURABLE_OBJECT' }, undefined, 'DOCUMENT_STORE.bindingName also binds' ],
                [ { databaseName: 'db' }, 'DOCUMENT_STORE=\n', 'a secret declared in example.env.secrets' ],
            ];

            for (const [ database, secretsManifest, phrase ] of cases) {
                // eslint-disable-next-line no-await-in-loop
                const error = await catchRead({ installation: docStore(), environments: withDatabase(database), secretsManifest });

                assertEqual('UsageError', error?.name);
                assertMatches(phrase, error.message);
            }
        });

        it('refuses a D1 name or id used twice in the environment', async () => {
            const installation = makeInstallation({
                d1Databases: [ { owner: 'doc-store', config: 'DOCUMENT_STORE' }, { owner: 'blog', config: 'BLOG.database' } ],
                configDefaults: { DOCUMENT_STORE: { bindingName: 'DOCUMENT_STORE' }, BLOG: { database: { bindingName: 'BLOG_DB' } } },
            });

            const sameName = await catchRead({
                installation,
                environments: withBlock((block) => {
                    block.DOCUMENT_STORE = { databaseName: 'db' };
                    block.BLOG = { database: { databaseName: 'db' } };
                }),
            });
            const sameId = await catchRead({
                installation,
                environments: withBlock((block) => {
                    block.DOCUMENT_STORE = { databaseName: 'db-a', databaseId: 'id-1' };
                    block.BLOG = { database: { databaseName: 'db-b', databaseId: 'id-1' } };
                }),
            });

            assertMatches('BLOG.database.databaseName', sameName.message);
            assertMatches('DOCUMENT_STORE.databaseName also names', sameName.message);
            assertMatches('BLOG.database.databaseId', sameId.message);
            assertMatches('also records', sameId.message);
        });

        it('refuses a D1 name or id another environment records, and lists the ids recorded elsewhere', async () => {
            const production = makeEnvironmentBlock();
            const staging = makeEnvironmentBlock('my-site-staging');

            production.DOCUMENT_STORE = { databaseName: 'my-site-staging-document-store' };
            staging.DOCUMENT_STORE = { databaseName: 'my-site-staging-document-store', databaseId: 'staging-id' };

            const sameName = await catchRead({ installation: docStore(), environments: { production, staging } });

            assertMatches('environments.staging.DOCUMENT_STORE.databaseName also names', sameName.message);

            production.DOCUMENT_STORE = { databaseName: 'my-site-document-store', databaseId: 'staging-id' };

            const sameId = await catchRead({ installation: docStore(), environments: { production, staging } });

            assertMatches('environments.staging.DOCUMENT_STORE.databaseId', sameId.message);
            assertMatches('replace-with-', sameId.message);

            production.DOCUMENT_STORE = { databaseName: 'my-site-document-store' };

            const { model } = await read({ installation: docStore(), environments: { production, staging } });

            assertEqual(JSON.stringify([ { databaseId: 'staging-id', path: 'environments.staging.DOCUMENT_STORE.databaseId' } ]),
                JSON.stringify(model.d1DatabaseIdsElsewhere));
        });
    });

    it('reads no R2 bucket from an installation that has no r2Buckets', async () => {
        const { model } = await read();

        assertEqual(0, model.r2Buckets.length);
    });

    describe('R2 buckets', ({ it }) => {
        const albums = (configDefaults) => makeInstallation({
            r2Buckets: [ { owner: 'albums', configMap: 'ALBUMS.buckets', shared: [ 'media' ] } ],
            configDefaults: configDefaults ?? {
                ALBUMS: { buckets: { files: { bindingName: 'FILES_BUCKET' }, media: { bindingName: 'MEDIA_BUCKET' } } },
            },
        });

        const makeBuckets = (changes) => ({
            files: { bucketName: 'my-site-files' },
            media: { bucketName: 'my-site-media' },
            ...changes,
        });

        const withBuckets = (buckets) => withBlock((block) => {
            block.ALBUMS = { buckets };
        });

        it('reads each member of the map, with its binding default and whether it is shared (CF-1)', async () => {
            const { model } = await read({ installation: albums(), environments: withBuckets(makeBuckets()) });

            assertEqual(JSON.stringify([
                {
                    owner: 'albums',
                    config: 'ALBUMS.buckets.files',
                    bucket: 'files',
                    bindingName: 'FILES_BUCKET',
                    bucketName: 'my-site-files',
                    shared: false,
                },
                {
                    owner: 'albums',
                    config: 'ALBUMS.buckets.media',
                    bucket: 'media',
                    bindingName: 'MEDIA_BUCKET',
                    bucketName: 'my-site-media',
                    shared: true,
                },
            ]), JSON.stringify(model.r2Buckets));
            assert(Object.isFrozen(model.r2Buckets[0]), 'deeply frozen');
        });

        it('reads a member only the environment declares, a dot in its name included (DATA-2)', async () => {
            const { model } = await read({
                installation: albums(),
                environments: withBuckets(makeBuckets({
                    'year.end': { bindingName: 'REPORTS_BUCKET', bucketName: 'my-site-reports' },
                })),
            });
            const [ , , reports ] = model.r2Buckets;

            assertEqual('year.end', reports.bucket);
            assertEqual('REPORTS_BUCKET', reports.bindingName);
            assertEqual('my-site-reports', reports.bucketName);
            assertEqual(false, reports.shared);
        });

        it('reads no bucket when the config has no map', async () => {
            const { model } = await read({ installation: albums({}) });

            assertEqual(0, model.r2Buckets.length);
        });

        it('refuses each bad map, member, or name, naming the file, the path, and the member', async () => {
            const D = 'environments.production.ALBUMS.buckets';
            const cases = [
                [ 'my-site-files', D, 'must be an object with one block' ],
                [ makeBuckets({ files: 'FILES_BUCKET' }), `${ D }.files`, 'must be an object with a "bindingName"' ],
                [ makeBuckets({ files: {} }), `${ D }.files.bucketName`, 'Add "bucketName"' ],
                [ makeBuckets({ files: {} }), `${ D }.files.bucketName`, 'such as "my-site-files"' ],
                [ makeBuckets({ files: { bucketName: 'replace-with-files-name' } }), `${ D }.files.bucketName`, 'must name the R2 bucket' ],
                [ makeBuckets({ files: { bucketName: 'ab' } }), `${ D }.files.bucketName`, '3 to 63 lowercase letters' ],
                [ makeBuckets({ files: { bucketName: 'a'.repeat(64) } }), `${ D }.files.bucketName`, '3 to 63 lowercase letters' ],
                [ makeBuckets({ files: { bucketName: 'My-Files' } }), `${ D }.files.bucketName`, '3 to 63 lowercase letters' ],
                [ makeBuckets({ files: { bucketName: 'my_files' } }), `${ D }.files.bucketName`, '3 to 63 lowercase letters' ],
                [ makeBuckets({ files: { bucketName: '-files' } }), `${ D }.files.bucketName`, 'no hyphen first or last' ],
                [ makeBuckets({ files: { bucketName: 'files-' } }), `${ D }.files.bucketName`, 'no hyphen first or last' ],
                [ makeBuckets({ reports: { bucketName: 'my-site-reports' } }), `${ D }.reports`, 'bindingName' ],
                [
                    makeBuckets({ reports: { bucketName: 'my-site-reports', bindingName: 'not a name' } }),
                    `${ D }.reports.bindingName`,
                    'not a name',
                ],
                [
                    makeBuckets({ reports: { bucketName: 'my-site-reports', bindingName: 'KEY_VALUE_STORE' } }),
                    `${ D }.reports.bindingName`,
                    'KEY_VALUE_STORE',
                ],
                [
                    makeBuckets({ reports: { bucketName: 'my-site-files', bindingName: 'REPORTS_BUCKET' } }),
                    `${ D }.reports.bucketName`,
                    'which ALBUMS.buckets.files.bucketName also names',
                ],
            ];

            for (const [ buckets, path, phrase ] of cases) {
                // eslint-disable-next-line no-await-in-loop
                const error = await catchRead({ installation: albums(), environments: withBuckets(buckets) });

                assertEqual('UsageError', error?.name, phrase);
                assertMatches(path, error.message);
                assertMatches(phrase, error.message);
                assertMatches(CONFIG_FILEPATH, error.message);
            }
        });

        it('accepts names of 3 and of 63 characters', async () => {
            for (const bucketName of [ 'a-1', 'a'.repeat(63) ]) {
                // eslint-disable-next-line no-await-in-loop
                const { model } = await read({
                    installation: albums(),
                    environments: withBuckets(makeBuckets({ files: { bucketName } })),
                });

                assertEqual(bucketName, model.r2Buckets[0].bucketName);
            }
        });

        it('suggests a shared bucket\'s name from the app, not the Worker (CF-1)', async () => {
            const block = makeEnvironmentBlock('my-site-staging');
            block.ALBUMS = { buckets: { files: { bucketName: 'my-site-staging-files' } } };

            const error = await catchRead({
                installation: albums(),
                environment: 'staging',
                environments: { staging: block },
                config: { app: { environments: { staging: { branch: 'staging' } } } },
            });

            assertMatches('environments.staging.ALBUMS.buckets.media.bucketName', error.message);
            assertMatches('such as "my-site-media"', error.message);
        });

        it('refuses a name another environment records, but for a shared bucket (CF-1)', async () => {
            const production = makeEnvironmentBlock();
            const staging = makeEnvironmentBlock('my-site-staging');

            production.ALBUMS = { buckets: makeBuckets() };
            staging.ALBUMS = { buckets: makeBuckets({ files: { bucketName: 'my-site-staging-files' } }) };

            const { model } = await read({ installation: albums(), environments: { production, staging } });

            assertEqual('my-site-media', model.r2Buckets[1].bucketName);

            staging.ALBUMS.buckets.files.bucketName = 'my-site-files';

            const error = await catchRead({ installation: albums(), environments: { production, staging } });

            assertEqual('UsageError', error?.name);
            assertMatches('environments.production.ALBUMS.buckets.files.bucketName', error.message);
            assertMatches('environments.staging.ALBUMS.buckets.files.bucketName also names', error.message);
            assertMatches(CONFIG_FILEPATH, error.message);
        });

        it('refuses a shared bucket another environment records under another name (CF-1)', async () => {
            const readWith = async (media) => {
                const production = makeEnvironmentBlock();
                const staging = makeEnvironmentBlock('my-site-staging');

                production.ALBUMS = { buckets: makeBuckets() };
                staging.ALBUMS = { buckets: { files: { bucketName: 'my-site-staging-files' }, media } };

                return await catchRead({ installation: albums(), environments: { production, staging } });
            };

            const error = await readWith({ bucketName: 'acme-pictures' });

            assertEqual('UsageError', error?.name);
            assertMatches('environments.production.ALBUMS.buckets.media.bucketName', error.message);
            assertMatches('"my-site-media"', error.message);
            assertMatches('environments.staging.ALBUMS.buckets.media.bucketName', error.message);
            assertMatches('"acme-pictures"', error.message);
            assertMatches(CONFIG_FILEPATH, error.message);

            for (const media of [ { bucketName: 'my-site-media' }, { bucketName: 'replace-with-media-name' }, {}, undefined ]) {
                // eslint-disable-next-line no-await-in-loop
                assertEqual(null, await readWith(media) ?? null, JSON.stringify(media));
            }
        });
    });

    describe('WORKER.deletedDurableObjects', ({ it }) => {
        const blocks = (deletedDurableObjects) => withBlock((block) => {
            block.WORKER.deletedDurableObjects = deletedDurableObjects;
        });

        it('lists the classes the environment marks deleted, and none without the key', async () => {
            const staging = makeEnvironmentBlock('my-site-staging');
            const environments = { ...blocks([ 'JobQueueStore', 'Counter' ]), staging };

            assertEqual('JobQueueStore,Counter', (await read({ environments })).model.deletedDurableObjects.join(','));

            // An entry in one environment has no effect on another.
            const config = { app: { environments: { staging: { branch: 'staging' } } } };

            assertEqual(0, (await read({ environments, environment: 'staging', config })).model.deletedDurableObjects.length);
        });

        it('never takes the list from a manifest\'s defaults', async () => {
            const installation = makeInstallation({ configDefaults: { WORKER: { deletedDurableObjects: [ 'Counter' ] } } });

            assertEqual(0, (await read({ installation })).model.deletedDurableObjects.length);
        });

        it('refuses anything but a list of class names, each once', async () => {
            const cases = [
                [ 'JobQueueStore', 'must be a list of Durable Object class names' ],
                [ null, 'must be a list of Durable Object class names' ],
                [ { JobQueueStore: true }, 'must be a list of Durable Object class names' ],
                [ [ 7 ], 'must be a list of Durable Object class names' ],
                [ [ '' ], 'must be a list of Durable Object class names' ],
                [ [ 'job-queue' ], 'must be a list of Durable Object class names' ],
                [ [ 'Counter', 'Counter' ], 'names "Counter" twice' ],
            ];

            for (const [ value, reason ] of cases) {
                // eslint-disable-next-line no-await-in-loop
                const error = await catchRead({ environments: blocks(value) });

                assertEqual('UsageError', error?.name, JSON.stringify(value));
                assertMatches(`environments.production.WORKER.deletedDurableObjects in ${ CONFIG_FILEPATH } ${ reason }`, error.message);
            }
        });

        it('refuses a class that an installed manifest still declares, and names who declares it', async () => {
            const installation = makeInstallation({
                durableObjects: [ { owner: 'job-queue', className: 'JobQueueStore', module: 'x.js', config: 'JOB_QUEUE.durableObject' } ],
                configDefaults: { JOB_QUEUE: { durableObject: { bindingName: 'JOB_QUEUE_DURABLE_OBJECT' } } },
            });

            const plugin = await catchRead({ installation, environments: blocks([ 'JobQueueStore' ]) });
            const core = await catchRead({ environments: blocks([ 'ContentAddressableIndexStore' ]) });

            assertEqual('UsageError', plugin?.name);
            assertMatches('environments.production.WORKER.deletedDurableObjects', plugin.message);
            assertMatches('names "JobQueueStore", which the job-queue plugin still declares', plugin.message);
            assertMatches('take the name out of the list', plugin.message);
            assertMatches('"kixx-dev remove job-queue"', plugin.message);

            assertEqual('UsageError', core?.name);
            assertMatches('which Kixx itself still declares', core.message);
            assertNotMatches('kixx-dev remove', core.message);
        });
    });

    it('never puts the token in the model\'s errors', async () => {
        const error = await catchRead({ environments: withBlock((block) => {
            block.WORKER.name = 'BAD';
        }) });

        assertNotMatches(TOKEN, error.message);
    });
});
