import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import DeployKeyRotateCommand from '../../../commands/deploy-key/rotate.js';
import commands from '../../../commands/index.js';
import { hashDeployKey } from '../../../lib/environments/deploy-key-hash.js';
import { CLOUDFLARE_TOOLING, runCloudflareCommand } from '../../helpers/cloudflare-project.js';
import createFakeCloudflareAccount from '../../helpers/fake-cloudflare-account.js';


// Sentinels: no stream and no envelope may hold one.
const TOKEN = `sentinel-token-${ Math.random().toString(16).slice(2) }`;
const OLD_KEY = `kxdk_sentinel-old-key-${ Math.random().toString(16).slice(2) }`;

const MANIFEST = '# @required-outside-development\nDEPLOY_KEY_HASH=\nAPI_KEY=\n';

function makeAccount(options) {
    const { secrets = [ 'DEPLOY_KEY_HASH', 'API_KEY' ], servedVersion = 'v1', secretWritesDeploy = true } = options ?? {};

    return createFakeCloudflareAccount({
        secretWritesDeploy,
        scripts: {
            'my-site': {
                versions: [ 'v1', 'v0' ],
                deployments: [ { id: 'd1', versions: [ { version_id: servedVersion, percentage: 100 } ] } ],
                secrets,
            },
        },
    });
}

// The real command line in a temporary project, against a fake account.
async function run(argv, options) {
    const { account = makeAccount(), env = { CLOUDFLARE_API_TOKEN: TOKEN }, files = {} } = options ?? {};
    const generated = [];

    const tooling = {
        ...CLOUDFLARE_TOOLING,
        loadDeployKey: async () => ({
            async generateDeployKey() {
                const key = `kxdk_sentinel-new-key-${ Math.random().toString(16).slice(2) }`;
                generated.push(key);
                return { key, hash: await hashDeployKey(key) };
            },
        }),
    };

    const result = await runCloudflareCommand({
        argv,
        commandName: 'deploy-key rotate',
        account,
        env,
        manifest: MANIFEST,
        files,
        tooling,
    });

    return { ...result, account, generated };
}

// The key, its hash, the old key, and the token: in no stream.
async function assertNoSecret({ stdout, stderr, generated }) {
    const said = `${ stdout }${ stderr }`;

    for (const key of generated) {
        assertNotMatches(key, said);
        // eslint-disable-next-line no-await-in-loop
        assertNotMatches(await hashDeployKey(key), said);
    }

    assertNotMatches(OLD_KEY, said);
    assertNotMatches(TOKEN, said);
}


describe('deploy-key rotate', ({ it }) => {
    it('is registered, loads the project\'s tooling, and takes only --environment', () => {
        assertEqual(DeployKeyRotateCommand, commands['deploy-key rotate']);
        assertEqual(true, DeployKeyRotateCommand.requiresTooling);
        assertEqual('environment', Object.keys(DeployKeyRotateCommand.options).join(','));
        assertEqual('e', DeployKeyRotateCommand.options.environment.short);
        assertEqual(undefined, DeployKeyRotateCommand.positionals);
        assertMatches('The key is never printed', DeployKeyRotateCommand.description.replace(/\s+/g, ' '));
    });

    it('saves the key, sets its hash, and says where the key is and what to update', async () => {
        const result = await run([ 'deploy-key', 'rotate', '-e', 'production' ], {
            files: { '.kixx/secrets.json': JSON.stringify({ app: { environments: { production: { deployKey: OLD_KEY } } } }) },
        });

        const text = result.stdout.replace(/\s+/g, ' ');
        const saved = JSON.parse(result.files['.kixx/secrets.json']).app.environments.production.deployKey;
        const hash = await hashDeployKey(saved);

        assertEqual(0, result.code, result.stderr);
        assertEqual(result.generated[0], saved);
        assert(result.account.wasSecretTextSent((sent) => sent === hash), 'the hash of the saved key was not sent');

        assertMatches('Made a new deploy key for the "production" environment and saved it in .kixx/secrets.json, at app.environments.production.deployKey.', text);
        assertMatches('Its hash replaced DEPLOY_KEY_HASH on the my-site Worker.', text);
        assertMatches('the old key stops working once Cloudflare serves that version everywhere, in a few seconds', text);
        assertMatches('Update KIXX_DEPLOY_KEY wherever it is stored, such as your CI secrets, with the key in .kixx/secrets.json.', text);
        assertNotMatches('is set in this shell', text);
        assertEqual('', result.stderr);

        await assertNoSecret(result);
    });

    it('warns that KIXX_DEPLOY_KEY still holds the old key, when it is set', async () => {
        const result = await run([ 'deploy-key', 'rotate', '-e', 'production' ], {
            env: { CLOUDFLARE_API_TOKEN: TOKEN, KIXX_DEPLOY_KEY: OLD_KEY },
        });

        assertEqual(0, result.code, result.stderr);
        assertMatches(
            'KIXX_DEPLOY_KEY is set in this shell and still holds the old key. It wins over the file: unset it or replace it.',
            result.stdout.replace(/\s+/g, ' '),
        );

        await assertNoSecret(result);
    });

    it('returns the result as the --json data, with no key and no hash', async () => {
        const result = await run([ 'deploy-key', 'rotate', '-e', 'production', '--json' ], {
            env: { CLOUDFLARE_API_TOKEN: TOKEN, KIXX_DEPLOY_KEY: OLD_KEY },
        });

        const envelope = JSON.parse(result.stdout);

        assertEqual(0, result.code, result.stderr);
        assertEqual(true, envelope.ok);
        assertEqual('deploy-key rotate', envelope.command);
        assertEqual(
            'environment,worker,action,versionId,deployed,readBackFailed,savedTo,files,environmentVariableSet',
            Object.keys(envelope.data).join(','),
        );
        assertEqual('replaced', envelope.data.action);
        assertEqual(true, envelope.data.deployed);
        assertEqual('.kixx/secrets.json', envelope.data.savedTo);
        assertEqual(true, envelope.data.environmentVariableSet);
        assertMatches('Made a new deploy key', result.stderr);

        // The key is in the file, and nowhere else.
        assertEqual(result.generated[0], JSON.parse(result.files['.kixx/secrets.json']).app.environments.production.deployKey);
        await assertNoSecret(result);
    });

    it('says what secrets set says when the new version is not serving', async () => {
        const result = await run([ 'deploy-key', 'rotate', '-e', 'production' ], {
            account: makeAccount({ secretWritesDeploy: false }),
        });

        assertEqual(0, result.code, result.stderr);
        assertMatches(
            'isn\'t serving yet: the new key takes effect at the next deploy, and secret changes are refused until then.',
            result.stdout.replace(/\s+/g, ' '),
        );
    });

    it('exits 22 and saves nothing when the Worker does not serve its newest version', async () => {
        const result = await run([ 'deploy-key', 'rotate', '-e', 'production', '--json' ], {
            account: makeAccount({ servedVersion: 'v0' }),
        });

        const envelope = JSON.parse(result.stdout);

        assertEqual(22, result.code);
        assertEqual('WorkerVersionNotDeployed', envelope.error.code);
        assertEqual(null, result.files['.kixx/secrets.json']);
        assertEqual(0, result.generated.length);
        assertEqual(0, result.account.callsTo('patchScriptSecrets').length);
    });

    it('exits 2 with no environment, before any request', async () => {
        const result = await run([ 'deploy-key', 'rotate' ]);

        assertEqual(2, result.code);
        assertMatches('Name the environment with --environment', result.stderr);
        assertEqual(0, result.account.calls.length);
        assertEqual(null, result.files['.kixx/secrets.json']);
    });
});
