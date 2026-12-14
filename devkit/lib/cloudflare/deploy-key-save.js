/**
 * Making a deploy key and saving it in the project's git-ignored
 * `.kixx/secrets.json`, for provisioning (a Worker with no key) and for
 * `deploy-key rotate` (a new key in place of the recorded one).
 *
 * The plan is made before any write and the key is saved before anything is
 * sent to Cloudflare: a saved key that never reached the server is harmless,
 * and a hash set for a key nobody kept locks the developer out.
 *
 * Never print a key or a hash.
 * @module cloudflare/deploy-key-save
 */

import { planGitignore } from '../environments/gitignore.js';
import { PROJECT_SECRETS_PATH, readProjectSecrets, writeProjectSecrets } from '../environments/project-settings.js';
import UsageError from '../usage-error.js';
import { assert, isNonEmptyString, isObjectNotNull } from '../vendor/kixx-assert/mod.js';


// The server stores a key as its SHA-256, in lowercase hex.
const HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Checks, before any write, that the key can be saved: `.gitignore` can
 * cover `.kixx/`, and the project's secrets file has room at
 * `app.environments.<environment>.deployKey`. Writes nothing.
 * @param {Object} args
 * @param {string} args.projectDirectory
 * @param {string} args.environment - The environment's name
 * @param {import('../file-system.js').FileSystem} args.fileSystem
 * @param {boolean} [args.replace=false] - Allow a value recorded at the path: the save overwrites it
 * @returns {Promise<Object>} The plan, for {@link generateAndSaveDeployKey}
 * @throws {UsageError} When the file can't take the key
 */
export async function planKeySave(args) {
    const { projectDirectory, environment, fileSystem, replace = false } = args;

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
    const hasRecorded = recorded !== undefined && recorded !== null && recorded !== '';

    if (hasRecorded && !replace) {
        throw new UsageError(
            `Unable to save a new deploy key in ${ filepath }: app.environments.${ environment }.deployKey already holds `
            + 'a value that is not a deploy key. Nothing was written. Remove it, or replace it with the environment\'s '
            + 'deploy key, then run the command again.',
        );
    }

    return { gitignore, data, environment, exists };
}

/**
 * Makes a key with the project's own `generateDeployKey()`, makes sure
 * `.gitignore` covers `.kixx/`, and saves the key. Every other key of the
 * secrets file is kept.
 * @param {Object} args
 * @param {Object} args.keySave - From {@link planKeySave}
 * @param {Object} args.tooling - The project tooling bag
 * @param {string} args.projectDirectory
 * @param {import('../file-system.js').FileSystem} args.fileSystem
 * @returns {Promise<{ key: string, hash: string, files: Array<{ path: string, action: string }> }>}
 *     Never print `key` or `hash`.
 */
export async function generateAndSaveDeployKey(args) {
    const { keySave, tooling, projectDirectory, fileSystem } = args;

    const { generateDeployKey } = await tooling.loadDeployKey();
    const { key, hash } = (await generateDeployKey()) ?? {};

    // The message must never hold what was made: it may be a key.
    assert(
        isNonEmptyString(key) && isNonEmptyString(hash) && HASH_PATTERN.test(hash),
        'The project\'s generateDeployKey() did not resolve a key and a 64-character lowercase hex hash',
    );

    const { gitignore, data, environment, exists } = keySave;
    const files = [];

    if (gitignore.write) {
        await gitignore.write();
        files.push({ path: gitignore.path, action: gitignore.action });
    }

    data.app.environments[environment].deployKey = key;
    await writeProjectSecrets({ projectDirectory, data, fileSystem });
    files.push({ path: PROJECT_SECRETS_PATH, action: exists ? 'updated' : 'created' });

    return { key, hash, files };
}
