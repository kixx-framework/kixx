/**
 * `kixx-dev cloudflare provision`: create or verify what one environment
 * needs on Cloudflare, check then act (CLI-7).
 *
 * The phases run in order, and nothing is written before phase E:
 *
 * - A. Local facts and checks, with no request.
 * - B. Cloudflare reads.
 * - C. The last refusals and decisions, still with no write.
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
        return await provision({ model, client, tooling, fileSystem });
    } catch (error) {
        throw toCloudflareAuthUsageError(error, {
            secretsFilepaths,
            tokenSource: credentials.tokenSource,
            accountIdSource: credentials.accountIdSource,
        });
    }
}

async function provision({ model, client, tooling, fileSystem }) {
    const { environment, workerName, configFilepath, configText, credentials } = model;
    const name = environment.name;
    const parseJsonc = tooling.tooling.parseJsonc;
    const warnings = [];

    const accountIdChanges = planAccountId(credentials, warnings);

    // B. Cloudflare reads.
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

    // E. Cloudflare writes.
    const kvNamespaces = await createKVNamespaces({ client, decisions: kvDecisions });

    // F. Project files.
    const files = [];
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
        worker: workerName,
        accountId: credentials.accountId,
        kvNamespaces,
        durableObjects,
        files,
        warnings,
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
