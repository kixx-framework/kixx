import { PassThrough } from 'node:stream';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../../lib/vendor/kixx-assert/mod.js';
import { provisionEnvironment } from '../../../../lib/cloudflare/provision/provision-environment.js';
import CloudflareApiError from '../../../../lib/cloudflare/cloudflare-api-error.js';
import createFakeCloudflareAccount from '../../../helpers/fake-cloudflare-account.js';
import createMemoryFileSystem from '../../../helpers/memory-file-system.js';
import { parseJsonc, parseSecretsManifest } from '../../../helpers/fake-parsers.js';
import { hashDeployKey } from '../../../../lib/environments/deploy-key-hash.js';


const PROJECT = '/work/my-site';
const CONFIG_FILEPATH = `${ PROJECT }/cloudflare-config.jsonc`;
const SECRETS_FILEPATH = `${ PROJECT }/.kixx/secrets.json`;
const SETTINGS_FILEPATH = `${ PROJECT }/.kixx/config.json`;
const DOTENV_FILEPATH = `${ PROJECT }/.env.production.secrets`;
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const OTHER_ACCOUNT_ID = 'fedcba9876543210fedcba9876543210';
const TOKEN = `sentinel-token-${ Math.random().toString(16).slice(2) }`;
const DEPLOY_KEY = `kxdk_sentinel${ Math.random().toString(16).slice(2) }`;
const DEFAULT_MANIFEST = '# @required-outside-development\nDEPLOY_KEY_HASH=\n';

const WRITE_METHODS = Object.freeze([
    'createKVNamespace',
    'createD1Database',
    'createR2Bucket',
    'patchScriptSecrets',
    'uploadScript',
    'enableScriptSubdomain',
    'attachWorkerDomain',
]);

// The skeleton's file as `new` completes it: comments, a trailing comment,
// and the two placeholder ids.
function makeConfigText(options) {
    const { accountIdLine = '    "accountId": "replace-with-account-id",', pluginBlock = '' } = options ?? {};

    return [
        '{',
        '    "name": "my-site",',
        '    // Your Cloudflare account id.',
        accountIdLine,
        '    // Only what has no default.',
        '    "environments": {',
        '        "production": {',
        '            "WORKER": { "name": "my-site" },',
        '            "KEY_VALUE_STORE": {',
        '                "namespaceName": "my-site-key-value-store",',
        '                "namespaceId": "replace-with-key-value-namespace-id"',
        '            },',
        '            "CONTENT_STORE": {',
        '                "kvNamespace": {',
        '                    "namespaceName": "my-site-content-store",',
        '                    "namespaceId": "replace-with-content-namespace-id"',
        '                }',
        `            }${ pluginBlock ? ',' : '' }`,
        ...(pluginBlock ? [ pluginBlock ] : []),
        '        }',
        '    }',
        '}',
        '',
    ].filter((line) => line !== null).join('\n');
}

const PLUGIN_BLOCK = [
    '            // The search plugin.',
    '            "SEARCH": {',
    '                "index": { "namespaceName": "my-site-search-index" }',
    '            }',
].join('\n');

const DOC_STORE_BLOCK = [
    '            // The doc-store plugin.',
    '            "DOCUMENT_STORE": {',
    '                "databaseName": "my-site-document-store",',
    '                "databaseId": "replace-with-database-id"',
    '            }',
].join('\n');

// A per-environment bucket, a shared one, and one only this block declares.
const ALBUMS_BLOCK = [
    '            // The albums plugin.',
    '            "ALBUMS": {',
    '                "buckets": {',
    '                    "files": { "bucketName": "my-site-files" },',
    '                    "media": { "bucketName": "my-site-media" },',
    '                    "reports": { "bindingName": "REPORTS_BUCKET", "bucketName": "my-site-reports" }',
    '                }',
    '            }',
].join('\n');

// Core's installation, with doc-store's D1 database when `docStore`, and a
// map of R2 buckets when `albums`.
function makeInstallation(options) {
    const { plugin = false, pluginDefaults = {}, docStore = false, albums = false } = options ?? {};

    return {
        ...(albums ? { r2Buckets: [ { owner: 'albums', configMap: 'ALBUMS.buckets', shared: [ 'media' ] } ] } : {}),
        ...(docStore ? { d1Databases: [ { owner: 'doc-store', config: 'DOCUMENT_STORE' } ] } : {}),
        kvNamespaces: [
            { owner: 'kixx', config: 'KEY_VALUE_STORE' },
            { owner: 'kixx', config: 'CONTENT_STORE.kvNamespace' },
            ...(plugin ? [ { owner: 'search', config: 'SEARCH.index' } ] : []),
        ],
        durableObjects: [
            { owner: 'kixx', className: 'ContentAddressableIndexStore', module: 'x.js', config: 'CONTENT_STORE.durableObject' },
            ...(plugin ? [ { owner: 'search', className: 'SearchIndex', module: 'y.js', config: 'SEARCH.durableObject' } ] : []),
        ],
        targets: {
            cloudflare: {
                configDefaults: {
                    KEY_VALUE_STORE: { bindingName: 'KEY_VALUE_STORE' },
                    CONTENT_STORE: {
                        kvNamespace: { bindingName: 'CA_STORE_KV_STORE' },
                        durableObject: { bindingName: 'CA_STORE_DURABLE_OBJECT' },
                    },
                    ...(albums ? {
                        ALBUMS: { buckets: { files: { bindingName: 'FILES_BUCKET' }, media: { bindingName: 'MEDIA_BUCKET' } } },
                    } : {}),
                    ...(docStore ? { DOCUMENT_STORE: { bindingName: 'DOCUMENT_STORE' } } : {}),
                    ...(plugin ? {
                        SEARCH: {
                            index: { bindingName: 'SEARCH_INDEX', ...pluginDefaults },
                            durableObject: { bindingName: 'SEARCH_DURABLE_OBJECT' },
                        },
                    } : {}),
                },
            },
        },
    };
}

function mergeRecords(base, override) {
    const result = { ...base };

    for (const [ key, value ] of Object.entries(override ?? {})) {
        const isObject = value && typeof value === 'object' && !Array.isArray(value);
        result[key] = isObject && result[key] && typeof result[key] === 'object' ? mergeRecords(result[key], value) : value;
    }

    return result;
}

// Stands in for core's compareSecretNames(), with its semantics.
function compareSecretNames({ manifest, liveNames, environment }) {
    const live = new Set(liveNames);
    const declared = new Set([ ...manifest.required, ...manifest.optional, ...manifest.requiredOutsideDevelopment ]);
    const required = environment === 'development'
        ? manifest.required
        : [ ...manifest.required, ...manifest.requiredOutsideDevelopment ];

    return {
        missing: required.filter((name) => !live.has(name)).sort(),
        extra: [ ...live ].filter((name) => !declared.has(name)).sort(),
    };
}

function makeTooling(installation, generated) {
    return {
        tooling: {
            parseJsonc,
            parseSecretsManifest,
            readInstallation: async () => installation,
        },
        createProjectFileSystem: (directory) => ({ directory }),
        loadConfigReader: async () => Object.freeze({
            readConfig: (config, environment, options) => ({
                env: mergeRecords(options.defaults, config.environments[environment]),
            }),
        }),
        loadSecretNames: async () => Object.freeze({ compareSecretNames }),
        loadDeployKey: async () => Object.freeze({
            async generateDeployKey() {
                const key = `kxdk_generated${ Math.random().toString(16).slice(2) }`;
                generated.push(key);
                return { key, hash: await hashDeployKey(key) };
            },
        }),
    };
}

function makeProject(options) {
    const {
        text = makeConfigText(),
        account = createFakeCloudflareAccount(),
        installation = makeInstallation(),
        environment = 'production',
        env = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID, KIXX_DEPLOY_KEY: DEPLOY_KEY },
        manifest = DEFAULT_MANIFEST,
        files = {},
        isTTY = false,
        json = false,
    } = options ?? {};

    const fileSystem = createMemoryFileSystem({
        [CONFIG_FILEPATH]: text,
        [`${ PROJECT }/example.env.secrets`]: manifest,
        ...files,
    });

    const clients = [];
    const generated = [];
    const input = makeInput(isTTY);

    // As the runner does, each run reads the settings again.
    const readJson = (filepath) => {
        const text = fileSystem.files.get(filepath);
        return text ? JSON.parse(text) : {};
    };
    const readSecrets = () => readJson(SECRETS_FILEPATH);

    const run = () => provisionEnvironment({
        projectDirectory: PROJECT,
        environment,
        tooling: makeTooling(installation, generated),
        config: readJson(SETTINGS_FILEPATH),
        secrets: readSecrets(),
        secretsFilepaths: [ SECRETS_FILEPATH ],
        env,
        input,
        output: input.output,
        json,
        createClient: (clientOptions) => {
            clients.push(clientOptions);
            return account;
        },
        fileSystem,
    });

    return {
        account,
        fileSystem,
        clients,
        generated,
        input,
        run,
        readText: () => fileSystem.files.get(CONFIG_FILEPATH),
    };
}

function makeInput(isTTY) {
    const input = new PassThrough();
    const output = new PassThrough();
    let buffer = '';

    output.on('data', (chunk) => {
        buffer += chunk.toString();
    });

    input.isTTY = isTTY;
    input.output = output;
    input.written = () => buffer;

    return input;
}

// Writes each line only after the prompt before it has been written, as a
// person at a terminal would.
async function typeLines(input, lines) {
    for (const line of lines) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });
        input.write(`${ line }\n`);
    }
}

function r2Calls(account) {
    return account.calls.filter(({ method }) => /R2/.test(method));
}

function writeCalls(account) {
    return account.calls.filter(({ method }) => WRITE_METHODS.includes(method));
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('cloudflare/provision/provisionEnvironment()', ({ it }) => {
    it('creates both core namespaces in a fresh account and records their ids, changing nothing else', async () => {
        const project = makeProject();
        const result = await project.run();

        assertEqual(ACCOUNT_ID, project.clients[0].accountId);
        assertEqual('created,created', result.kvNamespaces.map(({ action }) => action).join(','));
        assertEqual('my-site-key-value-store,my-site-content-store', project.account.callsTo('createKVNamespace').map(({ args }) => args[0]).join(','));

        const [ keyValue, content ] = result.kvNamespaces;
        const expected = makeConfigText()
            .replace('"replace-with-key-value-namespace-id"', JSON.stringify(keyValue.namespaceId))
            .replace('"replace-with-content-namespace-id"', JSON.stringify(content.namespaceId))
            .replace('"replace-with-account-id"', JSON.stringify(ACCOUNT_ID));

        assertEqual(expected, project.readText());
        assertEqual('cloudflare-config.jsonc,.kixx/config.json', result.files.map(({ path }) => path).join(','));
        assertEqual('updated', result.files[0].action);
        assertEqual(0, result.warnings.length);
        assertEqual('production', result.environment);
        assertEqual('my-site', result.worker.name);
        assertEqual(ACCOUNT_ID, result.accountId);
    });

    it('makes no write and changes no file on a second run', async () => {
        const project = makeProject();
        await project.run();

        const textAfterFirstRun = project.readText();
        const callCount = project.account.calls.length;

        const result = await project.run();
        const secondRunCalls = project.account.calls.slice(callCount);

        assertEqual(0, secondRunCalls.filter(({ method }) => WRITE_METHODS.includes(method)).length);
        assertEqual(textAfterFirstRun, project.readText());
        assertEqual('verified,verified', result.kvNamespaces.map(({ action }) => action).join(','));
        assertEqual(0, result.files.length);
    });

    it('adopts a namespace that already has the recorded name', async () => {
        const account = createFakeCloudflareAccount({
            kvNamespaces: [ { id: 'existing-content-id', title: 'my-site-content-store' } ],
        });
        const project = makeProject({ account });
        const result = await project.run();

        assertEqual('created', result.kvNamespaces[0].action);
        assertEqual('adopted', result.kvNamespaces[1].action);
        assertEqual('existing-content-id', result.kvNamespaces[1].namespaceId);
        assertEqual(1, account.callsTo('createKVNamespace').length);
        assertMatches('"namespaceId": "existing-content-id"', project.readText());
    });

    it('adds namespaceId to a plugin\'s block, and reports Durable Objects present or pending', async () => {
        const account = createFakeCloudflareAccount({
            durableObjectNamespaces: [
                { id: 'do-1', class: 'ContentAddressableIndexStore', name: 'x', script: 'my-site', use_sqlite: true },
                { id: 'do-2', class: 'SearchIndex', name: 'y', script: 'another-worker', use_sqlite: true },
            ],
        });
        const project = makeProject({
            account,
            text: makeConfigText({ pluginBlock: PLUGIN_BLOCK }),
            installation: makeInstallation({ plugin: true }),
        });

        const result = await project.run();
        const search = result.kvNamespaces[2];

        assertEqual('search', search.owner);
        assertEqual('created', search.action);
        assertEqual('SEARCH_INDEX', search.bindingName);

        const parsed = parseJsonc(project.readText());
        assertEqual(search.namespaceId, parsed.environments.production.SEARCH.index.namespaceId);
        assertEqual('my-site-search-index', parsed.environments.production.SEARCH.index.namespaceName);
        assertMatches('// The search plugin.', project.readText());

        assertEqual(
            'ContentAddressableIndexStore:present,SearchIndex:pending',
            result.durableObjects.map(({ className, status }) => `${ className }:${ status }`).join(','),
        );
        assertEqual('CA_STORE_DURABLE_OBJECT', result.durableObjects[0].bindingName);
        assertEqual(0, account.calls.filter(({ method }) => /Durable/.test(method) && method !== 'listDurableObjectNamespaces').length);
    });

    it('inserts accountId when the file has no such member', async () => {
        const project = makeProject({ text: makeConfigText({ accountIdLine: null }) });
        await project.run();

        const parsed = parseJsonc(project.readText());
        assertEqual(ACCOUNT_ID, parsed.accountId);
    });

    it('leaves a different recorded account id alone, with a warning', async () => {
        const text = makeConfigText({ accountIdLine: `    "accountId": "${ OTHER_ACCOUNT_ID }",` });
        const project = makeProject({ text });
        const result = await project.run();

        assertEqual(OTHER_ACCOUNT_ID, parseJsonc(project.readText()).accountId);
        assertEqual(ACCOUNT_ID, project.clients[0].accountId);
        assertEqual(1, result.warnings.length);
        assertMatches('CLOUDFLARE_ACCOUNT_ID', result.warnings[0]);
        assertMatches(OTHER_ACCOUNT_ID, result.warnings[0]);
    });

    it('records no account id when it came from the file', async () => {
        const text = makeConfigText({ accountIdLine: `    "accountId": "${ ACCOUNT_ID }",` });
        const project = makeProject({ text, env: { CLOUDFLARE_API_TOKEN: TOKEN } });
        const result = await project.run();

        assertEqual(0, result.warnings.length);
        assertMatches(`"accountId": "${ ACCOUNT_ID }",`, project.readText());
    });

    it('refuses a recorded id the account does not have, before any write', async () => {
        const text = makeConfigText().replace('replace-with-content-namespace-id', 'missing-id');
        const project = makeProject({ text });
        const error = await catchAsyncError(project.run);

        assertEqual('UsageError', error?.name);
        assertMatches('environments.production.CONTENT_STORE.kvNamespace.namespaceId', error.message);
        assertMatches('missing-id', error.message);
        assertMatches('replace-with-', error.message);
        assertEqual(0, writeCalls(project.account).length);
        assertEqual(text, project.readText());
    });

    it('refuses a recorded id whose namespace has another name, before any write', async () => {
        const account = createFakeCloudflareAccount({
            kvNamespaces: [ { id: 'other-id', title: 'someone-elses-store' } ],
        });
        const text = makeConfigText().replace('replace-with-content-namespace-id', 'other-id');
        const project = makeProject({ account, text });
        const error = await catchAsyncError(project.run);

        assertEqual('UsageError', error?.name);
        assertMatches('environments.production.CONTENT_STORE.kvNamespace.namespaceId', error.message);
        assertMatches('someone-elses-store', error.message);
        assertMatches('my-site-content-store', error.message);
        assertEqual(0, writeCalls(account).length);
        assertEqual(text, project.readText());
    });

    it('refuses a file it can\'t edit before any write, showing what to add by hand', async () => {
        // The plugin's name comes from its defaults, so the file has no
        // block to add the id to.
        const project = makeProject({
            installation: makeInstallation({ plugin: true, pluginDefaults: { namespaceName: 'my-site-search-index' } }),
        });
        const text = project.readText();
        const error = await catchAsyncError(project.run);

        assertEqual('UsageError', error?.name);
        assertMatches('Nothing was written', error.message);
        assertMatches('environments.production.SEARCH.index.namespaceId: "replace-with-namespace-id"', error.message);
        assertEqual(0, writeCalls(project.account).length);
        assertEqual(text, project.readText());
    });

    it('leaves the file unchanged when a create fails, and a re-run adopts what was created', async () => {
        const project = makeProject();
        const text = project.readText();
        const createKVNamespace = project.account.createKVNamespace;
        let creates = 0;

        project.account.createKVNamespace = async (title) => {
            creates += 1;
            if (creates === 2) {
                throw new Error('network went away');
            }
            return createKVNamespace(title);
        };

        const error = await catchAsyncError(project.run);

        assertEqual('network went away', error?.message);
        assertEqual(text, project.readText());
        assertEqual(1, project.account.state.kvNamespaces.length);

        const result = await project.run();

        assertEqual('adopted,created', result.kvNamespaces.map(({ action }) => action).join(','));
        assertEqual(2, project.account.state.kvNamespaces.length);
        assertEqual(result.kvNamespaces[0].namespaceId, parseJsonc(project.readText()).environments.production.KEY_VALUE_STORE.namespaceId);
    });

    it('makes no D1 request and reports no database for an installation without d1Databases', async () => {
        const project = makeProject();
        const result = await project.run();

        assertEqual(0, result.d1Databases.length);
        assertEqual(0, project.account.calls.filter(({ method }) => /D1/.test(method)).length);
    });

    it('creates a declared D1 database and records its id, keeping the comments; a re-run verifies it', async () => {
        const project = makeProject({
            text: makeConfigText({ pluginBlock: DOC_STORE_BLOCK }),
            installation: makeInstallation({ docStore: true }),
        });

        const result = await project.run();
        const [ database ] = result.d1Databases;

        assertEqual(JSON.stringify({
            owner: 'doc-store',
            config: 'DOCUMENT_STORE',
            bindingName: 'DOCUMENT_STORE',
            databaseName: 'my-site-document-store',
            databaseId: database.databaseId,
            action: 'created',
        }), JSON.stringify(database));
        assertEqual('my-site-document-store', project.account.callsTo('createD1Database').map(({ args }) => args[0]).join(','));
        assertMatches(`"databaseId": "${ database.databaseId }"`, project.readText());
        assertMatches('// The doc-store plugin.', project.readText());

        const textAfterFirstRun = project.readText();
        const callCount = project.account.calls.length;
        const second = await project.run();

        assertEqual('verified', second.d1Databases[0].action);
        assertEqual(0, writeCalls({ calls: project.account.calls.slice(callCount) }).length);
        assertEqual(textAfterFirstRun, project.readText());
    });

    it('adopts a D1 database that already has the recorded name', async () => {
        const account = createFakeCloudflareAccount({ d1Databases: [ { uuid: 'existing-uuid', name: 'my-site-document-store' } ] });
        const project = makeProject({
            account,
            text: makeConfigText({ pluginBlock: DOC_STORE_BLOCK }),
            installation: makeInstallation({ docStore: true }),
        });

        const result = await project.run();

        assertEqual('adopted', result.d1Databases[0].action);
        assertEqual('existing-uuid', result.d1Databases[0].databaseId);
        assertEqual(0, account.callsTo('createD1Database').length);
        assertMatches('"databaseId": "existing-uuid"', project.readText());
    });

    it('refuses each bad D1 block or recorded id before any request that writes', async () => {
        const otherEnvironment = makeConfigText({ pluginBlock: DOC_STORE_BLOCK }).replace(
            '        }\n    }\n}',
            '        },\n        "staging": {\n            "WORKER": { "name": "my-site-staging" },\n'
            + '            "DOCUMENT_STORE": { "databaseName": "other-db", "databaseId": "taken-uuid" }\n        }\n    }\n}',
        );

        const cases = [
            [ makeConfigText(), [], 'DOCUMENT_STORE.databaseName' ],
            [ makeConfigText({ pluginBlock: DOC_STORE_BLOCK.replace('my-site-document-store', 'replace-with-database-name') }), [], 'must name the D1 database' ],
            [ makeConfigText({ pluginBlock: DOC_STORE_BLOCK.replace('my-site-document-store', 'bad name') }), [], 'A D1 database name is letters' ],
            [ makeConfigText({ pluginBlock: DOC_STORE_BLOCK.replace('replace-with-database-id', 'gone-uuid') }), [], 'not a D1 database in this Cloudflare account' ],
            [
                makeConfigText({ pluginBlock: DOC_STORE_BLOCK.replace('replace-with-database-id', 'uuid-1') }),
                [ { uuid: 'uuid-1', name: 'someone-elses-db' } ],
                'the id of the D1 database "someone-elses-db"',
            ],
            [
                otherEnvironment.replace('"databaseName": "other-db"', '"databaseName": "other-db-2"'),
                [ { uuid: 'taken-uuid', name: 'my-site-document-store' } ],
                'environments.staging.DOCUMENT_STORE.databaseId records',
            ],
        ];

        for (const [ text, d1Databases, phrase ] of cases) {
            const account = createFakeCloudflareAccount({ d1Databases });
            const project = makeProject({ account, text, installation: makeInstallation({ docStore: true }) });
            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(project.run);

            assertEqual('UsageError', error?.name, phrase);
            assertMatches(phrase, error.message);
            assertEqual(0, writeCalls(account).length);
            assertEqual(text, project.readText());
        }
    });

    it('leaves the file unchanged when the database create fails, and a re-run adopts it', async () => {
        const project = makeProject({
            text: makeConfigText({ pluginBlock: DOC_STORE_BLOCK }),
            installation: makeInstallation({ docStore: true }),
        });
        const text = project.readText();
        const createD1Database = project.account.createD1Database;

        // Created on Cloudflare, but the answer was lost.
        project.account.createD1Database = async (name) => {
            await createD1Database(name);
            throw new Error('network went away');
        };

        const error = await catchAsyncError(project.run);

        assertEqual('network went away', error?.message);
        assertEqual(text, project.readText());
        assertEqual(1, project.account.state.d1Databases.length);

        project.account.createD1Database = createD1Database;
        const result = await project.run();

        assertEqual('adopted', result.d1Databases[0].action);
        assertEqual(project.account.state.d1Databases[0].uuid, parseJsonc(project.readText()).environments.production.DOCUMENT_STORE.databaseId);
    });

    it('makes no R2 request and reports no bucket for an installation without r2Buckets', async () => {
        const project = makeProject();
        const result = await project.run();

        assertEqual(0, result.r2Buckets.length);
        assertEqual(0, r2Calls(project.account).length);
    });

    it('creates each declared R2 bucket, a config-only one too, and a re-run verifies them (CF-2, DATA-2)', async () => {
        const project = makeProject({
            text: makeConfigText({ accountIdLine: `    "accountId": "${ ACCOUNT_ID }",`, pluginBlock: ALBUMS_BLOCK }),
            installation: makeInstallation({ albums: true }),
        });

        const result = await project.run();

        assertEqual(JSON.stringify({
            owner: 'albums',
            config: 'ALBUMS.buckets.files',
            bucket: 'files',
            bindingName: 'FILES_BUCKET',
            bucketName: 'my-site-files',
            shared: false,
            action: 'created',
        }), JSON.stringify(result.r2Buckets[0]));
        assertEqual(
            'files:false:created,media:true:created,reports:false:created',
            result.r2Buckets.map(({ bucket, shared, action }) => `${ bucket }:${ shared }:${ action }`).join(','),
        );
        assertEqual('my-site-files,my-site-media,my-site-reports', project.account.state.r2Buckets.join(','));
        assertMatches(ALBUMS_BLOCK, project.readText());

        const callCount = project.account.calls.length;
        const second = await project.run();

        assertEqual('verified,verified,verified', second.r2Buckets.map(({ action }) => action).join(','));
        assertEqual(0, writeCalls({ calls: project.account.calls.slice(callCount) }).length);
    });

    it('reads every bucket before the first write, and creates each after D1 and before the Worker', async () => {
        const project = makeProject({
            text: makeConfigText({ pluginBlock: `${ DOC_STORE_BLOCK },\n${ ALBUMS_BLOCK }` }),
            installation: makeInstallation({ docStore: true, albums: true }),
        });

        await project.run();

        const methods = project.account.calls.map(({ method }) => method);
        const firstWrite = methods.findIndex((method) => WRITE_METHODS.includes(method));

        assertEqual(3, methods.slice(0, firstWrite).filter((method) => method === 'getR2Bucket').length);
        assertEqual(3, project.account.callsTo('getR2Bucket').length);
        assertEqual(3, project.account.callsTo('createR2Bucket').length);
        assert(methods.lastIndexOf('createD1Database') < methods.indexOf('createR2Bucket'), 'after the D1 databases');
        assert(methods.lastIndexOf('createR2Bucket') < methods.indexOf('uploadScript'), 'before the Worker');
    });

    it('verifies the shared bucket for a second environment and creates only its own (CF-1)', async () => {
        const text = makeConfigText({ pluginBlock: ALBUMS_BLOCK });
        const start = text.indexOf('        "production"');
        const end = text.lastIndexOf('\n    }\n}');
        const staging = text.slice(start, end)
            .replace('"production"', '"staging"')
            .replaceAll('"my-site', '"my-site-staging')
            .replace('my-site-staging-media', 'my-site-media');
        const both = `${ text.slice(0, end) },\n${ staging }${ text.slice(end) }`;
        const account = createFakeCloudflareAccount();
        const installation = makeInstallation({ albums: true });

        await makeProject({ text: both, account, installation }).run();
        const result = await makeProject({
            text: both,
            account,
            installation,
            environment: 'staging',
            files: { [SETTINGS_FILEPATH]: JSON.stringify({ app: { environments: { staging: { branch: 'staging' } } } }) },
        }).run();

        assertEqual(
            'my-site-staging-files:created,my-site-media:verified,my-site-staging-reports:created',
            result.r2Buckets.map(({ bucketName, action }) => `${ bucketName }:${ action }`).join(','),
        );
        assertEqual(5, account.state.r2Buckets.length);
    });

    it('ends on a failed bucket create with Cloudflare\'s words, and a re-run creates the rest', async () => {
        const project = makeProject({
            text: makeConfigText({ pluginBlock: ALBUMS_BLOCK }),
            installation: makeInstallation({ albums: true }),
        });
        const text = project.readText();
        const createR2Bucket = project.account.createR2Bucket;
        const attempts = [];

        project.account.createR2Bucket = async (name) => {
            attempts.push(name);

            if (name === 'my-site-media') {
                throw new CloudflareApiError('Cloudflare says no', {
                    status: 409,
                    errors: [ { code: 10073, message: 'Bucket name already exists.' } ],
                    method: 'POST',
                    url: 'https://api.cloudflare.com/client/v4/x',
                });
            }

            return await createR2Bucket(name);
        };

        const error = await catchAsyncError(project.run);

        assertEqual('CloudflareApiError', error?.name);
        assertMatches('Cloudflare says no', error.message);
        assertEqual('my-site-files,my-site-media', attempts.join(','));
        assertEqual(3, project.account.callsTo('getR2Bucket').length, 'no bucket is read again');
        assertEqual(0, project.account.callsTo('uploadScript').length);
        assertEqual(text, project.readText());

        project.account.createR2Bucket = createR2Bucket;
        const result = await project.run();

        assertEqual('verified,created,created', result.r2Buckets.map(({ action }) => action).join(','));
    });

    // Error code 10042: developers.cloudflare.com/r2/api/error-codes/.
    it('says to enable R2 when the account doesn\'t have it, on a read and on a create (CF-2)', async () => {
        const makeError = (method, code, message) => new CloudflareApiError('Unexpected HTTP status 403', {
            status: 403,
            errors: [ { code, message } ],
            method,
            url: 'https://api.cloudflare.com/client/v4/accounts/x/r2/buckets',
            tokenStatus: 'valid',
        });
        const makeRun = (failures) => makeProject({
            text: makeConfigText({ pluginBlock: ALBUMS_BLOCK }),
            installation: makeInstallation({ albums: true }),
            account: createFakeCloudflareAccount({ failures }),
            // No deploy key anywhere, so the run makes and saves one.
            env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
        });

        for (const [ method, clientMethod ] of [ [ 'GET', 'getR2Bucket' ], [ 'POST', 'createR2Bucket' ] ]) {
            const notEntitled = makeRun({ [clientMethod]: makeError(method, 10042, 'Account not entitled to this feature') });
            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(notEntitled.run);

            assertEqual('UsageError', error?.name, clientMethod);
            assertMatches('R2 is not enabled', error.message);
            assertMatches('Cloudflare dashboard', error.message);
            assertMatches('run the command again', error.message);
            assertMatches('Account not entitled to this feature', error.message);
            assert(!error.message.includes('missing a permission'), 'the token is not blamed');
            assert(!error.message.includes(TOKEN), 'the message holds the token');
            assertEqual(clientMethod === 'createR2Bucket', error.message.includes('a new deploy key'), clientMethod);

            const refused = makeRun({ [clientMethod]: makeError(method, 10000, 'Authentication error') });
            // eslint-disable-next-line no-await-in-loop
            const other = await catchAsyncError(refused.run);

            assertEqual('UsageError', other?.name, clientMethod);
            assertMatches('missing a permission', other.message);
        }
    });

    it('refuses each bad bucket block with no request sent', async () => {
        const files = '"files": { "bucketName": "my-site-files" }';
        const stagingBlock = '        },\n        "staging": {\n            "WORKER": { "name": "my-site-staging" },\n'
            + '            "ALBUMS": { "buckets": { "files": { "bucketName": "my-site-files" } } }\n        }\n    }\n}';
        const change = (from, to) => ALBUMS_BLOCK.replace(from, to);

        const cases = [
            [ '            "ALBUMS": { "buckets": "files" }', 'ALBUMS.buckets in' ],
            [ change(files, '"files": "FILES_BUCKET"'), 'ALBUMS.buckets.files in' ],
            [ change('"bindingName": "REPORTS_BUCKET", ', ''), 'ALBUMS.buckets.reports' ],
            [ change('"REPORTS_BUCKET"', '"not a name"'), 'ALBUMS.buckets.reports.bindingName' ],
            [ change('"REPORTS_BUCKET"', '"FILES_BUCKET"'), 'FILES_BUCKET' ],
            [ change(files, '"files": {}'), 'ALBUMS.buckets.files.bucketName' ],
            [ change('my-site-files', 'replace-with-files-name'), 'ALBUMS.buckets.files.bucketName' ],
            [ change('my-site-files', 'My_Files'), 'ALBUMS.buckets.files.bucketName' ],
            [ change('my-site-reports', 'my-site-files'), 'ALBUMS.buckets.reports.bucketName' ],
            [ ALBUMS_BLOCK, 'environments.staging.ALBUMS.buckets.files.bucketName also names', stagingBlock ],
        ];

        for (const [ pluginBlock, phrase, other ] of cases) {
            const text = makeConfigText({ pluginBlock });
            const project = makeProject({
                text: other ? text.replace('        }\n    }\n}', other) : text,
                installation: makeInstallation({ albums: true }),
            });
            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(project.run);

            assertEqual('UsageError', error?.name, phrase);
            assertMatches(phrase, error.message);
            assertMatches(CONFIG_FILEPATH, error.message);
            assertEqual(0, project.account.calls.length);
        }
    });

    it('turns a refused token into a usage error that names its source and never the token', async () => {
        const account = createFakeCloudflareAccount({
            failures: {
                listKVNamespaces: new CloudflareApiError('API error', {
                    status: 401,
                    method: 'GET',
                    url: 'https://api.cloudflare.com/client/v4/accounts/x/storage/kv/namespaces',
                    tokenStatus: 'invalid',
                }),
            },
        });
        const project = makeProject({ account });
        const error = await catchAsyncError(project.run);

        assertEqual('UsageError', error?.name);
        assertMatches('CLOUDFLARE_API_TOKEN', error.message);
        assert(!error.message.includes(TOKEN), 'the message holds the token');
    });

    it('puts the token in no result', async () => {
        const project = makeProject();
        const result = await project.run();

        assert(!JSON.stringify(result).includes(TOKEN), 'the result holds the token');
    });
});


const APP_MANIFEST = [
    '# @required-outside-development',
    'DEPLOY_KEY_HASH=',
    'API_KEY=',
    'OTHER_KEY=',
    '# @optional',
    'OPTIONAL_KEY=',
    '',
].join('\n');

function makeSentinel() {
    return `sentinel-secret-value-${ Math.random().toString(16).slice(2) }`;
}

function makeServingScript(secrets, options) {
    const { servedVersion = 'v1' } = options ?? {};

    return {
        versions: [ 'v1' ],
        deployments: [ { id: 'd1', versions: [ { version_id: servedVersion, percentage: 100 } ] } ],
        secrets,
    };
}

// Fails when the text is in the result, the captured output, or any file
// but the ones allowed.
function assertNowhere(project, result, text, allowedFiles = []) {
    assert(!JSON.stringify(result ?? null).includes(text), 'the result holds it');
    assert(!project.input.written().includes(text), 'the output holds it');

    for (const [ filepath, contents ] of project.fileSystem.files) {
        if (!allowedFiles.includes(filepath)) {
            assert(!String(contents).includes(text), `${ filepath } holds it`);
        }
    }
}


describe('cloudflare/provision/provisionEnvironment() the Worker and its secrets', ({ it }) => {
    it('creates a missing Worker with the placeholder, the deploy key hash, and each required secret', async () => {
        const apiKey = makeSentinel();
        const otherKey = makeSentinel();
        const project = makeProject({
            manifest: APP_MANIFEST,
            files: { [DOTENV_FILEPATH]: `API_KEY=${ apiKey }\nOTHER_KEY=${ otherKey }\nOPTIONAL_KEY=later\n` },
        });

        const result = await project.run();
        const uploads = project.account.callsTo('uploadScript');

        assertEqual(1, uploads.length);
        assertEqual('my-site', uploads[0].args[0]);

        const { metadata, modules } = uploads[0].args[1];

        assertEqual('placeholder.js', metadata.main_module);
        assertEqual('2026-12-01', metadata.compatibility_date);
        assertEqual('API_KEY,DEPLOY_KEY_HASH,OTHER_KEY', metadata.bindings.map(({ name }) => name).join(','));
        assertEqual('secret_text,secret_text,secret_text', metadata.bindings.map(({ type }) => type).join(','));
        assertEqual('placeholder.js', modules[0].name);
        assertEqual('application/javascript+module', modules[0].contentType);
        assertEqual(0, project.account.callsTo('patchScriptSecrets').length);

        const hash = await hashDeployKey(DEPLOY_KEY);
        assert(project.account.wasSecretTextSent((text) => text === hash), 'the hash was not sent');
        assert(project.account.wasSecretTextSent((text) => text === apiKey), 'API_KEY was not sent');
        assert(!project.account.wasSecretTextSent((text) => text.includes(DEPLOY_KEY)), 'the key itself was sent');
        assert(!project.account.wasSecretTextSent((text) => text === 'later'), 'an optional value was sent');

        assertEqual('created', result.worker.action);
        assertEqual('set', result.secrets.deployKeyHash);
        assertEqual('environment-variable', result.secrets.deployKeySource);
        assertEqual('API_KEY:secrets-file,OTHER_KEY:secrets-file', result.secrets.set.map(({ name, source }) => `${ name }:${ source }`).join(','));
        assertEqual('OPTIONAL_KEY', result.secrets.optionalNotSet.join(','));
        assertEqual(0, result.secrets.unchangedFromFile.length);
        assertEqual(null, result.secrets.versionId);
        assertEqual(null, result.secrets.deployed);

        for (const text of [ DEPLOY_KEY, hash, apiKey, otherKey ]) {
            assertNowhere(project, result, text, [ DOTENV_FILEPATH ]);
        }
    });

    it('gives a Worker with no version the placeholder too', async () => {
        const account = createFakeCloudflareAccount({ scripts: { 'my-site': { versions: [], deployments: [], secrets: [] } } });
        const project = makeProject({ account });
        const result = await project.run();

        assertEqual(1, account.callsTo('uploadScript').length);
        assertEqual('created', result.worker.action);
    });

    it('refuses a Worker that lists no version but has a deployment, uploading nothing', async () => {
        const deployments = [ { id: 'd1', versions: [ { version_id: 'legacy', percentage: 100 } ] } ];
        const account = createFakeCloudflareAccount({ scripts: { 'my-site': { versions: [], deployments, secrets: [] } } });
        const project = makeProject({ account });
        const error = await catchAsyncError(project.run);

        assertEqual('UsageError', error.name);
        assertMatches('lists no version', error.message);
        assertEqual(0, account.callsTo('uploadScript').length);
        assertEqual(0, account.callsTo('createKVNamespace').length);
    });

    it('sets what an existing Worker lacks in one bulk write, after the version check', async () => {
        const apiKey = makeSentinel();
        const account = createFakeCloudflareAccount({ scripts: { 'my-site': makeServingScript([ 'OTHER_KEY', 'STRAY' ]) } });
        const project = makeProject({
            account,
            manifest: APP_MANIFEST,
            files: { [DOTENV_FILEPATH]: `API_KEY=${ apiKey }\nOTHER_KEY=should-not-be-sent\n` },
        });

        const result = await project.run();
        const patches = account.callsTo('patchScriptSecrets');

        assertEqual(0, account.callsTo('uploadScript').length);
        assertEqual(1, patches.length);
        assertEqual('API_KEY,DEPLOY_KEY_HASH', Object.keys(patches[0].args[1]).sort().join(','));
        assert(!account.wasSecretTextSent((text) => text === 'should-not-be-sent'), 'a set secret was overwritten');

        const methods = account.calls.map(({ method }) => method);
        assert(methods.indexOf('listScriptDeployments') < methods.indexOf('patchScriptSecrets'), 'no version check first');

        assertEqual('verified', result.worker.action);
        assertEqual('OTHER_KEY', result.secrets.unchangedFromFile.join(','));
        assertEqual('STRAY', result.secrets.extra.join(','));
        assertEqual(account.state.scripts.get('my-site').versions[0], result.secrets.versionId);
        assertEqual(true, result.secrets.deployed);
        assertEqual(true, account.state.scripts.get('my-site').secrets.has('STRAY'));
        assert(result.warnings.some((warning) => warning.includes('STRAY')), 'no warning for the stray secret');
        assertNowhere(project, result, apiKey, [ DOTENV_FILEPATH ]);
    });

    it('reports a secret write that made a version without deploying it', async () => {
        const account = createFakeCloudflareAccount({
            secretWritesDeploy: false,
            scripts: { 'my-site': makeServingScript([]) },
        });
        const project = makeProject({ account });
        const result = await project.run();

        assertEqual(false, result.secrets.deployed);
        assert(result.warnings.some((warning) => warning.includes('isn\'t serving yet')), result.warnings.join('\n'));
    });

    it('finishes every later step when the read after a secret write fails', async () => {
        const account = createFakeCloudflareAccount({ scripts: { 'my-site': makeServingScript([]) } });
        const patchScriptSecrets = account.patchScriptSecrets;

        account.patchScriptSecrets = async (...args) => {
            const names = await patchScriptSecrets(...args);

            account.failures.getLatestScriptVersionId = new CloudflareApiError('API error', {
                status: 500,
                method: 'GET',
                url: 'https://api.cloudflare.com/client/v4/accounts/x/workers/scripts/my-site/versions',
            });

            return names;
        };

        const project = makeProject({ account });
        const result = await project.run();

        assertEqual(true, result.secrets.readBackFailed);
        assertEqual(null, result.secrets.versionId);
        assertEqual(null, result.secrets.deployed);
        assert(result.warnings.some((warning) => warning.includes('The secrets were set')), result.warnings.join('\n'));
        assert(result.kvNamespaces.every(({ namespaceId }) => namespaceId !== null), 'a namespace id was not recorded');
        assert(result.files.length > 0, 'no file was written');
    });

    it('refuses with exit 22 before reading a value or writing anything when the Worker serves an older version', async () => {
        const account = createFakeCloudflareAccount({
            scripts: { 'my-site': { ...makeServingScript([ 'DEPLOY_KEY_HASH' ], { servedVersion: 'v0' }), versions: [ 'v1', 'v0' ] } },
        });
        const project = makeProject({ account, manifest: APP_MANIFEST, isTTY: true });
        const reads = [];
        const readFile = project.fileSystem.readFile;
        project.fileSystem.readFile = (filepath) => {
            reads.push(filepath);
            return readFile(filepath);
        };

        const error = await catchAsyncError(project.run);

        assertEqual('WorkerVersionNotDeployedError', error?.name);
        assertMatches('or run "kixx-dev deploy -e production --allow-downtime" to replace it.', error.message);
        assertEqual('WorkerVersionNotDeployed', error.constructor.code);
        assertEqual('my-site', error.data.worker);
        assertEqual('v1', error.data.latestVersionId);
        assertEqual('v0', error.data.servedVersionIds.join(','));
        assertEqual(0, writeCalls(account).length);
        assertEqual('', project.input.written());
        assert(!reads.includes(DOTENV_FILEPATH), 'the secrets file was read');
    });

    it('leaves a Worker that has every secret alone: no key, no file, no prompt, no write', async () => {
        const account = createFakeCloudflareAccount({
            scripts: { 'my-site': makeServingScript([ 'API_KEY', 'DEPLOY_KEY_HASH', 'OTHER_KEY' ]) },
        });
        const project = makeProject({
            account,
            manifest: APP_MANIFEST,
            isTTY: true,
            env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
        });
        const reads = [];
        const readFile = project.fileSystem.readFile;
        project.fileSystem.readFile = (filepath) => {
            reads.push(filepath);
            return readFile(filepath);
        };

        const result = await project.run();

        assertEqual(0, project.generated.length);
        assert(!reads.includes(DOTENV_FILEPATH), 'the secrets file was read');
        assert(!reads.includes(SECRETS_FILEPATH), 'the project secrets file was read');
        assertEqual('', project.input.written());
        assertEqual(0, account.callsTo('patchScriptSecrets').length);
        assertEqual(0, account.callsTo('listScriptDeployments').length);
        assertEqual('verified', result.secrets.deployKeyHash);
        assertEqual(null, result.secrets.deployKeySource);
        assertEqual('OPTIONAL_KEY', result.secrets.optionalNotSet.join(','));
    });

    it('refuses before any write when a required value is missing and there is no terminal', async () => {
        for (const [ isTTY, json ] of [ [ false, false ], [ true, true ] ]) {
            const project = makeProject({ manifest: APP_MANIFEST, isTTY, json, files: { [DOTENV_FILEPATH]: 'API_KEY=x\n' } });

            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(project.run);

            assertEqual('UsageError', error?.name);
            assertMatches('OTHER_KEY', error.message);
            assertMatches(DOTENV_FILEPATH, error.message);
            assertMatches('    OTHER_KEY=\n', error.message);
            assertEqual(0, writeCalls(project.account).length);
            assertEqual('', project.input.written());
            assertEqual(makeConfigText(), project.readText());
        }
    });

    it('prompts on a terminal for a value the file lacks', async () => {
        const typed = makeSentinel();
        const project = makeProject({ manifest: APP_MANIFEST, isTTY: true, files: { [DOTENV_FILEPATH]: 'API_KEY=from-file\n' } });

        const promise = project.run();
        await typeLines(project.input, [ typed, typed ]);
        const result = await promise;

        assertEqual('API_KEY:secrets-file,OTHER_KEY:prompt', result.secrets.set.map(({ name, source }) => `${ name }:${ source }`).join(','));
        assert(project.account.wasSecretTextSent((text) => text === typed), 'the typed value was not sent');
        assertMatches('OTHER_KEY for production', project.input.written());
        assertNowhere(project, result, typed);
    });

    it('generates and saves a key before any Cloudflare write, merged into the project secrets file, with .gitignore', async () => {
        const account = createFakeCloudflareAccount({
            failures: { uploadScript: { error: new Error('connection reset'), once: true } },
        });
        const project = makeProject({
            account,
            env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
            files: {
                [SECRETS_FILEPATH]: JSON.stringify({ cloudflare: { other: 'kept' }, app: { environments: { staging: { deployKey: 'kxdk_staging' } } } }),
                [`${ PROJECT }/.gitignore`]: 'node_modules/\n',
            },
        });

        const error = await catchAsyncError(project.run);

        assertEqual('connection reset', error?.message);
        assertEqual(1, project.generated.length);

        const [ key ] = project.generated;
        const hash = await hashDeployKey(key);
        const saved = JSON.parse(project.fileSystem.files.get(SECRETS_FILEPATH));

        assertEqual(key, saved.app.environments.production.deployKey);
        assertEqual('kxdk_staging', saved.app.environments.staging.deployKey);
        assertEqual('kept', saved.cloudflare.other);
        assert(project.fileSystem.files.get(SECRETS_FILEPATH).endsWith('}\n'), 'no final newline');
        assertMatches('    "cloudflare": {', project.fileSystem.files.get(SECRETS_FILEPATH));
        assertEqual(
            'node_modules/\n\n# Kixx settings. Only .kixx/config.json is committed.\n.kixx/*\n!.kixx/config.json\n',
            project.fileSystem.files.get(`${ PROJECT }/.gitignore`),
        );

        // The re-run finds the saved key and makes no other.
        const result = await project.run();

        assertEqual(1, project.generated.length);
        assertEqual('secrets-file', result.secrets.deployKeySource);
        assert(account.wasSecretTextSent((text) => text === hash), 'the saved key\'s hash was not sent');
        assert(!account.wasSecretTextSent((text) => text.includes(key)), 'the key was sent');
        assertNowhere(project, result, key, [ SECRETS_FILEPATH ]);
    });

    it('says a key was saved when a later write is refused, in the same class of error', async () => {
        const url = 'https://api.cloudflare.com/client/v4/accounts/x/workers/scripts/my-site';
        const cases = [
            { tokenStatus: 'valid', status: 403, name: 'UsageError', own: 'missing a permission' },
            { tokenStatus: null, status: 500, name: 'CloudflareApiError', own: 'API error' },
        ];

        for (const { tokenStatus, status, name, own } of cases) {
            const account = createFakeCloudflareAccount({
                failures: { uploadScript: new CloudflareApiError('API error', { status, method: 'PUT', url, tokenStatus }) },
            });
            const project = makeProject({ account, env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID } });

            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(project.run);
            const [ key ] = project.generated;

            assertEqual(name, error?.name);
            assertMatches(own, error.message);
            assertMatches('a new deploy key for the "production" environment was saved', error.message);
            assertMatches('KIXX_DEPLOY_KEY', error.message);
            assertMatches('.gitignore was created: commit it.', error.message);
            assert(!error.message.includes(key), 'the message holds the key');

            if (name === 'CloudflareApiError') {
                assertEqual(500, error.status);
            }
        }
    });

    it('adds nothing to a failure when no key was generated', async () => {
        const account = createFakeCloudflareAccount({
            failures: {
                uploadScript: new CloudflareApiError('API error', {
                    status: 500,
                    method: 'PUT',
                    url: 'https://api.cloudflare.com/client/v4/accounts/x/workers/scripts/my-site',
                }),
            },
        });
        const project = makeProject({ account });
        const error = await catchAsyncError(project.run);

        assertEqual('API error', error?.message);
    });

    it('reports a generated key, its files, and where it is saved, never the key', async () => {
        const project = makeProject({ env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID } });
        const result = await project.run();
        const [ key ] = project.generated;

        assertEqual('generated', result.secrets.deployKeySource);
        assertEqual('.gitignore:created,.kixx/secrets.json:created,cloudflare-config.jsonc:updated,.kixx/config.json:created', result.files.map(({ path, action }) => `${ path }:${ action }`).join(','));
        assert(result.nextSteps.some((step) => step.includes('KIXX_DEPLOY_KEY') && step.includes('.kixx/secrets.json')), result.nextSteps.join('\n'));
        assert(project.account.wasSecretTextSent((text) => text.length === 64 && !text.includes(key)), 'no hash was sent');
        assertNowhere(project, result, key, [ SECRETS_FILEPATH ]);
    });

    it('refuses to save a key where the secrets file holds no object, before any write', async () => {
        const project = makeProject({
            env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
            files: { [SECRETS_FILEPATH]: JSON.stringify({ app: { environments: 'oops' } }) },
        });

        const error = await catchAsyncError(project.run);

        assertEqual('UsageError', error?.name);
        assertMatches('app.environments', error.message);
        assertMatches('Nothing was written', error.message);
        assertEqual(0, writeCalls(project.account).length);
        assertEqual(0, project.generated.length);
        assertEqual(undefined, project.fileSystem.files.get(`${ PROJECT }/.gitignore`));
    });

    it('refuses a .gitignore that hides the whole .kixx directory, before any write', async () => {
        const project = makeProject({
            env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
            files: { [`${ PROJECT }/.gitignore`]: '.kixx/\n' },
        });

        const error = await catchAsyncError(project.run);

        assertEqual('UsageError', error?.name);
        assertMatches('.kixx/*', error.message);
        assertEqual(0, writeCalls(project.account).length);
        assertEqual(undefined, project.fileSystem.files.get(SECRETS_FILEPATH));
    });

    it('never quotes the project secrets file when it is not JSON', async () => {
        const sentinel = makeSentinel();
        const project = makeProject({
            env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
            files: { [SECRETS_FILEPATH]: `{ "app": ${ sentinel } }` },
        });

        // The runner would refuse the file first; this run is given empty
        // merged secrets, so the project file is read only to save a key.
        const error = await catchAsyncError(() => provisionEnvironment({
            projectDirectory: PROJECT,
            environment: 'production',
            tooling: makeTooling(makeInstallation(), []),
            config: {},
            secrets: {},
            env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
            input: project.input,
            output: project.input.output,
            createClient: () => project.account,
            fileSystem: project.fileSystem,
        }));

        assertEqual('UsageError', error?.name);
        assertMatches(SECRETS_FILEPATH, error.message);
        assert(!error.message.includes(sentinel), 'the message quotes the file');
        assertEqual(undefined, error.cause);
    });
});


const WORKERS_DEV_URL = 'https://my-site.acme.workers.dev';
const ZONE = Object.freeze({ id: 'zone-1', name: 'example.com', status: 'active' });

function settingsWithOrigin(origin, extra) {
    return JSON.stringify({ app: { environments: { production: { branch: 'main', ...extra, origin } } } });
}

function makeCustomProject(options) {
    const { origin = 'https://www.example.com', account } = options ?? {};

    return makeProject({ account, files: { [SETTINGS_FILEPATH]: settingsWithOrigin(origin) } });
}

function readSettings(project) {
    return JSON.parse(project.fileSystem.files.get(SETTINGS_FILEPATH));
}


describe('cloudflare/provision/provisionEnvironment() workers.dev and the site origin', ({ it }) => {
    it('reads the account subdomain first, enables workers.dev on a new Worker, and records the origin', async () => {
        const project = makeProject({
            files: { [SETTINGS_FILEPATH]: JSON.stringify({ app: { name: 'kept', environments: { production: { branch: 'main' } } } }) },
        });
        const result = await project.run();

        assertEqual('getAccountSubdomain', project.account.calls[0].method);
        assertEqual(0, project.account.callsTo('getScriptSubdomain').length);
        assertEqual(1, project.account.callsTo('enableScriptSubdomain').length);
        assertEqual(true, project.account.state.scripts.get('my-site').workersDev);

        assertEqual(WORKERS_DEV_URL, result.workersDev.url);
        assertEqual('enabled', result.workersDev.action);
        assertEqual(null, result.customDomain);
        assertEqual(WORKERS_DEV_URL, result.origin.value);
        assertEqual('recorded', result.origin.action);
        assertEqual('.kixx/config.json:updated', result.files.filter(({ path }) => path === '.kixx/config.json').map(({ path, action }) => `${ path }:${ action }`).join(','));

        const settings = readSettings(project);
        assertEqual('kept', settings.app.name);
        assertEqual('main', settings.app.environments.production.branch);
        assertEqual(WORKERS_DEV_URL, settings.app.environments.production.origin);
    });

    it('reports every item verified and writes nothing on a second run', async () => {
        const project = makeProject();
        await project.run();

        const settingsText = project.fileSystem.files.get(SETTINGS_FILEPATH);
        const callCount = project.account.calls.length;
        const result = await project.run();

        assertEqual(0, project.account.calls.slice(callCount).filter(({ method }) => WRITE_METHODS.includes(method)).length);
        assertEqual(settingsText, project.fileSystem.files.get(SETTINGS_FILEPATH));
        assertEqual('verified', result.worker.action);
        assertEqual('verified', result.workersDev.action);
        assertEqual('unchanged', result.origin.action);
        assertEqual('verified', result.secrets.deployKeyHash);
        assertEqual(0, result.files.length);
        assertEqual(0, result.nextSteps.length);
    });

    it('enables workers.dev on an existing Worker only when it is off', async () => {
        for (const workersDev of [ false, true ]) {
            const account = createFakeCloudflareAccount({
                scripts: { 'my-site': { ...makeServingScript([ 'DEPLOY_KEY_HASH' ]), workersDev } },
            });
            const project = makeProject({ account });

            // eslint-disable-next-line no-await-in-loop
            const result = await project.run();

            assertEqual(1, account.callsTo('getScriptSubdomain').length);
            assertEqual(workersDev ? 0 : 1, account.callsTo('enableScriptSubdomain').length);
            assertEqual(workersDev ? 'verified' : 'enabled', result.workersDev.action);
        }
    });

    it('refuses an account with no workers.dev subdomain on its first request', async () => {
        for (const accountSubdomain of [ null, '' ]) {
            const account = createFakeCloudflareAccount({ accountSubdomain });
            const project = makeProject({ account });

            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(project.run);

            assertEqual('UsageError', error?.name);
            assertMatches('no workers.dev subdomain', error.message);
            assertMatches('Workers & Pages', error.message);
            assertEqual('getAccountSubdomain', account.calls.map(({ method }) => method).join(','));
            assertEqual(makeConfigText(), project.readText());
        }
    });

    it('keeps a recorded workers.dev origin that is the Worker\'s address', async () => {
        const project = makeProject({ files: { [SETTINGS_FILEPATH]: settingsWithOrigin(WORKERS_DEV_URL) } });
        const result = await project.run();

        assertEqual('unchanged', result.origin.action);
        assertEqual(WORKERS_DEV_URL, result.origin.value);
        assert(!result.files.some(({ path }) => path === '.kixx/config.json'), 'the settings were written');
    });

    it('refuses a workers.dev origin that is not the Worker\'s address, before any write', async () => {
        const project = makeProject({ files: { [SETTINGS_FILEPATH]: settingsWithOrigin('https://other.acme.workers.dev') } });
        const error = await catchAsyncError(project.run);

        assertEqual('UsageError', error?.name);
        assertMatches('https://other.acme.workers.dev', error.message);
        assertMatches(WORKERS_DEV_URL, error.message);
        assertMatches('app.environments.production.origin', error.message);
        assertEqual(0, writeCalls(project.account).length);
        assertEqual(makeConfigText(), project.readText());
    });

    it('refuses an origin with a port before any request', async () => {
        const project = makeProject({ files: { [SETTINGS_FILEPATH]: settingsWithOrigin('https://www.example.com:8443') } });
        const error = await catchAsyncError(project.run);

        assertEqual('UsageError', error?.name);
        assertMatches('has a port', error.message);
        assertEqual(0, project.account.calls.length);
    });

    it('refuses settings with no room for the origin before any request', async () => {
        const project = makeProject({ files: { [SETTINGS_FILEPATH]: JSON.stringify({ app: { environments: [] } }) } });
        const error = await catchAsyncError(project.run);

        assertEqual('UsageError', error?.name);
        assertMatches('"app.environments" is not an object', error.message);
        assertEqual(0, project.account.calls.length);
    });

    it('lists the files to commit, never the secrets file, and says the config files are code', async () => {
        const project = makeProject({ env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID } });
        const result = await project.run();
        const [ commit, code ] = result.nextSteps;

        assertEqual(
            'Commit the changed files:\n'
            + '    git add .gitignore cloudflare-config.jsonc .kixx/config.json\n'
            + '    git commit -m "Provision the production environment on Cloudflare"',
            commit,
        );
        assertMatches('cloudflare-config.jsonc and .kixx/config.json are code', code);
        assertMatches('content-only publishes to the environment are refused', code);
        assertMatches('Push the commit, then run "kixx-dev deploy -e production".', code);
        assert(result.nextSteps.some((step) => step.includes('KIXX_DEPLOY_KEY')), 'no deploy key step');
    });

    it('names unset optional secrets and unused file values, never a value', async () => {
        const unused = makeSentinel();
        const account = createFakeCloudflareAccount({
            scripts: { 'my-site': { ...makeServingScript([ 'DEPLOY_KEY_HASH', 'API_KEY' ]), workersDev: true } },
        });
        const project = makeProject({
            account,
            manifest: APP_MANIFEST,
            files: { [DOTENV_FILEPATH]: `API_KEY=${ unused }\nOTHER_KEY=${ makeSentinel() }\n` },
        });
        const result = await project.run();
        const text = result.nextSteps.join('\n');

        assertMatches('Optional secrets the Worker doesn\'t have: OPTIONAL_KEY.', text);
        assertMatches('.env.production.secrets holds values for API_KEY, which the Worker already has', text);
        assertMatches('\n    kixx-dev secrets set -e production OPTIONAL_KEY', text);
        assertMatches('\n    kixx-dev secrets rotate -e production API_KEY --dotenv .env.production.secrets', text);
        assert(!text.includes(unused), 'a value is named');
    });

    it('puts no deploy key or hash in the result', async () => {
        const project = makeProject();
        const result = await project.run();
        const hash = await hashDeployKey(DEPLOY_KEY);

        assert(!JSON.stringify(result).includes(DEPLOY_KEY), 'the result holds the key');
        assert(!JSON.stringify(result).includes(hash), 'the result holds the hash');
        assertEqual(
            'environment,accountId,worker,kvNamespaces,d1Databases,r2Buckets,durableObjects,secrets,workersDev,customDomain,origin,files,nextSteps,warnings',
            Object.keys(result).join(','),
        );
    });
});


describe('cloudflare/provision/provisionEnvironment() the custom domain', ({ it }) => {
    it('attaches the origin\'s host when its zone is active and it has no DNS record', async () => {
        const account = createFakeCloudflareAccount({ zones: [ ZONE ] });
        const project = makeCustomProject({ account });
        const result = await project.run();

        assertEqual('www.example.com,example.com', account.callsTo('findZones').map(({ args }) => args[0]).join(','));
        assertEqual(1, account.callsTo('listDnsRecords').length);

        const attaches = account.callsTo('attachWorkerDomain');
        assertEqual(1, attaches.length);
        assertEqual('www.example.com|my-site|zone-1', [ attaches[0].args[0].hostname, attaches[0].args[0].service, attaches[0].args[0].zoneId ].join('|'));

        assertEqual('www.example.com|example.com|attached', [ result.customDomain.hostname, result.customDomain.zoneName, result.customDomain.action ].join('|'));
        assertEqual('unchanged', result.origin.action);
        assertEqual('https://www.example.com', result.origin.value);
        assertEqual('enabled', result.workersDev.action);
        assert(result.nextSteps.some((step) => step.includes('certificate for www.example.com')), 'no certificate step');

        // Run again: the host is this Worker's now.
        const again = await project.run();
        assertEqual('verified', again.customDomain.action);
        assertEqual(1, account.callsTo('attachWorkerDomain').length);
    });

    it('attaches a host that is a zone of its own', async () => {
        const account = createFakeCloudflareAccount({ zones: [ ZONE ] });
        const project = makeCustomProject({ account, origin: 'https://example.com' });
        const result = await project.run();

        assertEqual('example.com', account.callsTo('findZones').map(({ args }) => args[0]).join(','));
        assertEqual('attached', result.customDomain.action);
    });

    it('verifies a host that is already this Worker\'s custom domain, reading no DNS records', async () => {
        const account = createFakeCloudflareAccount({
            zones: [ ZONE ],
            domains: [ { id: 'd', hostname: 'www.example.com', service: 'my-site', zone_id: 'zone-1', zone_name: 'example.com' } ],
            dnsRecords: [ { id: 'r', zoneId: 'zone-1', name: 'www.example.com', type: 'AAAA' } ],
        });
        const project = makeCustomProject({ account });
        const result = await project.run();

        assertEqual('verified', result.customDomain.action);
        assertEqual(0, account.callsTo('listDnsRecords').length);
        assertEqual(0, account.callsTo('attachWorkerDomain').length);
    });

    it('refuses before any write what would fail or take over a site', async () => {
        const cases = [
            {
                label: 'another Worker\'s domain',
                options: {
                    zones: [ ZONE ],
                    domains: [ { id: 'd', hostname: 'www.example.com', service: 'old-site', zone_id: 'zone-1', zone_name: 'example.com' } ],
                },
                expected: [ 'the custom domain of the Worker "old-site"' ],
            },
            {
                label: 'a pending zone',
                options: { zones: [ { ...ZONE, status: 'pending' } ] },
                expected: [ 'The zone example.com', '"pending", not active' ],
            },
            {
                label: 'another account\'s zone',
                options: { zones: [ { ...ZONE, account: { id: OTHER_ACCOUNT_ID } } ] },
                expected: [ 'is in no zone of this Cloudflare account', 'www.example.com, example.com' ],
            },
            {
                label: 'no zone',
                options: {},
                expected: [ 'is in no zone of this Cloudflare account' ],
            },
            {
                label: 'a DNS record',
                options: {
                    zones: [ ZONE ],
                    dnsRecords: [
                        { id: 'r1', zoneId: 'zone-1', name: 'www.example.com', type: 'CNAME' },
                        { id: 'r2', zoneId: 'zone-1', name: 'www.example.com', type: 'TXT' },
                    ],
                },
                expected: [ 'has DNS records in the zone example.com (CNAME, TXT)', 'Remove the records' ],
            },
        ];

        for (const { label, options, expected } of cases) {
            const account = createFakeCloudflareAccount(options);
            const project = makeCustomProject({ account });

            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(project.run);

            assertEqual('UsageError', error?.name, label);

            for (const text of expected) {
                assertMatches(text, error.message, label);
            }

            assertMatches('Nothing was written', error.message, label);
            assertEqual(0, writeCalls(account).length, label);
            assertEqual(makeConfigText(), project.readText(), label);
            assert(!project.fileSystem.files.has(SECRETS_FILEPATH), `${ label }: the secrets file was written`);
        }
    });
});
