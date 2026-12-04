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
const DOTENV_FILEPATH = `${ PROJECT }/.env.production.secrets`;
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const OTHER_ACCOUNT_ID = 'fedcba9876543210fedcba9876543210';
const TOKEN = `sentinel-token-${ Math.random().toString(16).slice(2) }`;
const DEPLOY_KEY = `kxdk_sentinel${ Math.random().toString(16).slice(2) }`;
const DEFAULT_MANIFEST = '# @required-outside-development\nDEPLOY_KEY_HASH=\n';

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
    const readSecrets = () => {
        const secretsText = fileSystem.files.get(SECRETS_FILEPATH);
        return secretsText ? JSON.parse(secretsText) : {};
    };

    const run = () => provisionEnvironment({
        projectDirectory: PROJECT,
        environment: 'production',
        tooling: makeTooling(installation, generated),
        config: {},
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

    it('reports a generated key, its files, and where it is saved, never the key', async () => {
        const project = makeProject({ env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID } });
        const result = await project.run();
        const [ key ] = project.generated;

        assertEqual('generated', result.secrets.deployKeySource);
        assertEqual('.gitignore:created,.kixx/secrets.json:created,cloudflare-config.jsonc:updated', result.files.map(({ path, action }) => `${ path }:${ action }`).join(','));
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
