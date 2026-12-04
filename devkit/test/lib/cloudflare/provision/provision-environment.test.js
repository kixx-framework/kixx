import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../../lib/vendor/kixx-assert/mod.js';
import { provisionEnvironment } from '../../../../lib/cloudflare/provision/provision-environment.js';
import CloudflareApiError from '../../../../lib/cloudflare/cloudflare-api-error.js';
import createFakeCloudflareAccount from '../../../helpers/fake-cloudflare-account.js';
import createMemoryFileSystem from '../../../helpers/memory-file-system.js';
import { parseJsonc, parseSecretsManifest } from '../../../helpers/fake-parsers.js';


const PROJECT = '/work/my-site';
const CONFIG_FILEPATH = `${ PROJECT }/cloudflare-config.jsonc`;
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const OTHER_ACCOUNT_ID = 'fedcba9876543210fedcba9876543210';
const TOKEN = `sentinel-token-${ Math.random().toString(16).slice(2) }`;

const WRITE_METHODS = Object.freeze([
    'createKVNamespace',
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

function makeInstallation(options) {
    const { plugin = false, pluginDefaults = {} } = options ?? {};

    return {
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

function makeTooling(installation) {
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
    };
}

function makeProject(options) {
    const { text = makeConfigText(), account = createFakeCloudflareAccount(), installation = makeInstallation(), env } = options ?? {};

    const fileSystem = createMemoryFileSystem({
        [CONFIG_FILEPATH]: text,
        [`${ PROJECT }/example.env.secrets`]: '# @required-outside-development\nDEPLOY_KEY_HASH=\n',
    });

    const clients = [];

    const run = () => provisionEnvironment({
        projectDirectory: PROJECT,
        environment: 'production',
        tooling: makeTooling(installation),
        config: {},
        secrets: {},
        secretsFilepaths: [ `${ PROJECT }/.kixx/secrets.json` ],
        env: env ?? { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
        createClient: (clientOptions) => {
            clients.push(clientOptions);
            return account;
        },
        fileSystem,
    });

    return { account, fileSystem, clients, run, readText: () => fileSystem.files.get(CONFIG_FILEPATH) };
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
        assertEqual('cloudflare-config.jsonc', result.files.map(({ path }) => path).join(','));
        assertEqual('updated', result.files[0].action);
        assertEqual(0, result.warnings.length);
        assertEqual('production', result.environment);
        assertEqual('my-site', result.worker);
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
