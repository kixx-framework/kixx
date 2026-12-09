/**
 * The Worker step of provisioning: the Worker exists and holds
 * `DEPLOY_KEY_HASH` and every required secret the project declares.
 *
 * - A missing Worker, or one with no version, is created by uploading the
 *   built-in placeholder, with every secret as a binding (OP1, PC9).
 * - An existing Worker that lacks any of them gets them in one bulk secret
 *   write, only when it serves its newest version (PC10, PC30).
 * - A secret already on the Worker is never overwritten.
 * - The deploy key comes from `KIXX_DEPLOY_KEY` or the settings, or is
 *   generated and saved in `.kixx/secrets.json` before anything is sent to
 *   Cloudflare (OP3, PC8).
 * - The required values come from `.env.<env>.secrets` or a masked prompt,
 *   after every check and every read (OP13, PC29).
 *
 * Never print a key, a hash, or a value.
 * @module cloudflare/provision/worker
 */

import path from 'node:path';

import UsageError from '../../usage-error.js';
import { collectSecretValues } from '../../read-secret-value.js';
import { findDeployKey } from '../../environments/resolve-environment.js';
import { hashDeployKey } from '../../environments/deploy-key-hash.js';
import { planGitignore } from '../../environments/gitignore.js';
import { PROJECT_SECRETS_PATH, readProjectSecrets, writeProjectSecrets } from '../../environments/project-settings.js';
import { assertServesNewestVersion, putSecrets, readDeploymentAfterWrite } from '../worker-secrets.js';
import { DEFAULT_COMPATIBILITY_DATE, MODULE_CONTENT_TYPE } from '../worker-upload.js';
import { assert, isNonEmptyString, isObjectNotNull } from '../../vendor/kixx-assert/mod.js';


export const DEPLOY_KEY_HASH = 'DEPLOY_KEY_HASH';

export const PLACEHOLDER_MODULE_NAME = 'placeholder.js';

// Cloudflare gives an API upload with no date 2021-11-02.
export const PLACEHOLDER_COMPATIBILITY_DATE = DEFAULT_COMPATIBILITY_DATE;

/**
 * The placeholder Worker: it answers every request with 503 until the first
 * deploy replaces it.
 * @type {string}
 */
export const PLACEHOLDER_MODULE = `export default {
    async fetch() {
        return new Response('This site has not been deployed yet.\\n', {
            status: 503,
            headers: {
                'content-type': 'text/plain; charset=utf-8',
                'cache-control': 'no-store',
            },
        });
    },
};
`;

// The server stores a key as its SHA-256, in lowercase hex.
const HASH_PATTERN = /^[0-9a-f]{64}$/;


/**
 * Phase B: what the Worker has. A Worker that lists no version gets the
 * placeholder, which would replace whatever it serves, so its deployments
 * are read too: one that has any is refused.
 * @param {Object} args
 * @param {Object} args.client
 * @param {string} args.workerName
 * @returns {Promise<{ latestVersionId: ?string, secretNames: string[] }>} `latestVersionId` is null for no Worker, or one with no version
 * @throws {UsageError} When the Worker lists no version but has a deployment
 */
export async function readWorker(args) {
    const { client, workerName } = args;

    const latestVersionId = await client.getLatestScriptVersionId(workerName);

    if (latestVersionId === null) {
        await assertNothingDeployed({ client, workerName });
        return { latestVersionId, secretNames: [] };
    }

    const secretNames = await client.listScriptSecretNames(workerName);

    return { latestVersionId, secretNames };
}

async function assertNothingDeployed({ client, workerName }) {
    let deployments;

    try {
        deployments = await client.listScriptDeployments(workerName);
    } catch (error) {
        // No such Worker.
        if (error?.name === 'CloudflareApiError' && error.status === 404) {
            return;
        }
        throw error;
    }

    if (deployments.length > 0) {
        throw new UsageError(
            `The ${ workerName } Worker lists no version on Cloudflare, but it has a deployment, so it may be serving `
            + 'code. Provisioning would upload a placeholder over it, and never replaces a Worker\'s code. Nothing '
            + 'was written. Deploy the Worker\'s code again so it has a version, or delete the Worker in the '
            + 'Cloudflare dashboard, then run this again.',
        );
    }
}

/**
 * Phase C: which secrets to set, the version check, the deploy key, and,
 * last, the values. Nothing is written. When nothing is missing, no key is
 * looked up, no file is read, and nothing is prompted.
 * @param {Object} args
 * @param {Object} args.client
 * @param {Object} args.model - From `readCloudflareEnvironment()`
 * @param {{ latestVersionId: ?string, secretNames: string[] }} args.worker - From {@link readWorker}
 * @param {Function} args.compareSecretNames - The project's own
 * @param {string} args.projectDirectory
 * @param {Object} args.secrets - The merged `.kixx/secrets.json`
 * @param {Object<string, string>} args.env
 * @param {NodeJS.ReadableStream} args.input
 * @param {NodeJS.WritableStream} args.output
 * @param {boolean} args.json
 * @param {import('../../file-system.js').FileSystem} args.fileSystem
 * @returns {Promise<Object>} The Worker plan, for {@link saveDeployKey} and {@link writeWorker}
 */
export async function planWorker(args) {
    const { client, model, worker, compareSecretNames, projectDirectory, secrets, env, input, output, json, fileSystem } = args;
    const { workerName, secretsManifest } = model;
    const environment = model.environment.name;
    const hasVersion = worker.latestVersionId !== null;
    const liveNames = worker.secretNames;

    const { missing, extra } = compareSecretNames({
        manifest: {
            required: [ ...secretsManifest.required ],
            optional: [ ...secretsManifest.optional ],
            requiredOutsideDevelopment: [ ...secretsManifest.requiredOutsideDevelopment ],
        },
        liveNames: [ ...liveNames ],
        environment,
    });

    const setDeployKeyHash = !liveNames.includes(DEPLOY_KEY_HASH);
    const toCollect = missing.filter((name) => name !== DEPLOY_KEY_HASH);
    const optionalNotSet = secretsManifest.optional.filter((name) => !liveNames.includes(name)).sort();

    const plan = {
        workerName,
        action: hasVersion ? 'verified' : 'created',
        setDeployKeyHash,
        deployKey: null,
        deployKeySource: null,
        keySave: null,
        values: {},
        sources: {},
        unchangedFromFile: [],
        optionalNotSet,
        extra: [ ...extra ],
    };

    if (hasVersion && !setDeployKeyHash && toCollect.length === 0) {
        return plan;
    }

    if (hasVersion) {
        await assertServesNewestVersion({ client, workerName });
    }

    if (setDeployKeyHash) {
        const found = findDeployKey({ environment, secrets, env });

        if (found) {
            plan.deployKey = found.deployKey;
            plan.deployKeySource = found.source;
        } else {
            plan.deployKeySource = 'generated';
            plan.keySave = await planKeySave({ projectDirectory, environment, fileSystem });
        }
    }

    const declaredNames = [
        ...secretsManifest.required,
        ...secretsManifest.optional,
        ...secretsManifest.requiredOutsideDevelopment,
    ].filter((name) => name !== DEPLOY_KEY_HASH);

    const collected = await collectSecretValues({
        names: toCollect,
        declaredNames,
        environment,
        dotenvPath: path.join(projectDirectory, `.env.${ environment }.secrets`),
        input,
        output,
        json,
        fileSystem,
    });

    plan.values = collected.values;
    plan.sources = collected.sources;
    plan.unchangedFromFile = collected.inFile.filter((name) => liveNames.includes(name));

    return plan;
}

/**
 * Phase D: when the plan generates a key, generate it with the project's
 * own `generateDeployKey()`, make sure `.gitignore` covers `.kixx/`, and save
 * the key, all before any Cloudflare write.
 * @param {Object} args
 * @param {Object} args.plan - From {@link planWorker}; gains the key and its hash
 * @param {Object} args.tooling - The project tooling bag
 * @param {string} args.projectDirectory
 * @param {import('../../file-system.js').FileSystem} args.fileSystem
 * @returns {Promise<Array<{ path: string, action: string }>>} The files written
 */
export async function saveDeployKey(args) {
    const { plan, tooling, projectDirectory, fileSystem } = args;

    if (!plan.keySave) {
        return [];
    }

    const { generateDeployKey } = await tooling.loadDeployKey();
    const { key, hash } = (await generateDeployKey()) ?? {};

    // The message must never hold what was made: it may be a key.
    assert(
        isNonEmptyString(key) && isNonEmptyString(hash) && HASH_PATTERN.test(hash),
        'The project\'s generateDeployKey() did not resolve a key and a 64-character lowercase hex hash',
    );

    const { gitignore, data, environment, exists } = plan.keySave;
    const files = [];

    if (gitignore.write) {
        await gitignore.write();
        files.push({ path: gitignore.path, action: gitignore.action });
    }

    data.app.environments[environment].deployKey = key;
    await writeProjectSecrets({ projectDirectory, data, fileSystem });
    files.push({ path: PROJECT_SECRETS_PATH, action: exists ? 'updated' : 'created' });

    plan.deployKey = key;
    plan.deployKeyHash = hash;

    return files;
}

/**
 * Phase E: upload the placeholder to a missing Worker, or make the one
 * secret write to an existing one that lacks something.
 * @param {Object} args
 * @param {Object} args.client
 * @param {Object} args.plan - From {@link planWorker}, after {@link saveDeployKey}
 * @returns {Promise<{ worker: Object, secrets: Object }>} The Worker and secrets results
 */
export async function writeWorker(args) {
    const { client, plan } = args;
    const { workerName } = plan;

    const toSet = { ...plan.values };

    if (plan.setDeployKeyHash) {
        toSet[DEPLOY_KEY_HASH] = plan.deployKeyHash ?? await hashDeployKey(plan.deployKey);
    }

    let versionId = null;
    let deployed = null;
    let readBackFailed = false;

    if (plan.action === 'created') {
        await client.uploadScript(workerName, buildPlaceholderUpload(toSet));
    } else if (Object.keys(toSet).length > 0) {
        await putSecrets({ client, workerName, secrets: toSet });
        // A read that fails must not stop the steps after this one.
        ({ versionId, deployed, readBackFailed } = await readDeploymentAfterWrite({ client, workerName }));
    }

    const set = Object.keys(plan.values).sort().map((name) => ({ name, source: plan.sources[name] }));

    return {
        worker: { name: workerName, action: plan.action },
        secrets: {
            deployKeyHash: plan.setDeployKeyHash ? 'set' : 'verified',
            deployKeySource: plan.deployKeySource,
            set,
            unchangedFromFile: [ ...plan.unchangedFromFile ],
            optionalNotSet: [ ...plan.optionalNotSet ],
            extra: [ ...plan.extra ],
            versionId,
            deployed,
            readBackFailed,
        },
    };
}

/**
 * The placeholder upload: the module, and one `secret_text` binding per
 * secret, sorted by name. Nothing else is bound.
 * @param {Object<string, string>} secrets - Names to values. Never print one.
 * @returns {{ metadata: Object, modules: Array<{ name: string, content: string, contentType: string }> }}
 */
export function buildPlaceholderUpload(secrets) {
    const bindings = Object.keys(secrets).sort().map((name) => ({ type: 'secret_text', name, text: secrets[name] }));

    return {
        metadata: {
            main_module: PLACEHOLDER_MODULE_NAME,
            compatibility_date: PLACEHOLDER_COMPATIBILITY_DATE,
            bindings,
        },
        modules: [
            { name: PLACEHOLDER_MODULE_NAME, content: PLACEHOLDER_MODULE, contentType: MODULE_CONTENT_TYPE },
        ],
    };
}

// Checks, before any write, that the key can be saved: `.gitignore` can
// cover `.kixx/`, and the project's secrets file has room at the path.
async function planKeySave({ projectDirectory, environment, fileSystem }) {
    const gitignore = await planGitignore({ projectDirectory, fileSystem });
    const { filepath, exists, data } = await readProjectSecrets({ projectDirectory, fileSystem });

    const keys = [ 'app', 'environments', environment ];
    let current = data;

    for (const [ index, key ] of keys.entries()) {
        const next = Object.hasOwn(current, key) ? current[key] : undefined;

        if (next === undefined || next === null) {
            current[key] = {};
        } else if (!isObjectNotNull(next) || Array.isArray(next)) {
            throw new UsageError(
                `Unable to save a new deploy key in ${ filepath }: the value at "${ keys.slice(0, index + 1).join('.') }" `
                + 'is not an object. Nothing was written. Fix the file, then run the command again.',
            );
        }

        current = current[key];
    }

    const recorded = Object.hasOwn(current, 'deployKey') ? current.deployKey : undefined;

    if (recorded !== undefined && recorded !== null && recorded !== '') {
        throw new UsageError(
            `Unable to save a new deploy key in ${ filepath }: app.environments.${ environment }.deployKey already holds `
            + 'a value that is not a deploy key. Nothing was written. Remove it, or replace it with the environment\'s '
            + 'deploy key, then run the command again.',
        );
    }

    return { gitignore, data, environment, exists };
}
