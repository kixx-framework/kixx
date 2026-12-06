import { Readable } from 'node:stream';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import SecretsSetCommand from '../../../commands/secrets/set.js';
import commands from '../../../commands/index.js';
import { runCloudflareCommand } from '../../helpers/cloudflare-project.js';
import createFakeCloudflareAccount from '../../helpers/fake-cloudflare-account.js';
import CloudflareApiError from '../../../lib/cloudflare/cloudflare-api-error.js';


const TOKEN = `sentinel-token-${ Math.random().toString(16).slice(2) }`;
const MANIFEST = '# @required-outside-development\nDEPLOY_KEY_HASH=\nAPI_KEY=\n# @optional\nOPTIONAL_KEY=\n';

function makeSentinel() {
    return `sentinel-secret-value-${ Math.random().toString(16).slice(2) }`;
}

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

function makeStdin(text, isTTY = false) {
    const stdin = Readable.from(text === null ? [] : [ text ]);
    stdin.isTTY = isTTY;
    return stdin;
}

async function run(argv, options) {
    const { account = makeAccount(), stdin = makeStdin(null), files = {} } = options ?? {};

    const result = await runCloudflareCommand({
        argv,
        commandName: argv[1] === 'rotate' ? 'secrets rotate' : 'secrets set',
        account,
        env: { CLOUDFLARE_API_TOKEN: TOKEN },
        manifest: MANIFEST,
        files,
        stdin,
    });

    return { ...result, account };
}


describe('secrets set', ({ it }) => {
    it('is registered, loads the project\'s tooling, and takes a name, --environment, and --dotenv', () => {
        assertEqual(SecretsSetCommand, commands['secrets set']);
        assertEqual(true, SecretsSetCommand.requiresTooling);
        assertEqual(true, SecretsSetCommand.secretArguments);
        assertEqual('name', SecretsSetCommand.positionals.map(({ name }) => name).join(','));
        assertEqual('environment,dotenv', Object.keys(SecretsSetCommand.options).join(','));
        assertEqual('e', SecretsSetCommand.options.environment.short);
    });

    it('adds a secret from stdin, prints one line, and returns data without the value', async () => {
        const value = makeSentinel();
        const { code, stdout, stderr, account } = await run(
            [ 'secrets', 'set', 'OPTIONAL_KEY', '-e', 'production' ],
            { stdin: makeStdin(`${ value }\n`) },
        );

        assertEqual(0, code, stderr);
        assertMatches('Added OPTIONAL_KEY on the my-site Worker of the "production" environment.', stdout.replace(/\s+/g, ' '));
        assertMatches('is serving', stdout);
        assert(account.wasSecretTextSent((text) => text === value), 'the value was not sent');
        assert(!stdout.includes(value) && !stderr.includes(value), 'the output holds the value');
        assert(!stdout.includes(TOKEN) && !stderr.includes(TOKEN), 'the output holds the token');
    });

    it('returns its data under --json, and says when the new version is not serving', async () => {
        const value = makeSentinel();
        const { code, stdout, stderr } = await run(
            [ 'secrets', 'set', 'API_KEY', '-e', 'production', '--json', '--dotenv', '.env.production.secrets' ],
            { account: makeAccount({ secretWritesDeploy: false }), files: { '.env.production.secrets': `API_KEY=${ value }\n` } },
        );

        assertEqual(0, code, stdout);

        const { data } = JSON.parse(stdout);

        assertEqual('environment,worker,name,action,source,versionId,deployed', Object.keys(data).join(','));
        assertEqual('production|my-site|API_KEY|replaced|dotenv|false', [ data.environment, data.worker, data.name, data.action, data.source, data.deployed ].join('|'));
        assertMatches('isn\'t serving yet: the secret takes effect at the next deploy', stderr.replace(/\s+/g, ' '));
        assert(!stdout.includes(value) && !stderr.includes(value), 'the output holds the value');
    });

    it('exits 0 and says the secret is set when the read after the write fails', async () => {
        const account = makeAccount({ secrets: [ 'DEPLOY_KEY_HASH' ] });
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

        const { code, stdout } = await run(
            [ 'secrets', 'set', 'API_KEY', '-e', 'production' ],
            { account, stdin: makeStdin(makeSentinel()) },
        );

        assertEqual(0, code, stdout);
        assertMatches('The secret is set: don\'t run this again', stdout.replace(/\s+/g, ' '));
        assertEqual(true, account.state.scripts.get('my-site').secrets.has('API_KEY'));
    });

    it('never echoes a value typed after the name, as a directory or as an extra argument', async () => {
        const value = makeSentinel();

        for (const command of [ 'set', 'rotate' ]) {
            for (const extra of [ [ value ], [ '.', value ] ]) {
                // eslint-disable-next-line no-await-in-loop
                const { code, stdout, stderr, account } = await run(
                    [ 'secrets', command, 'API_KEY', ...extra, '-e', 'production', '--json' ],
                    { stdin: makeStdin('piped') },
                );

                assertEqual(2, code, stdout);
                assertEqual(false, JSON.parse(stdout).ok);
                assert(!stdout.includes(value) && !stderr.includes(value), 'the output holds the value');
                assertEqual(0, account.calls.length);
            }
        }
    });

    it('refuses a terminal under --json without prompting or asking Cloudflare', async () => {
        const account = makeAccount();
        const { code, stdout } = await run(
            [ 'secrets', 'set', 'API_KEY', '-e', 'production', '--json' ],
            { account, stdin: makeStdin(null, true) },
        );

        assertEqual(2, code);
        assertMatches('can\'t be prompted for under --json', JSON.parse(stdout).error.message);
        assertEqual(0, account.calls.length);
    });

    it('exits 22 with the versions when the Worker serves an older version, before reading the value', async () => {
        const value = makeSentinel();
        const account = makeAccount({ servedVersion: 'v0' });
        const { code, stdout } = await run(
            [ 'secrets', 'set', 'API_KEY', '-e', 'production', '--json' ],
            { account, stdin: makeStdin(`${ value }\n`) },
        );

        const envelope = JSON.parse(stdout);

        assertEqual(22, code);
        assertEqual('WorkerVersionNotDeployed', envelope.error.code);
        assertEqual('my-site|v1|v0', [ envelope.data.worker, envelope.data.latestVersionId, envelope.data.servedVersionIds.join(',') ].join('|'));
        assertEqual(0, account.callsTo('patchScriptSecrets').length);
        assert(!stdout.includes(value), 'the envelope holds the value');
    });
});
