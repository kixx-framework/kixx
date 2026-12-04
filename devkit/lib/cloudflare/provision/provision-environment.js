/**
 * `kixx-dev cloudflare provision`: create or verify what one environment
 * needs on Cloudflare, check then act (CLI-7).
 *
 * The phases run in order, and nothing is written before phase E:
 *
 * - A. Local facts and checks, with no request.
 * - B. Cloudflare reads.
 * - C. The last refusals and decisions, still with no write. The secret
 *   values are read last, so nobody types one into a run that refuses.
 * - D. The deploy key save, only when a key is generated.
 * - E. Cloudflare writes.
 * - F. Project files.
 * - G. The result.
 *
 * Each resource is a step whose functions the pipeline calls directly; there
 * is no registry of steps. A failure after the first write leaves nothing a
 * re-run can't finish: a created namespace is adopted by its name next time.
 * @module cloudflare/provision/provision-environment
 */

import defaultFileSystem from '../../file-system.js';
import CloudflareAPIClient from '../cloudflare-api-client.js';
import { readCloudflareEnvironment } from '../cloudflare-environment.js';
import { toCloudflareAuthUsageError } from '../cloudflare-auth-guidance.js';
import { CLOUDFLARE_CONFIG_FILE_NAME } from '../../cloudflare-config-loader.js';
import { editCloudflareConfig } from './cloudflare-config-edit.js';
import { createKVNamespaces, decideKVNamespaces, listKVNamespaceIdChanges } from './kv-namespaces.js';
import { reportDurableObjects } from './durable-objects.js';
import { planWorker, readWorker, saveDeployKey, writeWorker } from './worker.js';


// Stands in for every id while the edit is planned: the real ones are not
// known until the namespaces exist.
const STAND_IN_ID = '0'.repeat(32);

/**
 * @param {Object} args
 * @param {string} args.projectDirectory
 * @param {string} args.environment - The environment name, as given to `-e`
 * @param {Object} args.tooling - The project tooling bag
 * @param {Object} args.config - The merged `.kixx/config.json`
 * @param {Object} args.secrets - The merged `.kixx/secrets.json`
 * @param {string[]} [args.secretsFilepaths] - The secrets files, home layer first, for auth guidance
 * @param {Object<string, string>} args.env - The process environment
 * @param {NodeJS.ReadableStream} args.input - Where a secret prompt reads
 * @param {NodeJS.WritableStream} args.output - Where a secret prompt writes
 * @param {boolean} [args.json=false] - The run is `--json`, so nothing may prompt
 * @param {(options: { accountId: string, apiToken: string }) => Object} [args.createClient]
 * @param {import('../../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<Object>} What was created, adopted, and verified, and the files changed
 * @throws {UsageError} For every refusal, before any write
 */
export async function provisionEnvironment(args) {
    const {
        projectDirectory,
        environment: environmentName,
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

    // A. Local facts and checks.
    const model = await readCloudflareEnvironment({
        projectDirectory,
        environment: environmentName,
        tooling,
        config,
        secrets,
        env,
        fileSystem,
    });

    const { credentials } = model;
    const client = createClient({ accountId: credentials.accountId, apiToken: credentials.apiToken });

    try {
        return await provision({ model, client, tooling, projectDirectory, secrets, env, input, output, json, fileSystem });
    } catch (error) {
        throw toCloudflareAuthUsageError(error, {
            secretsFilepaths,
            tokenSource: credentials.tokenSource,
            accountIdSource: credentials.accountIdSource,
        });
    }
}

async function provision(args) {
    const { model, client, tooling, projectDirectory, secrets, env, input, output, json, fileSystem } = args;
    const { environment, workerName, configFilepath, configText, credentials } = model;
    const name = environment.name;
    const parseJsonc = tooling.tooling.parseJsonc;
    const warnings = [];
    const nextSteps = [];

    const accountIdChanges = planAccountId(credentials, warnings);
    const { compareSecretNames } = await tooling.loadSecretNames();

    // B. Cloudflare reads.
    const worker = await readWorker({ client, workerName });
    const existingNamespaces = await client.listKVNamespaces();
    const durableObjectNamespaces = await client.listDurableObjectNamespaces();

    // C. The last refusals and decisions.
    const kvDecisions = decideKVNamespaces({
        kvNamespaces: model.kvNamespaces,
        existing: existingNamespaces,
        environment: name,
        configFilepath,
    });

    const durableObjects = reportDurableObjects({
        durableObjects: model.durableObjects,
        namespaces: durableObjectNamespaces,
        workerName,
    });

    // Refuses a file it can't edit before anything is written.
    editCloudflareConfig({
        text: configText,
        filepath: configFilepath,
        parseJsonc,
        changes: [
            ...listKVNamespaceIdChanges({ decisions: kvDecisions, environment: name, standInId: STAND_IN_ID }),
            ...accountIdChanges,
        ],
    });

    // Last: it may read the secret values.
    const workerPlan = await planWorker({
        client,
        model,
        worker,
        compareSecretNames,
        projectDirectory,
        secrets,
        env,
        input,
        output,
        json,
        fileSystem,
    });

    // D. The deploy key save.
    const files = await saveDeployKey({ plan: workerPlan, tooling, projectDirectory, fileSystem });

    // E. Cloudflare writes.
    const kvNamespaces = await createKVNamespaces({ client, decisions: kvDecisions });
    const workerResult = await writeWorker({ client, plan: workerPlan });

    // F. Project files.
    const editedText = editCloudflareConfig({
        text: configText,
        filepath: configFilepath,
        parseJsonc,
        changes: [
            ...listKVNamespaceIdChanges({ decisions: kvNamespaces, environment: name }),
            ...accountIdChanges,
        ],
    });

    if (editedText !== configText) {
        await fileSystem.writeFile(configFilepath, editedText);
        files.push({ path: CLOUDFLARE_CONFIG_FILE_NAME, action: 'updated' });
    }

    // G. The result.
    return {
        environment: name,
        accountId: credentials.accountId,
        worker: workerResult.worker,
        kvNamespaces,
        durableObjects,
        secrets: workerResult.secrets,
        files,
        warnings: [ ...warnings, ...describeSecretWarnings(workerResult.secrets) ],
        nextSteps: [ ...nextSteps, ...describeSecretNextSteps(workerResult.secrets, name) ],
    };
}

// PC2: record the account id from CLOUDFLARE_ACCOUNT_ID when the file has
// none. A different recorded id is never overwritten.
function planAccountId(credentials, warnings) {
    const { accountId, accountIdSource, recordedAccountId } = credentials;

    if (accountIdSource !== 'environment-variable') {
        return [];
    }

    if (recordedAccountId === null) {
        return [ { path: [ 'accountId' ], value: accountId } ];
    }

    if (recordedAccountId !== accountId) {
        warnings.push(
            `CLOUDFLARE_ACCOUNT_ID (${ accountId }) differs from accountId in ${ CLOUDFLARE_CONFIG_FILE_NAME } `
            + `(${ recordedAccountId }). This run used CLOUDFLARE_ACCOUNT_ID and left the file as it is.`,
        );
    }

    return [];
}

function describeSecretWarnings(secrets) {
    const warnings = [];

    if (secrets.extra.length > 0) {
        warnings.push(
            `The Worker has secrets the project doesn't declare: ${ secrets.extra.join(', ') }. Nothing was deleted.`,
        );
    }

    if (secrets.deployed === false) {
        warnings.push(
            `The secret change made the Worker version ${ secrets.versionId }, which isn't serving yet: the secrets take `
            + 'effect when it is deployed, and secret changes are refused until then.',
        );
    }

    return warnings;
}

// Never the key: only where it is.
function describeSecretNextSteps(secrets, environment) {
    if (secrets.deployKeySource !== 'generated') {
        return [];
    }

    return [
        `A new deploy key for the "${ environment }" environment is saved at app.environments.${ environment }.deployKey `
        + 'in .kixx/secrets.json, which git ignores. Keep a copy, and store it in CI as the KIXX_DEPLOY_KEY secret.',
    ];
}
