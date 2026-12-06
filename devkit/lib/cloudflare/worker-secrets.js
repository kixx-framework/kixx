/**
 * Every secret write to a Worker, and the checks around it, for
 * provisioning and the `secrets` commands.
 *
 * A secret write makes a new version of the Worker (PC30). Whether
 * Cloudflare also deploys that version is not documented, so a write is
 * allowed only when the Worker serves its newest version (PC10): it can
 * never put live a version someone uploaded and didn't deploy. Afterwards
 * the versions and deployments are read back, and `deployed` says whether
 * the new version is serving (OP15).
 * @module cloudflare/worker-secrets
 */

import { CloudflareRateLimitedError, CloudflareUnreachableError, WorkerVersionNotDeployedError } from './errors.js';
import { assert, assertNonEmptyString, isNonEmptyString, isObjectNotNull } from '../vendor/kixx-assert/mod.js';


/**
 * Refuses unless the Worker's newest deployment serves exactly its newest
 * version, at 100%.
 * @param {Object} args
 * @param {Object} args.client - The Cloudflare client
 * @param {string} args.workerName
 * @returns {Promise<string>} The newest version's id
 * @throws {WorkerVersionNotDeployedError} Exit 22, with `{ worker, latestVersionId, servedVersionIds }`
 */
export async function assertServesNewestVersion(args) {
    const { client, workerName } = args ?? {};

    const { latestVersionId, servedVersions } = await readVersions(client, workerName);
    const servedVersionIds = servedVersions.map(({ version_id }) => version_id);

    if (latestVersionId !== null && servesOnly(servedVersions, latestVersionId)) {
        return latestVersionId;
    }

    throw new WorkerVersionNotDeployedError(
        `The ${ workerName } Worker's newest version${ latestVersionId ? ` (${ latestVersionId })` : '' } is not the `
        + 'one it serves, so a secret change would put that version live. In the Cloudflare dashboard, deploy '
        + 'the newest version or roll back to the one it serves, so the Worker serves its newest version, then run '
        + 'this again.',
        { data: { worker: workerName, latestVersionId, servedVersionIds } },
    );
}

/**
 * The one secret write (PC30): sets only the named secrets, and leaves every
 * other secret on the Worker as it is.
 * @param {Object} args
 * @param {Object} args.client - The Cloudflare client
 * @param {string} args.workerName
 * @param {Object<string, string>} args.secrets - Names to values; never empty, never null. Never print a value.
 * @returns {Promise<string[]>} The names written, sorted
 */
export async function putSecrets(args) {
    const { client, workerName, secrets } = args ?? {};

    assertNonEmptyString(workerName, 'putSecrets() requires a workerName');
    assert(isRecord(secrets) && Object.keys(secrets).length > 0, 'putSecrets() requires at least one secret');
    assert(Object.values(secrets).every(isNonEmptyString), 'putSecrets() requires every secret to have a value');

    return await client.patchScriptSecrets(workerName, secrets);
}

/**
 * Reads back what a write left: the newest version, and whether the newest
 * deployment serves it at 100%.
 * @param {Object} args
 * @param {Object} args.client - The Cloudflare client
 * @param {string} args.workerName
 * @returns {Promise<{ versionId: ?string, deployed: boolean }>}
 */
export async function readDeployment(args) {
    const { client, workerName } = args ?? {};

    const { latestVersionId, servedVersions } = await readVersions(client, workerName);

    return {
        versionId: latestVersionId,
        deployed: latestVersionId !== null && servesOnly(servedVersions, latestVersionId),
    };
}

/**
 * {@link readDeployment} straight after a secret write. The write is done,
 * so a read Cloudflare fails must not fail the command: a re-run would
 * replace a secret that is set, or be refused.
 * @param {Object} args
 * @param {Object} args.client - The Cloudflare client
 * @param {string} args.workerName
 * @returns {Promise<{ versionId: ?string, deployed: ?boolean, readBackFailed: boolean }>} `versionId` and
 *     `deployed` are null when the read failed
 */
export async function readDeploymentAfterWrite(args) {
    try {
        return { ...await readDeployment(args), readBackFailed: false };
    } catch (error) {
        if (!isCloudflareFailure(error)) {
            throw error;
        }

        return { versionId: null, deployed: null, readBackFailed: true };
    }
}

function isCloudflareFailure(error) {
    return error?.name === 'CloudflareApiError'
        || error instanceof CloudflareUnreachableError
        || error instanceof CloudflareRateLimitedError;
}

async function readVersions(client, workerName) {
    const latestVersionId = await client.getLatestScriptVersionId(workerName);
    const deployments = latestVersionId === null ? [] : await client.listScriptDeployments(workerName);

    // "The first deployment in the list is the latest deployment actively
    // serving traffic."
    const servedVersions = Array.isArray(deployments[0]?.versions) ? deployments[0].versions : [];

    return { latestVersionId, servedVersions };
}

function servesOnly(servedVersions, versionId) {
    return servedVersions.length === 1
        && servedVersions[0].version_id === versionId
        && servedVersions[0].percentage === 100;
}

// Not kixx-assert's isPlainObject(): it is false for an object with an own
// "constructor" key, and "constructor" may name a secret.
function isRecord(value) {
    if (!isObjectNotNull(value) || Array.isArray(value)) {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
