import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import CloudflareProvisionCommand from '../../../commands/cloudflare/provision.js';
import commands, { groups } from '../../../commands/index.js';
import runCli from '../../../lib/run-cli.js';
import { hashDeployKey } from '../../../lib/environments/deploy-key-hash.js';
import captureOutput from '../../helpers/capture-output.js';
import createFakeCloudflareAccount from '../../helpers/fake-cloudflare-account.js';
import { parseJsonc, parseSecretsManifest } from '../../helpers/fake-parsers.js';
import { withTemporaryDirectory, writeProjectMarker } from '../../helpers/temporary-project.js';


const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const TOKEN = `sentinel-token-${ Math.random().toString(16).slice(2) }`;
const DEPLOY_KEY = `kxdk_sentinel${ Math.random().toString(16).slice(2) }`;

const CONFIG_TEXT = `{
    "name": "my-site",
    // Your Cloudflare account id.
    "accountId": "${ ACCOUNT_ID }",
    "environments": {
        "production": {
            "WORKER": { "name": "my-site" },
            "KEY_VALUE_STORE": {
                "namespaceName": "my-site-key-value-store",
                "namespaceId": "replace-with-key-value-namespace-id"
            },
            "CONTENT_STORE": {
                "kvNamespace": {
                    "namespaceName": "my-site-content-store",
                    "namespaceId": "replace-with-content-namespace-id"
                }
            }
        }
    }
}
`;

const MANIFEST = '# @required-outside-development\nDEPLOY_KEY_HASH=\nAPI_KEY=\n';

const INSTALLATION = Object.freeze({
    kvNamespaces: [
        { owner: 'kixx', config: 'KEY_VALUE_STORE' },
        { owner: 'kixx', config: 'CONTENT_STORE.kvNamespace' },
    ],
    durableObjects: [
        { owner: 'kixx', className: 'ContentAddressableIndexStore', module: 'x.js', config: 'CONTENT_STORE.durableObject' },
    ],
    targets: {
        cloudflare: {
            configDefaults: {
                KEY_VALUE_STORE: { bindingName: 'KEY_VALUE_STORE' },
                CONTENT_STORE: {
                    kvNamespace: { bindingName: 'CA_STORE_KV_STORE' },
                    durableObject: { bindingName: 'CA_STORE_DURABLE_OBJECT' },
                },
            },
        },
    },
});

// Stand-ins for the project's own modules.
const TOOLING = Object.freeze({
    tooling: {
        parseJsonc,
        parseSecretsManifest,
        readInstallation: async () => INSTALLATION,
    },
    createProjectFileSystem: (directory) => ({ directory }),
    loadConfigReader: async () => ({
        readConfig: (config, environment, { defaults }) => ({ env: mergeRecords(defaults, config.environments[environment]) }),
    }),
    loadSecretNames: async () => ({
        compareSecretNames: ({ manifest, liveNames }) => ({
            missing: [ ...manifest.required, ...manifest.requiredOutsideDevelopment ].filter((name) => !liveNames.includes(name)).sort(),
            extra: [],
        }),
    }),
});

function mergeRecords(base, override) {
    const result = { ...base };

    for (const [ key, value ] of Object.entries(override ?? {})) {
        const isObject = value && typeof value === 'object' && !Array.isArray(value);
        result[key] = isObject && result[key] && typeof result[key] === 'object' ? mergeRecords(result[key], value) : value;
    }

    return result;
}

// Runs the real command line in a temporary Cloudflare project, against a
// fake account, with credentials from the stand-in process environment.
async function runInProject(argv, options) {
    const { account = createFakeCloudflareAccount(), files = {}, cloudflareConfig = true } = options ?? {};

    class Command extends CloudflareProvisionCommand {
        constructor(args) {
            super({
                ...args,
                env: { CLOUDFLARE_API_TOKEN: TOKEN, KIXX_DEPLOY_KEY: DEPLOY_KEY },
                createClient: () => account,
            });
        }
    }

    return await withTemporaryDirectory(async (directory) => {
        const project = await writeProjectMarker(path.join(directory, 'project'));

        if (cloudflareConfig) {
            await fsp.writeFile(path.join(project, 'cloudflare-config.jsonc'), CONFIG_TEXT);
        }

        await fsp.writeFile(path.join(project, 'example.env.secrets'), MANIFEST);

        for (const [ name, text ] of Object.entries(files)) {
            // eslint-disable-next-line no-await-in-loop
            await fsp.mkdir(path.dirname(path.join(project, name)), { recursive: true });
            // eslint-disable-next-line no-await-in-loop
            await fsp.writeFile(path.join(project, name), text);
        }

        const stdout = captureOutput();
        const stderr = captureOutput();
        const stdin = Readable.from([]);
        stdin.isTTY = options?.isTTY === true;

        const code = await runCli({
            argv,
            cwd: project,
            homeDirectory: path.join(directory, 'home'),
            stdout,
            stderr,
            stdin,
            commands: { ...commands, 'cloudflare provision': Command },
            groups,
            version: '7.0.0',
            async loadProjectTooling() {
                return TOOLING;
            },
        });

        const settingsPath = path.join(project, '.kixx', 'config.json');
        const settings = await fsp.readFile(settingsPath, 'utf8').catch(() => null);

        return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join(''), account, settings };
    });
}


describe('cloudflare provision', ({ it }) => {

    it('is registered, loads the project\'s tooling, and takes --environment', () => {
        assertEqual(CloudflareProvisionCommand, commands['cloudflare provision']);
        assertEqual(true, CloudflareProvisionCommand.requiresTooling);
        assertEqual('environment', Object.keys(CloudflareProvisionCommand.options).join(','));
        assertEqual('e', CloudflareProvisionCommand.options.environment.short);
    });

    it('prints what it created and returns the data, holding no token, key, or hash', async () => {
        const hash = await hashDeployKey(DEPLOY_KEY);
        const { code, stdout, stderr, account, settings } = await runInProject(
            [ 'cloudflare', 'provision', '-e', 'production' ],
            { files: { '.env.production.secrets': 'API_KEY=sentinel-value\n' } },
        );

        assertEqual(0, code, stderr);
        assertMatches('The "production" environment on Cloudflare account', stdout);
        assertMatches(/Worker {2,}my-site {2,}created/, stdout);
        assertMatches(/KV namespace KEY_VALUE_STORE {2,}my-site-key-value-store {2,}created/, stdout);
        assertMatches(/Durable Object CA_STORE_DURABLE_OBJECT {2,}ContentAddressableIndexStore {2,}created when the code is first deployed/, stdout);
        assertMatches(/Secret {2,}DEPLOY_KEY_HASH {2,}set, from the key in KIXX_DEPLOY_KEY/, stdout);
        assertMatches(/Secret {2,}API_KEY {2,}set, from .env.production.secrets/, stdout);
        assertMatches(/workers.dev {2,}https:\/\/my-site.acme.workers.dev {2,}enabled/, stdout);
        assertMatches(/Site origin {2,}https:\/\/my-site.acme.workers.dev {2,}recorded/, stdout);
        assertMatches('git add cloudflare-config.jsonc .kixx/config.json', stdout);
        assertMatches('https://my-site.acme.workers.dev', settings);

        for (const text of [ TOKEN, DEPLOY_KEY, hash, 'sentinel-value' ]) {
            assert(!stdout.includes(text), 'the output holds a secret');
            assert(!stderr.includes(text), 'stderr holds a secret');
        }

        assert(account.wasSecretTextSent((text) => text === 'sentinel-value'), 'the value was not sent');
    });

    it('reports every item verified on a second run, and under --json the envelope holds the data', async () => {
        const account = createFakeCloudflareAccount();
        await runInProject([ 'cloudflare', 'provision', '-e', 'production' ], {
            account,
            files: { '.env.production.secrets': 'API_KEY=sentinel-value\n' },
        });

        const { code, stdout, stderr } = await runInProject([ 'cloudflare', 'provision', '-e', 'production', '--json' ], {
            account,
            files: { '.kixx/config.json': '{ "app": { "environments": { "production": { "origin": "https://my-site.acme.workers.dev" } } } }' },
        });

        assertEqual(0, code, stdout);

        const envelope = JSON.parse(stdout);
        const { data } = envelope;

        assertEqual(true, envelope.ok);
        assertEqual('cloudflare provision', envelope.command);
        assertEqual('verified', data.worker.action);
        assertEqual('verified', data.workersDev.action);
        assertEqual('unchanged', data.origin.action);
        assertEqual('verified', data.secrets.deployKeyHash);
        assertMatches(/Worker {2,}my-site {2,}verified/, stderr);

        for (const text of [ TOKEN, DEPLOY_KEY, 'sentinel-value' ]) {
            assert(!stdout.includes(text), 'the envelope holds a secret');
        }
    });

    it('refuses a missing required value under --json without prompting and before any write', async () => {
        const { code, stdout, account } = await runInProject([ 'cloudflare', 'provision', '-e', 'production', '--json' ], {
            isTTY: true,
        });

        const envelope = JSON.parse(stdout);

        assertEqual(2, code);
        assertEqual('UsageError', envelope.error.code);
        assertMatches('API_KEY', envelope.error.message);
        assertEqual(0, account.calls.filter(({ method }) => [ 'createKVNamespace', 'uploadScript', 'enableScriptSubdomain' ].includes(method)).length);
    });

    it('refuses a project made for Node.js only, saying how to add Cloudflare', async () => {
        const { code, stdout, account } = await runInProject([ 'cloudflare', 'provision', '-e', 'production', '--json' ], {
            cloudflareConfig: false,
        });

        const envelope = JSON.parse(stdout);

        assertEqual(2, code);
        assertMatches('wasn\'t created for Cloudflare', envelope.error.message);
        assertMatches('usage-docs/kixx-dev/cloudflare.md', envelope.error.message);
        assertEqual(0, account.calls.length);
    });
});
