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
 * re-run can't finish: a created namespace, database, or bucket is found
 * by its name next time.
 * A failure after phase D saved a key says so: the next run finds the key
 * saved, and no longer tells anyone to copy it.
 * @module cloudflare/provision/provision-environment
 */

import defaultFileSystem from '../../file-system.js';
import UsageError from '../../usage-error.js';
import CloudflareAPIClient from '../cloudflare-api-client.js';
import CloudflareApiError from '../cloudflare-api-error.js';
import { readCloudflareEnvironment } from '../cloudflare-environment.js';
import { toCloudflareAuthUsageError } from '../cloudflare-auth-guidance.js';
import { CLOUDFLARE_CONFIG_FILE_NAME } from '../../config-file-names.js';
import { PROJECT_SECRETS_PATH, PROJECT_SETTINGS_PATH } from '../../environments/project-settings.js';
import { editCloudflareConfig } from './cloudflare-config-edit.js';
import { createKVNamespaces, decideKVNamespaces, listKVNamespaceIdChanges } from './kv-namespaces.js';
import { createD1Databases, decideD1Databases, listD1DatabaseIdChanges } from './d1-databases.js';
import { createR2Buckets, readR2Buckets } from './r2-buckets.js';
import { reportDurableObjects } from './durable-objects.js';
import { planWorker, readWorker, saveDeployKey, writeWorker } from './worker.js';
import {
    classifyOrigin,
    enableWorkersDev,
    planOriginRecord,
    planWorkersDev,
    readAccountSubdomain,
    readWorkersDev,
    recordOrigin,
} from './workers-dev.js';
import { attachCustomDomain, planCustomDomain, readCustomDomain } from './custom-domain.js';


// Stands in for every id while the edit is planned: the real ones are not
// known until the namespaces and databases exist.
const STAND_IN_ID = '0'.repeat(32);

// The project files that are code: the code fingerprint covers them.
const CODE_FILES = Object.freeze([ CLOUDFLARE_CONFIG_FILE_NAME, PROJECT_SETTINGS_PATH ]);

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

    // What a failure must report: the files phase D wrote.
    const progress = { keyFiles: [] };

    try {
        return await provision({
            model,
            client,
            tooling,
            projectDirectory,
            secrets,
            env,
            input,
            output,
            json,
            fileSystem,
            progress,
        });
    } catch (error) {
        const translated = toCloudflareAuthUsageError(error, {
            secretsFilepaths,
            tokenSource: credentials.tokenSource,
            accountIdSource: credentials.accountIdSource,
        });

        throw noteSavedDeployKey(translated, { files: progress.keyFiles, environment: model.environment.name });
    }
}

async function provision(args) {
    const { model, client, tooling, projectDirectory, secrets, env, input, output, json, fileSystem, progress } = args;
    const { environment, workerName, configFilepath, configText, credentials } = model;
    const name = environment.name;
    const parseJsonc = tooling.tooling.parseJsonc;
    const warnings = [];

    const accountIdChanges = planAccountId(credentials, warnings);
    const { compareSecretNames } = await tooling.loadSecretNames();
    const recordedOrigin = classifyOrigin({ environment: name, origin: environment.origin });
    const originPlan = await planOriginRecord({ projectDirectory, environment: name, recorded: recordedOrigin, fileSystem });

    // B. Cloudflare reads. The account subdomain first, so an authentication
    // failure surfaces on the first request.
    const subdomain = await readAccountSubdomain({ client });
    const worker = await readWorker({ client, workerName });
    const workersDevEnabled = await readWorkersDev({ client, workerName, workerExists: worker.latestVersionId !== null });
    const existingNamespaces = await client.listKVNamespaces();
    // Read only when the project declares a database: a project with none
    // needs no D1 permission on its token.
    const existingDatabases = model.d1Databases.length > 0 ? await client.listD1Databases() : [];
    const r2Decisions = await readR2Buckets({ client, r2Buckets: model.r2Buckets });
    const durableObjectNamespaces = await client.listDurableObjectNamespaces();

    const customDomainFacts = recordedOrigin.kind === 'custom'
        ? await readCustomDomain({ client, hostname: recordedOrigin.hostname })
        : null;

    // C. The last refusals and decisions.
    const workersDevPlan = planWorkersDev({
        environment: name,
        workerName,
        subdomain,
        enabled: workersDevEnabled,
        recorded: recordedOrigin,
    });

    const customDomainPlan = customDomainFacts
        ? planCustomDomain({ facts: customDomainFacts, workerName, environment: name })
        : null;

    const kvDecisions = decideKVNamespaces({
        kvNamespaces: model.kvNamespaces,
        existing: existingNamespaces,
        recordedElsewhere: model.kvNamespaceIdsElsewhere,
        environment: name,
        configFilepath,
    });

    const d1Decisions = decideD1Databases({
        d1Databases: model.d1Databases,
        existing: existingDatabases,
        recordedElsewhere: model.d1DatabaseIdsElsewhere,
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
            ...listD1DatabaseIdChanges({ decisions: d1Decisions, environment: name, standInId: STAND_IN_ID }),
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
    progress.keyFiles = [ ...files ];

    // E. Cloudflare writes.
    const kvNamespaces = await createKVNamespaces({ client, decisions: kvDecisions });
    const d1Databases = await createD1Databases({ client, decisions: d1Decisions });
    const r2Buckets = await createR2Buckets({ client, decisions: r2Decisions });
    const workerResult = await writeWorker({ client, plan: workerPlan });
    await enableWorkersDev({ client, workerName, plan: workersDevPlan });
    const customDomain = await attachCustomDomain({ client, workerName, plan: customDomainPlan });

    // F. Project files.
    const editedText = editCloudflareConfig({
        text: configText,
        filepath: configFilepath,
        parseJsonc,
        changes: [
            ...listKVNamespaceIdChanges({ decisions: kvNamespaces, environment: name }),
            ...listD1DatabaseIdChanges({ decisions: d1Databases, environment: name }),
            ...accountIdChanges,
        ],
    });

    if (editedText !== configText) {
        await fileSystem.writeFile(configFilepath, editedText);
        files.push({ path: CLOUDFLARE_CONFIG_FILE_NAME, action: 'updated' });
    }

    const { origin, file: settingsFile } = await recordOrigin({
        projectDirectory,
        plan: originPlan,
        url: workersDevPlan.url,
        recordedOrigin: recordedOrigin.origin,
        fileSystem,
    });

    if (settingsFile) {
        files.push(settingsFile);
    }

    // G. The result.
    const secretsResult = workerResult.secrets;

    return {
        environment: name,
        accountId: credentials.accountId,
        worker: workerResult.worker,
        kvNamespaces,
        d1Databases,
        r2Buckets,
        durableObjects,
        secrets: secretsResult,
        workersDev: { url: workersDevPlan.url, action: workersDevPlan.action },
        customDomain,
        origin,
        files,
        nextSteps: [
            ...describeCommitSteps(files, name),
            ...describeSecretNextSteps(secretsResult, name),
            ...describeCustomDomainSteps(customDomain),
            ...describeUnsetSecrets(secretsResult, name),
        ],
        warnings: [ ...warnings, ...describeSecretWarnings(secretsResult) ],
    };
}

// Partial success: a later failure adds what phase D left behind, as the
// same class of error. Never the key: only where it is.
function noteSavedDeployKey(error, { files, environment }) {
    if (!files.some(({ path }) => path === PROJECT_SECRETS_PATH)) {
        return error;
    }

    const others = files.filter(({ path }) => path !== PROJECT_SECRETS_PATH);
    const alsoWritten = others.map(({ path, action }) => ` ${ path } was ${ action }: commit it.`).join('');

    const note = `Before this failed, a new deploy key for the "${ environment }" environment was saved at `
        + `app.environments.${ environment }.deployKey in ${ PROJECT_SECRETS_PATH }, which git ignores. The next run `
        + `uses it. Keep a copy, and store it in CI as the KIXX_DEPLOY_KEY secret.${ alsoWritten }`;

    const message = `${ error.message }\n\n${ note }`;

    if (error instanceof UsageError) {
        const options = { cause: error.cause };

        if (error.data !== undefined) {
            options.data = error.data;
        }

        return new error.constructor(message, options);
    }

    if (error?.name === 'CloudflareApiError') {
        const { status, errors, method, url, tokenStatus, cause } = error;
        return new CloudflareApiError(message, { status, errors, method, url, tokenStatus, cause });
    }

    // A defect is reported as it is.
    return error;
}

// The git-ignored secrets file is never committed.
function describeCommitSteps(files, environment) {
    const tracked = files.map(({ path }) => path).filter((path) => path !== PROJECT_SECRETS_PATH);

    if (tracked.length === 0) {
        return [];
    }

    const steps = [
        'Commit the changed files:\n'
        + `    git add ${ tracked.join(' ') }\n`
        + `    git commit -m "Provision the ${ environment } environment on Cloudflare"`,
    ];

    const code = tracked.filter((path) => CODE_FILES.includes(path));

    if (code.length > 0) {
        steps.push(
            `${ code.join(' and ') } ${ code.length === 1 ? 'is' : 'are' } code: committing ${ code.length === 1 ? 'it' : 'them' } `
            + 'gives the project a new code fingerprint, so content-only publishes to the environment are refused '
            + `until the code of that commit is deployed. Push the commit, then run "kixx-dev deploy -e ${ environment }".`,
        );
    }

    return steps;
}

function describeCustomDomainSteps(customDomain) {
    if (customDomain?.action !== 'attached') {
        return [];
    }

    return [
        `Cloudflare issues the certificate for ${ customDomain.hostname }, which may take a few minutes. Until `
        + 'then, https requests to it fail.',
    ];
}

// Names only, never a value.
function describeUnsetSecrets(secrets, environment) {
    const steps = [];

    if (secrets.optionalNotSet.length > 0) {
        steps.push(
            `Optional secrets the Worker doesn't have: ${ secrets.optionalNotSet.join(', ') }. The app runs without `
            + 'them, and provisioning never sets one. To set one:\n'
            + secrets.optionalNotSet.map((name) => `    kixx-dev secrets set -e ${ environment } ${ name }`).join('\n'),
        );
    }

    if (secrets.unchangedFromFile.length > 0) {
        steps.push(
            `.env.${ environment }.secrets holds values for ${ secrets.unchangedFromFile.join(', ') }, which the Worker `
            + 'already has. Provisioning never changes a secret that is set, so those values were not sent. To '
            + 'replace one with the value in the file:\n'
            + secrets.unchangedFromFile
                .map((name) => `    kixx-dev secrets rotate -e ${ environment } ${ name } --dotenv .env.${ environment }.secrets`)
                .join('\n'),
        );
    }

    return steps;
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

    if (secrets.readBackFailed) {
        warnings.push(
            'The secrets were set, but reading the Worker\'s versions afterwards failed, so kixx-dev can\'t say whether '
            + 'the new version is serving. Check the Worker\'s deployments in the Cloudflare dashboard.',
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
