/**
 * `kixx-dev deploy-key rotate`: a new deploy key for one environment on
 * Cloudflare, saved in the project's git-ignored `.kixx/secrets.json`, with
 * its hash set as the Worker's `DEPLOY_KEY_HASH`.
 *
 * The order is the safety. Every check and every read comes first. The key
 * is saved before the one Cloudflare write, so a failed write leaves a key
 * the Worker doesn't know yet, and a second run finishes. Cloudflare puts
 * the secret's version live itself: no code is uploaded.
 *
 * Never print, log, or return the key or its hash.
 * @module cloudflare/rotate-deploy-key
 */

import defaultFileSystem from '../file-system.js';
import { extendRefusal } from '../publishing/build-refusals.js';
import { PROJECT_SECRETS_PATH } from '../environments/project-settings.js';
import UsageError from '../usage-error.js';
import { isString } from '../vendor/kixx-assert/mod.js';
import CloudflareAPIClient from './cloudflare-api-client.js';
import { describeCloudflareAuthFailure, toCloudflareAuthUsageError } from './cloudflare-auth-guidance.js';
import { readCloudflareEnvironment } from './cloudflare-environment.js';
import { generateAndSaveDeployKey, planKeySave } from './deploy-key-save.js';
import { CloudflareUnreachableError } from './errors.js';
import { assertServesNewestVersion, putSecrets, readDeploymentAfterWrite } from './worker-secrets.js';


const DEPLOY_KEY_HASH = 'DEPLOY_KEY_HASH';
const DEPLOY_KEY_VARIABLE = 'KIXX_DEPLOY_KEY';

/**
 * @typedef {Object} RotateDeployKeyResult
 * @property {string} environment
 * @property {string} worker - The Worker's name
 * @property {'replaced'|'added'} action - `added` when the Worker had no `DEPLOY_KEY_HASH`
 * @property {?string} versionId - The Worker's newest version after the write; null when the read failed
 * @property {?boolean} deployed - Whether that version is the one served; null when the read failed
 * @property {boolean} readBackFailed
 * @property {string} savedTo - `.kixx/secrets.json`
 * @property {Array<{ path: string, action: string }>} files - The files written
 * @property {boolean} environmentVariableSet - Whether `KIXX_DEPLOY_KEY` is set, and so still holds the old key
 */

/**
 * @param {Object} args
 * @param {string} args.projectDirectory
 * @param {string} args.environment - The environment name, as given to `-e`
 * @param {Object} args.tooling - The project tooling bag
 * @param {Object} args.config - The merged `.kixx/config.json`
 * @param {Object} args.secrets - The merged `.kixx/secrets.json`
 * @param {string[]} [args.secretsFilepaths] - For auth guidance
 * @param {Object<string, string>} args.env - The process environment
 * @param {(options: { accountId: string, apiToken: string }) => Object} [args.createClient]
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<Readonly<RotateDeployKeyResult>>} Never the key or its hash
 * @throws {UsageError} For every refusal, before anything is saved or sent
 * @throws {WorkerVersionNotDeployedError} Exit 22, when the Worker doesn't serve its newest version
 */
export async function rotateDeployKey(args) {
    const {
        projectDirectory,
        environment: environmentName,
        tooling,
        config,
        secrets,
        secretsFilepaths = [],
        env,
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

    const credentialSources = {
        secretsFilepaths,
        tokenSource: credentials.tokenSource,
        accountIdSource: credentials.accountIdSource,
    };

    const client = createClient({ accountId: credentials.accountId, apiToken: credentials.apiToken });

    try {
        // 2. The Worker has a version.
        if (await client.getLatestScriptVersionId(workerName) === null) {
            throw new UsageError(
                `The "${ environment }" environment has no Worker on Cloudflare yet (${ workerName }). Create it, `
                + `with its deploy key, with "kixx-dev cloudflare provision -e ${ environment }".`,
            );
        }

        // 3. Cloudflare lists the newest version's secrets, so the list
        // means nothing until that version is the one served.
        await assertServesNewestVersion({ client, workerName, environment });

        const liveNames = await client.listScriptSecretNames(workerName);
        const action = liveNames.includes(DEPLOY_KEY_HASH) ? 'replaced' : 'added';

        // 4. The save can be made. Nothing is written yet.
        const keySave = await planKeySave({ projectDirectory, environment, fileSystem, replace: true });

        // 5. The key, saved before anything is sent.
        const { hash, files } = await generateAndSaveDeployKey({ keySave, tooling, projectDirectory, fileSystem });

        // 6. The one write, then a read that must not fail the command.
        try {
            await putSecrets({ client, workerName, secrets: { [DEPLOY_KEY_HASH]: hash } });
        } catch (error) {
            throw describeWriteFailure(error, { environment, workerName, action, credentialSources });
        }

        const { versionId, deployed, readBackFailed } = await readDeploymentAfterWrite({ client, workerName });

        const variable = env?.[DEPLOY_KEY_VARIABLE];

        return Object.freeze({
            environment,
            worker: workerName,
            action,
            versionId,
            deployed,
            readBackFailed,
            savedTo: PROJECT_SECRETS_PATH,
            files: Object.freeze(files.map((file) => Object.freeze({ ...file }))),
            environmentVariableSet: isString(variable) && variable.trim() !== '',
        });
    } catch (error) {
        throw toCloudflareAuthUsageError(error, credentialSources);
    }
}

// The key is saved and the hash was not set. Says so, and that a second run
// finishes. Never the key or the hash: the client keeps a secret's value out
// of its errors, and this adds none.
function describeWriteFailure(error, { environment, workerName, action, credentialSources }) {
    const left = `The new deploy key is saved in ${ PROJECT_SECRETS_PATH }, and the ${ workerName } Worker still has `
        + `${ action === 'replaced' ? 'the old key\'s hash' : 'no deploy key hash' }. `
        + `Run "kixx-dev deploy-key rotate -e ${ environment }" again to finish: it makes another key and sets its hash.`;

    // The request got no answer, so nobody knows whether it was applied.
    if (error instanceof CloudflareUnreachableError) {
        return extendRefusal(
            error,
            `The new deploy key is saved in ${ PROJECT_SECRETS_PATH }, and the secret change got no answer, so the `
            + `${ workerName } Worker may have its hash or may not. Run "kixx-dev deploy-key rotate -e ${ environment }" `
            + 'again: it makes another key and sets its hash.',
        );
    }

    const guidance = describeCloudflareAuthFailure(error, credentialSources);

    if (guidance) {
        return new UsageError(`Cloudflare refused the secret change. ${ left }\n\n${ guidance }`, { cause: error });
    }

    if (error instanceof UsageError) {
        return extendRefusal(error, left);
    }

    // A failure of Cloudflare that is not the user's to fix: still say what
    // was left, without the stack of a defect.
    if (error?.name === 'CloudflareApiError') {
        return new UsageError(
            `Cloudflare refused the secret change with HTTP status ${ error.status }. ${ left }`,
            { cause: error },
        );
    }

    return error;
}
