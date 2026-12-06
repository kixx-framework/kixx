/**
 * The workers.dev step of provisioning, and the site origin it may record.
 *
 * - Every environment's Worker is served on workers.dev (OP9). The account
 *   must already have a workers.dev subdomain: it is an account-wide public
 *   name the developer chooses.
 * - A recorded site origin under workers.dev must be the Worker's own
 *   address, so `publish` never reaches another site (PC11).
 * - With no site origin recorded, the Worker's workers.dev address is
 *   recorded in the project's `.kixx/config.json` (OP5).
 * @module cloudflare/provision/workers-dev
 */

import UsageError from '../../usage-error.js';
import { PROJECT_SETTINGS_PATH, readProjectSettings, writeProjectSettings } from '../../environments/project-settings.js';
import { isObjectNotNull } from '../../vendor/kixx-assert/mod.js';


const WORKERS_DEV_DOMAIN = 'workers.dev';

/**
 * Sorts the recorded site origin, before any request: none, a workers.dev
 * address, or a custom host. An origin with a port can't be a Cloudflare
 * address.
 * @param {Object} args
 * @param {string} args.environment - The environment's name
 * @param {?string} args.origin - The normalized site origin, or null
 * @returns {{ kind: 'none'|'workers-dev'|'custom', origin: ?string, hostname: ?string }}
 * @throws {UsageError} When the origin has a port
 */
export function classifyOrigin(args) {
    const { environment, origin } = args;

    if (origin === null) {
        return { kind: 'none', origin: null, hostname: null };
    }

    const url = new URL(origin);

    if (url.port !== '') {
        throw new UsageError(
            `The site origin of the "${ environment }" environment, ${ origin }, has a port, so Cloudflare can't `
            + `serve it. Change app.environments.${ environment }.origin in .kixx/config.json to the address `
            + 'without the port, or remove it to use the Worker\'s workers.dev address.',
        );
    }

    const { hostname } = url;
    const kind = hostname === WORKERS_DEV_DOMAIN || hostname.endsWith(`.${ WORKERS_DEV_DOMAIN }`) ? 'workers-dev' : 'custom';

    return { kind, origin, hostname };
}

/**
 * Phase B, first request: the account's workers.dev subdomain.
 * @param {Object} args
 * @param {Object} args.client
 * @returns {Promise<string>}
 * @throws {UsageError} When the account has none
 */
export async function readAccountSubdomain(args) {
    const { client } = args;
    const subdomain = await client.getAccountSubdomain();

    if (subdomain === null) {
        throw new UsageError(
            'This Cloudflare account has no workers.dev subdomain, and every environment\'s Worker is served on '
            + 'workers.dev. Choose one in the Cloudflare dashboard (Workers & Pages), then run this again. '
            + 'Nothing was written.',
        );
    }

    return subdomain.toLowerCase();
}

/**
 * Phase B: whether an existing Worker is served on workers.dev. A Worker
 * this run creates is not read.
 * @param {Object} args
 * @param {Object} args.client
 * @param {string} args.workerName
 * @param {boolean} args.workerExists - The Worker has a version
 * @returns {Promise<?boolean>} Null when the Worker doesn't exist yet
 */
export async function readWorkersDev(args) {
    const { client, workerName, workerExists } = args;

    if (!workerExists) {
        return null;
    }

    const { enabled } = await client.getScriptSubdomain(workerName);

    return enabled;
}

/**
 * Phase C: the Worker's workers.dev address, whether to enable it, and the
 * check of a recorded workers.dev origin.
 * @param {Object} args
 * @param {string} args.environment
 * @param {string} args.workerName
 * @param {string} args.subdomain - The account's workers.dev subdomain
 * @param {?boolean} args.enabled - From {@link readWorkersDev}
 * @param {{ kind: string, origin: ?string }} args.recorded - From {@link classifyOrigin}
 * @returns {{ url: string, action: 'enabled'|'verified' }}
 * @throws {UsageError} When a recorded workers.dev origin isn't the Worker's address
 */
export function planWorkersDev(args) {
    const { environment, workerName, subdomain, enabled, recorded } = args;
    const url = `https://${ workerName }.${ subdomain }.${ WORKERS_DEV_DOMAIN }`;

    if (recorded.kind === 'workers-dev' && recorded.origin !== url) {
        throw new UsageError(
            `The site origin of the "${ environment }" environment, ${ recorded.origin }, is a workers.dev address, `
            + `but the environment's Worker is served at ${ url }. Change app.environments.${ environment }.origin `
            + 'in .kixx/config.json to that address, or remove it, then run this again. Nothing was written.',
        );
    }

    return { url, action: enabled === true ? 'verified' : 'enabled' };
}

/**
 * Phase E: serve the Worker on workers.dev, unless it is already.
 * @param {Object} args
 * @param {Object} args.client
 * @param {string} args.workerName
 * @param {{ action: string }} args.plan - From {@link planWorkersDev}
 * @returns {Promise<void>}
 */
export async function enableWorkersDev(args) {
    const { client, workerName, plan } = args;

    if (plan.action === 'enabled') {
        await client.enableScriptSubdomain(workerName);
    }
}

/**
 * Phase A: when no site origin is recorded, read the project's
 * `.kixx/config.json` and check there is room for one, before any request.
 * @param {Object} args
 * @param {string} args.projectDirectory
 * @param {string} args.environment
 * @param {{ kind: string }} args.recorded - From {@link classifyOrigin}
 * @param {import('../../file-system.js').FileSystem} args.fileSystem
 * @returns {Promise<?Object>} The plan for {@link recordOrigin}, or null when an origin is recorded
 * @throws {UsageError} When a value on the path is not an object
 */
export async function planOriginRecord(args) {
    const { projectDirectory, environment, recorded, fileSystem } = args;

    if (recorded.kind !== 'none') {
        return null;
    }

    const { filepath, exists, data } = await readProjectSettings({ projectDirectory, fileSystem });
    const keys = [ 'app', 'environments', environment ];
    let current = data;

    for (const [ index, key ] of keys.entries()) {
        const next = Object.hasOwn(current, key) ? current[key] : undefined;

        if (next === undefined || next === null) {
            current[key] = {};
        } else if (!isObjectNotNull(next) || Array.isArray(next)) {
            throw new UsageError(
                `Unable to record the site origin in ${ filepath }: the value at "${ keys.slice(0, index + 1).join('.') }" `
                + 'is not an object. Nothing was written. Fix the file, then run this again.',
            );
        }

        current = current[key];
    }

    return { data, environment, exists, settings: current };
}

/**
 * Phase F: record the Worker's workers.dev address as the site origin,
 * keeping every other key of the file.
 * @param {Object} args
 * @param {string} args.projectDirectory
 * @param {?Object} args.plan - From {@link planOriginRecord}
 * @param {string} args.url - The Worker's workers.dev address
 * @param {?string} args.recordedOrigin - The origin already recorded, or null
 * @param {import('../../file-system.js').FileSystem} args.fileSystem
 * @returns {Promise<{ origin: { value: string, action: 'recorded'|'unchanged' }, file: ?{ path: string, action: string } }>}
 */
export async function recordOrigin(args) {
    const { projectDirectory, plan, url, recordedOrigin, fileSystem } = args;

    if (!plan) {
        return { origin: { value: recordedOrigin, action: 'unchanged' }, file: null };
    }

    plan.settings.origin = url;
    await writeProjectSettings({ projectDirectory, data: plan.data, fileSystem });

    return {
        origin: { value: url, action: 'recorded' },
        file: { path: PROJECT_SETTINGS_PATH, action: plan.exists ? 'updated' : 'created' },
    };
}
