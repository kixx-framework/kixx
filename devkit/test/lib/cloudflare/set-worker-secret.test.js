import { PassThrough, Readable } from 'node:stream';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { setWorkerSecret } from '../../../lib/cloudflare/set-worker-secret.js';
import CloudflareApiError from '../../../lib/cloudflare/cloudflare-api-error.js';
import { CLOUDFLARE_CONFIG_TEXT, CLOUDFLARE_TOOLING } from '../../helpers/cloudflare-project.js';
import createFakeCloudflareAccount from '../../helpers/fake-cloudflare-account.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


const PROJECT = '/work/my-site';
const TOKEN = `sentinel-token-${ Math.random().toString(16).slice(2) }`;

const MANIFEST = [
    '# @required-outside-development',
    'DEPLOY_KEY_HASH=',
    'API_KEY=',
    '# @optional',
    'OPTIONAL_KEY=',
    '',
].join('\n');

const WRITE_METHODS = Object.freeze([ 'createKVNamespace', 'patchScriptSecrets', 'uploadScript', 'enableScriptSubdomain', 'attachWorkerDomain' ]);

function makeSentinel() {
    return `sentinel-secret-value-${ Math.random().toString(16).slice(2) }`;
}

function makeServingScript(secrets, options) {
    const { servedVersion = 'v1' } = options ?? {};

    return {
        versions: [ 'v1' ],
        deployments: [ { id: 'd1', versions: [ { version_id: servedVersion, percentage: 100 } ] } ],
        secrets,
        workersDev: true,
    };
}

// A stdin that is not a terminal, holding the text, or a terminal a test
// types into.
function makeInput({ text = null, isTTY = false } = {}) {
    const input = isTTY ? new PassThrough() : Readable.from(text === null ? [] : [ text ]);
    const output = new PassThrough();
    let written = '';

    output.on('data', (chunk) => {
        written += chunk.toString();
    });

    input.isTTY = isTTY;

    return { input, output, written: () => written };
}

async function typeLines(input, lines) {
    for (const line of lines) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });
        input.write(`${ line }\n`);
    }
}

function makeRun(options) {
    const {
        account = createFakeCloudflareAccount({ scripts: { 'my-site': makeServingScript([ 'DEPLOY_KEY_HASH', 'API_KEY' ]) } }),
        files = {},
        env = { CLOUDFLARE_API_TOKEN: TOKEN },
        stdin = makeInput({ text: `${ makeSentinel() }\n` }),
        json = false,
    } = options ?? {};

    const fileSystem = createMemoryFileSystem({
        [`${ PROJECT }/cloudflare-config.jsonc`]: CLOUDFLARE_CONFIG_TEXT,
        [`${ PROJECT }/example.env.secrets`]: MANIFEST,
        ...files,
    });

    const run = (mode, name, extra) => setWorkerSecret({
        mode,
        name,
        projectDirectory: PROJECT,
        environment: 'production',
        cwd: PROJECT,
        tooling: CLOUDFLARE_TOOLING,
        config: {},
        secrets: {},
        secretsFilepaths: [ `${ PROJECT }/.kixx/secrets.json` ],
        env,
        input: stdin.input,
        output: stdin.output,
        json,
        createClient: () => account,
        fileSystem,
        ...extra,
    });

    return { account, stdin, run };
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


describe('cloudflare/setWorkerSecret()', ({ it }) => {
    it('adds a declared secret from stdin in one write holding only that name', async () => {
        const value = makeSentinel();
        const { account, run } = makeRun({ stdin: makeInput({ text: `${ value }\r\n` }) });
        const result = await run('set', 'OPTIONAL_KEY');

        const writes = account.callsTo('patchScriptSecrets');
        assertEqual(1, writes.length);
        assertEqual('my-site', writes[0].args[0]);
        assertEqual('OPTIONAL_KEY', Object.keys(writes[0].args[1]).join(','));
        assert(account.wasSecretTextSent((text) => text === value), 'the value, without its line ending, was not sent');

        assertEqual(
            'production|my-site|OPTIONAL_KEY|added|stdin|true',
            [ result.environment, result.worker, result.name, result.action, result.source, result.deployed ].join('|'),
        );
        assertEqual(account.state.scripts.get('my-site').versions[0], result.versionId);
        assert(!JSON.stringify(result).includes(value), 'the result holds the value');
    });

    it('replaces a secret that is set, with set and with rotate', async () => {
        for (const mode of [ 'set', 'rotate' ]) {
            const { account, run } = makeRun();

            // eslint-disable-next-line no-await-in-loop
            const result = await run(mode, 'API_KEY');

            assertEqual('replaced', result.action, mode);
            assertEqual(1, account.callsTo('patchScriptSecrets').length, mode);
        }
    });

    it('takes the value from --dotenv, resolved from cwd, and from a prompt asked twice', async () => {
        const fromFile = makeSentinel();
        const dotenv = makeRun({ files: { [`${ PROJECT }/.env.production.secrets`]: `API_KEY=${ fromFile }\n` } });
        const dotenvResult = await dotenv.run('set', 'API_KEY', { dotenvPath: '.env.production.secrets' });

        assertEqual('dotenv', dotenvResult.source);
        assert(dotenv.account.wasSecretTextSent((text) => text === fromFile), 'the file value was not sent');

        const typed = makeSentinel();
        const stdin = makeInput({ isTTY: true });
        const prompt = makeRun({ stdin });
        const promise = prompt.run('rotate', 'API_KEY');
        await typeLines(stdin.input, [ typed, typed ]);
        const promptResult = await promise;

        assertEqual('prompt', promptResult.source);
        assertMatches('API_KEY for production', stdin.written());
        assert(!stdin.written().includes(typed), 'the prompt echoed the value');
        assert(prompt.account.wasSecretTextSent((text) => text === typed), 'the typed value was not sent');
    });

    it('reports a write that made a version without deploying it', async () => {
        const account = createFakeCloudflareAccount({
            scripts: { 'my-site': makeServingScript([ 'DEPLOY_KEY_HASH', 'API_KEY' ]) },
            secretWritesDeploy: false,
        });
        const result = await makeRun({ account }).run('set', 'API_KEY');

        assertEqual(false, result.deployed);
        assertEqual(account.state.scripts.get('my-site').versions[0], result.versionId);
        assert(result.versionId !== 'v1', 'no new version');
    });

    it('reports a write whose read back fails as written, with no version', async () => {
        const account = createFakeCloudflareAccount({ scripts: { 'my-site': makeServingScript([ 'DEPLOY_KEY_HASH' ]) } });
        const patchScriptSecrets = account.patchScriptSecrets;

        // Cloudflare fails every read after the write.
        account.patchScriptSecrets = async (...args) => {
            const names = await patchScriptSecrets(...args);

            account.failures.getLatestScriptVersionId = new CloudflareApiError('API error', {
                status: 500,
                method: 'GET',
                url: 'https://api.cloudflare.com/client/v4/accounts/x/workers/scripts/my-site/versions',
            });

            return names;
        };

        const result = await makeRun({ account }).run('set', 'API_KEY');

        assertEqual('added', result.action);
        assertEqual(null, result.versionId);
        assertEqual(null, result.deployed);
        assertEqual(true, account.state.scripts.get('my-site').secrets.has('API_KEY'));
    });

    it('sets a declared secret named constructor', async () => {
        const { account, run } = makeRun({
            files: { [`${ PROJECT }/example.env.secrets`]: `${ MANIFEST }constructor=\n` },
        });

        const result = await run('set', 'constructor');

        assertEqual('added', result.action);
        assertEqual(true, account.state.scripts.get('my-site').secrets.has('constructor'));
    });

    it('refuses every bad name before any request, never quoting one that is not a name', async () => {
        const value = makeSentinel();
        const cases = [
            [ 'UNDECLARED', 'not declared in example.env.secrets' ],
            [ 'BUILD_ID', 'BUILD_ID is reserved' ],
            [ 'ENVIRONMENT', 'ENVIRONMENT is reserved' ],
            [ 'BRANCH', 'BRANCH is reserved' ],
            [ 'DEPLOY_KEY_HASH', 'To replace it, with a new deploy key, run "kixx-dev deploy-key rotate -e production".' ],
            [ value, 'is not a name' ],
        ];

        for (const [ name, expected ] of cases) {
            const { account, run } = makeRun();

            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(() => run('set', name));

            assertEqual('UsageError', error?.name, name);
            assertMatches(expected, error.message, name);
            assert(!error.message.includes(value), 'the message quotes a value given as the name');
            assertEqual(0, account.calls.length, name);
        }
    });

    it('refuses, before reading the value and before any write, a missing Worker, an unset secret to rotate, and a version not served', async () => {
        const cases = [
            {
                label: 'no Worker',
                account: createFakeCloudflareAccount(),
                mode: 'set',
                expected: 'kixx-dev cloudflare provision -e production',
                name: 'UsageError',
            },
            {
                label: 'rotate an unset secret',
                account: createFakeCloudflareAccount({ scripts: { 'my-site': makeServingScript([ 'DEPLOY_KEY_HASH' ]) } }),
                mode: 'rotate',
                expected: 'kixx-dev secrets set -e production API_KEY',
                name: 'UsageError',
            },
            {
                label: 'an older version served',
                account: createFakeCloudflareAccount({
                    scripts: { 'my-site': { ...makeServingScript([ 'API_KEY' ], { servedVersion: 'v0' }), versions: [ 'v1', 'v0' ] } },
                }),
                mode: 'set',
                expected: 'is not the one it serves',
                name: 'WorkerVersionNotDeployedError',
            },
            {
                // Cloudflare lists the newest version's secrets, so the
                // version check comes before the name check.
                label: 'rotate an unset secret while an older version is served',
                account: createFakeCloudflareAccount({
                    scripts: { 'my-site': { ...makeServingScript([ 'DEPLOY_KEY_HASH' ], { servedVersion: 'v0' }), versions: [ 'v1', 'v0' ] } },
                }),
                mode: 'rotate',
                expected: 'deploy the newest version, then run this again, or run "kixx-dev deploy -e production --allow-downtime" to replace it.',
                name: 'WorkerVersionNotDeployedError',
            },
        ];

        for (const { label, account, mode, expected, name } of cases) {
            const stdin = makeInput({ isTTY: true });
            const { run } = makeRun({ account, stdin });

            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(() => run(mode, 'API_KEY'));

            assertEqual(name, error?.name, label);
            assertMatches(expected, error.message, label);
            assertEqual('', stdin.written(), `${ label }: prompted`);
            assertEqual(0, writeCalls(account).length, label);
        }
    });

    it('refuses a terminal under --json, and a --dotenv file that is missing, before any request', async () => {
        const json = makeRun({ stdin: makeInput({ isTTY: true }), json: true });
        const jsonError = await catchAsyncError(() => json.run('set', 'API_KEY'));

        assertMatches('can\'t be prompted for under --json', jsonError?.message);
        assertEqual(0, json.account.calls.length);

        const missing = makeRun();
        const missingError = await catchAsyncError(() => missing.run('set', 'API_KEY', { dotenvPath: 'nope.secrets' }));

        assertMatches(`No file at ${ PROJECT }/nope.secrets`, missingError?.message);
        assertEqual(0, missing.account.calls.length);
    });

    it('refuses an empty stdin, and never reads a value from the environment', async () => {
        const value = makeSentinel();
        const { account, run } = makeRun({
            stdin: makeInput({ text: '' }),
            env: { CLOUDFLARE_API_TOKEN: TOKEN, API_KEY: value },
        });
        const error = await catchAsyncError(() => run('set', 'API_KEY'));

        assertEqual('UsageError', error?.name);
        assertEqual(0, writeCalls(account).length);
        assert(!account.wasSecretTextSent((text) => text === value), 'the environment variable was sent');
    });

    it('turns a refused token into a usage error that never holds the token', async () => {
        const account = createFakeCloudflareAccount({
            failures: {
                getLatestScriptVersionId: new CloudflareApiError('API error', {
                    status: 403,
                    method: 'GET',
                    url: 'https://api.cloudflare.com/client/v4/accounts/x/workers/scripts/my-site/versions',
                    tokenStatus: 'valid',
                }),
            },
        });
        const error = await catchAsyncError(() => makeRun({ account }).run('set', 'API_KEY'));

        assertEqual('UsageError', error?.name);
        assertMatches('missing a permission', error.message);
        assert(!error.message.includes(TOKEN), 'the message holds the token');
    });
});
