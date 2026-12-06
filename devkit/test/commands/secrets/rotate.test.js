import { Readable } from 'node:stream';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import SecretsRotateCommand from '../../../commands/secrets/rotate.js';
import SecretsSetCommand from '../../../commands/secrets/set.js';
import commands from '../../../commands/index.js';
import { runCloudflareCommand } from '../../helpers/cloudflare-project.js';
import createFakeCloudflareAccount from '../../helpers/fake-cloudflare-account.js';


const MANIFEST = '# @required-outside-development\nDEPLOY_KEY_HASH=\nAPI_KEY=\n# @optional\nOPTIONAL_KEY=\n';

function makeAccount() {
    return createFakeCloudflareAccount({
        scripts: {
            'my-site': {
                versions: [ 'v1' ],
                deployments: [ { id: 'd1', versions: [ { version_id: 'v1', percentage: 100 } ] } ],
                secrets: [ 'DEPLOY_KEY_HASH', 'API_KEY' ],
            },
        },
    });
}

async function run(argv, text) {
    const account = makeAccount();
    const stdin = Readable.from([ text ]);
    stdin.isTTY = false;

    const result = await runCloudflareCommand({
        argv,
        commandName: 'secrets rotate',
        account,
        env: { CLOUDFLARE_API_TOKEN: 'sentinel-token' },
        manifest: MANIFEST,
        stdin,
    });

    return { ...result, account };
}


describe('secrets rotate', ({ it }) => {
    it('is registered, with the options and name of secrets set', () => {
        assertEqual(SecretsRotateCommand, commands['secrets rotate']);
        assertEqual(true, SecretsRotateCommand.requiresTooling);
        assertEqual('rotate', SecretsRotateCommand.mode);
        assertEqual(SecretsSetCommand.options, SecretsRotateCommand.options);
        assertEqual(SecretsSetCommand.positionals, SecretsRotateCommand.positionals);
        assertMatches('already set', SecretsRotateCommand.description);
    });

    it('replaces a secret that is set', async () => {
        const value = 'sentinel-secret-value-rotated';
        const { code, stdout, stderr, account } = await run([ 'secrets', 'rotate', 'API_KEY', '-e', 'production' ], `${ value }\n`);

        assertEqual(0, code, stderr);
        assertMatches('Replaced API_KEY on the my-site Worker', stdout.replace(/\s+/g, ' '));
        assert(account.wasSecretTextSent((text) => text === value), 'the value was not sent');
        assert(!stdout.includes(value), 'the output holds the value');
    });

    it('refuses a secret that is not set, pointing at secrets set', async () => {
        const { code, stdout, account } = await run([ 'secrets', 'rotate', 'OPTIONAL_KEY', '-e', 'production', '--json' ], 'x\n');
        const envelope = JSON.parse(stdout);

        assertEqual(2, code);
        assertMatches('has no OPTIONAL_KEY secret to rotate', envelope.error.message);
        assertMatches('kixx-dev secrets set -e production OPTIONAL_KEY', envelope.error.message);
        assertEqual(0, account.callsTo('patchScriptSecrets').length);
    });
});
