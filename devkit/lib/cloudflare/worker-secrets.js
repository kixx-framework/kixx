/**
 * Every secret write to a Worker, and the checks around it, for
 * provisioning and the `secrets` commands; and the read of what a Worker
 * serves, which a deploy makes before it carries the secrets over.
 *
 * A secret write makes a new version of the Worker (PC30). Whether
 * Cloudflare also deploys that version is not documented, so a write is
 * allowed only when the Worker serves its newest version (PC10): it can
 * never put live a version someone uploaded and didn't deploy. Afterwards
 * the versions and deployments are read back, and `deployed` says whether
 * the new version is serving (OP15).
 * @module cloudflare/worker-secrets
 */

import CloudflareApiError from './cloudflare-api-error.js';
import { CloudflareRateLimitedError, CloudflareUnreachableError, WorkerVersionNotDeployedError } from './errors.js';
import { assert, assertNonEmptyString, isNonEmptyString, isObjectNotNull } from '../vendor/kixx-assert/mod.js';


const DASHBOARD_REMEDY = 'In the Cloudflare dashboard, deploy the newest version, then run this again.';

/**
 * Refuses unless the Worker's newest deployment serves exactly its newest
 * version, at 100%.
 * @param {Object} args
 * @param {Object} args.client - The Cloudflare client
 * @param {string} args.workerName
 * @param {string} args.environment - The environment's name, for the command the refusal names
 * @returns {Promise<string>} The newest version's id
 * @throws {WorkerVersionNotDeployedError} Exit 22, with `{ worker, latestVersionId, servedVersionIds }`
 */
export async function assertServesNewestVersion(args) {
    const { client, workerName, environment } = args ?? {};

    assertNonEmptyString(environment, 'assertServesNewestVersion() requires an environment name');

    const { latestVersionId, servedVersions } = await readVersions(client, workerName);

    if (latestVersionId !== null && servesOnly(servedVersions, latestVersionId)) {
        return latestVersionId;
    }

    // A deploy can replace the newest version only when one version serves.
    const remedy = servesOneVersion(servedVersions)
        ? 'In the Cloudflare dashboard, deploy the newest version, then run this again, or run '
            + `"kixx-dev deploy -e ${ environment } --allow-downtime" to replace it.`
        : DASHBOARD_REMEDY;

    throw newestVersionNotServed({
        workerName,
        latestVersionId,
        servedVersions,
        consequence: 'so a secret change would put that version live',
        remedy,
    });
}

/**
 * @typedef {Object} ServedWorker
 * @property {?string} versionId - The version the Worker serves; null when the Worker doesn't exist or has no
 *     version
 * @property {?string} newestVersionId - The Worker's newest version: the same id, unless `allowDowntime` let a
 *     rolled-back Worker through
 * @property {string[]} secretNames - The names of the Worker's secrets, sorted
 * @property {?string} buildId - The served version's `BUILD_ID`; null when it binds none, as the
 *     placeholder does
 * @property {?string} environment - The served version's `ENVIRONMENT`, or null
 */

/**
 * Reads what a Worker serves, for a deploy: its version, its secret names,
 * and the build it runs. The secret names are read only after the Worker is
 * shown to serve its newest version, because Cloudflare lists the newest
 * version's.
 *
 * With `allowDowntime`, a Worker that serves one older version at 100% (a
 * rollback) is read too: the build is the served version's, and the secret
 * names are still the newest version's, which is what an upload inherits
 * from. A Worker split across two versions is refused either way.
 *
 * It reads a binding's `text` only when the binding is `plain_text`, and
 * returns nothing else of any binding.
 * @param {Object} args
 * @param {Object} args.client - The Cloudflare client
 * @param {string} args.workerName
 * @param {boolean} [args.allowDowntime=false]
 * @returns {Promise<Readonly<ServedWorker>>}
 * @throws {WorkerVersionNotDeployedError} Exit 22, when the newest version is not the one served
 * @throws {CloudflareApiError} When Cloudflare's answer doesn't say what the version binds
 */
export async function readServedWorker(args) {
    const { client, workerName, allowDowntime = false } = args ?? {};

    assertNonEmptyString(workerName, 'readServedWorker() requires a workerName');

    const { latestVersionId, servedVersions } = await readVersions(client, workerName);

    if (latestVersionId === null) {
        return Object.freeze({
            versionId: null,
            newestVersionId: null,
            secretNames: Object.freeze([]),
            buildId: null,
            environment: null,
        });
    }

    const rolledBack = !servesOnly(servedVersions, latestVersionId) && servesOneVersion(servedVersions);

    if (!servesOnly(servedVersions, latestVersionId) && !(rolledBack && allowDowntime)) {
        throw newestVersionNotServed({
            workerName,
            latestVersionId,
            servedVersions,
            consequence: 'so an upload would carry the secrets of a version that isn\'t live',
            remedy: rolledBack
                ? `${ DASHBOARD_REMEDY } Or run this again with --allow-downtime: the upload then replaces the `
                    + 'newest version, and carries its secrets.'
                : DASHBOARD_REMEDY,
        });
    }

    const servedVersionId = servedVersions[0].version_id;
    const secretNames = await client.listScriptSecretNames(workerName);
    const version = await client.getScriptVersion(workerName, servedVersionId);
    const bindings = version?.resources?.bindings;

    // Never read as "no BUILD_ID": that would make this a first deploy.
    if (!Array.isArray(bindings)) {
        throw new CloudflareApiError(
            `Cloudflare answered for version ${ servedVersionId } of the ${ workerName } Worker without a list of `
            + 'its bindings, so kixx-dev can\'t read what the Worker serves',
            { status: 200, method: 'GET', url: `workers/scripts/${ workerName }/versions/${ servedVersionId }` },
        );
    }

    return Object.freeze({
        versionId: servedVersionId,
        newestVersionId: latestVersionId,
        secretNames: Object.freeze([ ...secretNames ]),
        buildId: readPlainText(bindings, 'BUILD_ID'),
        environment: readPlainText(bindings, 'ENVIRONMENT'),
    });
}

// The one place a binding's `text` is read.
function readPlainText(bindings, name) {
    const binding = bindings.find((entry) => {
        return isObjectNotNull(entry) && entry.type === 'plain_text' && entry.name === name;
    });

    return binding && isNonEmptyString(binding.text) ? binding.text : null;
}

function newestVersionNotServed({ workerName, latestVersionId, servedVersions, consequence, remedy }) {
    const servedVersionIds = servedVersions.map(({ version_id }) => version_id);

    return new WorkerVersionNotDeployedError(
        `The ${ workerName } Worker's newest version${ latestVersionId ? ` (${ latestVersionId })` : '' } is not the `
        + `one it serves, ${ consequence }. ${ remedy }`,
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

// One version at 100%: the newest, or after a rollback an older one.
function servesOneVersion(servedVersions) {
    return servedVersions.length === 1
        && isNonEmptyString(servedVersions[0].version_id)
        && servedVersions[0].percentage === 100;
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
