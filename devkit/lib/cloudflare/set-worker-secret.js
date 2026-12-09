/**
 * `kixx-dev secrets set` and `kixx-dev secrets rotate`: put one declared
 * secret on an environment's Worker (OP4).
 *
 * - `set` adds the secret or replaces it. `rotate` replaces one the Worker
 *   already has, and refuses one it lacks, so a typo can't add a stray one.
 * - Every check, and every Cloudflare read, runs before the value is read:
 *   nobody types a secret into a command that is about to refuse (PC16).
 * - The value comes only from T5's `readSecretValue()`, and goes only into
 *   the one secret write (PC30). It is never printed or returned.
 * @module cloudflare/set-worker-secret
 */

import defaultFileSystem from '../file-system.js';
import UsageError from '../usage-error.js';
import CloudflareAPIClient from './cloudflare-api-client.js';
import { readCloudflareEnvironment } from './cloudflare-environment.js';
import { toCloudflareAuthUsageError } from './cloudflare-auth-guidance.js';
import { BINDING_NAME_RULE, RESERVED_NAMES, isBindingName } from './binding-names.js';
import { assertServesNewestVersion, putSecrets, readDeploymentAfterWrite } from './worker-secrets.js';
import { checkSecretValueSource, readSecretValue } from '../read-secret-value.js';


const DEPLOY_KEY_HASH = 'DEPLOY_KEY_HASH';

/**
 * @param {Object} args
 * @param {'set'|'rotate'} args.mode
 * @param {string} args.name - The secret's name, as given
 * @param {string} args.projectDirectory
 * @param {string} args.environment - The environment name, as given to `-e`
 * @param {string} [args.dotenvPath] - The `--dotenv` file
 * @param {string} args.cwd - Where a relative `dotenvPath` is resolved from
 * @param {Object} args.tooling - The project tooling bag
 * @param {Object} args.config - The merged `.kixx/config.json`
 * @param {Object} args.secrets - The merged `.kixx/secrets.json`
 * @param {string[]} [args.secretsFilepaths] - For auth guidance
 * @param {Object<string, string>} args.env - The process environment
 * @param {NodeJS.ReadableStream} args.input
 * @param {NodeJS.WritableStream} args.output - Where a prompt is written
 * @param {boolean} [args.json=false]
 * @param {(options: { accountId: string, apiToken: string }) => Object} [args.createClient]
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<{ environment: string, worker: string, name: string, action: 'added'|'replaced', source: 'stdin'|'prompt'|'dotenv', versionId: ?string, deployed: ?boolean }>}
 *     `versionId` and `deployed` are null when the secret was written and the read after it failed
 * @throws {UsageError} For every refusal, before the value is read
 * @throws {WorkerVersionNotDeployedError} Exit 22, when the Worker doesn't serve its newest version
 */
export async function setWorkerSecret(args) {
    const {
        mode,
        name,
        projectDirectory,
        environment: environmentName,
        dotenvPath,
        cwd,
        tooling,
        config,
        secrets,
        secretsFilepaths = [],
        env,
        input,
        output,
        json = false,
        createClient = (options) => new CloudflareAPIClient(options),
        fileSystem = defaultFileSystem,
    } = args ?? {};

    // 1. Local checks.
    const model = await readCloudflareEnvironment({
        projectDirectory,
        environment: environmentName,
        tooling,
        config,
        secrets,
        env,
        fileSystem,
    });

    const environment = model.environment.name;
    const { workerName, credentials } = model;

    checkName(name, model.secretsManifest, environment);
    await checkSecretValueSource({ dotenvPath, cwd, input, json, fileSystem });

    const client = createClient({ accountId: credentials.accountId, apiToken: credentials.apiToken });

    try {
        // 2. Cloudflare reads.
        if (await client.getLatestScriptVersionId(workerName) === null) {
            throw new UsageError(
                `The "${ environment }" environment has no Worker on Cloudflare yet (${ workerName }). Create it, `
                + `with every required secret, with "kixx-dev cloudflare provision -e ${ environment }".`,
            );
        }

        // Cloudflare lists the newest version's secrets, not the served
        // version's, so the list means nothing until the two are the same.
        await assertServesNewestVersion({ client, workerName, environment });

        const liveNames = await client.listScriptSecretNames(workerName);
        const isSet = liveNames.includes(name);

        if (mode === 'rotate' && !isSet) {
            throw new UsageError(
                `The ${ workerName } Worker has no ${ name } secret to rotate. To add it, run `
                + `"kixx-dev secrets set -e ${ environment } ${ name }".`,
            );
        }

        // 3. The value, last.
        const { value, source } = await readSecretValue({
            name,
            environment,
            dotenvPath,
            cwd,
            input,
            output,
            json,
            fileSystem,
        });

        // 4. The write, and 5. read back. A read that fails leaves both
        // null: the secret is written all the same.
        await putSecrets({ client, workerName, secrets: { [name]: value } });
        const { versionId, deployed } = await readDeploymentAfterWrite({ client, workerName });

        return {
            environment,
            worker: workerName,
            name,
            action: isSet ? 'replaced' : 'added',
            source,
            versionId,
            deployed,
        };
    } catch (error) {
        throw toCloudflareAuthUsageError(error, {
            secretsFilepaths,
            tokenSource: credentials.tokenSource,
            accountIdSource: credentials.accountIdSource,
        });
    }
}

// PC17. A name that fails a rule is never quoted: it may be a value typed
// in the wrong place.
function checkName(name, manifest, environment) {
    if (!isBindingName(name)) {
        throw new UsageError(
            `The secret's name is not a name: a name is ${ BINDING_NAME_RULE }. Give the name, never the value; `
            + 'the value comes from stdin, a prompt, or --dotenv.',
        );
    }

    if (RESERVED_NAMES.includes(name)) {
        throw new UsageError(`${ name } is reserved: kixx-dev sets it on every deploy. It can't be a secret.`);
    }

    if (name === DEPLOY_KEY_HASH) {
        throw new UsageError(
            'The deploy key\'s hash, DEPLOY_KEY_HASH, is managed by kixx-dev. To replace it, with a new deploy key, run '
            + `"kixx-dev deploy-key rotate -e ${ environment }". To set it on a Worker that has none, run `
            + `"kixx-dev cloudflare provision -e ${ environment }".`,
        );
    }

    const declared = [ ...manifest.required, ...manifest.optional, ...manifest.requiredOutsideDevelopment ];

    if (!declared.includes(name)) {
        throw new UsageError(
            'That name is not declared in example.env.secrets, so the app never reads it. Declare the secret in a '
            + 'manifest (app/app.json for your own), run "kixx-dev generate", then run this again.',
        );
    }
}
