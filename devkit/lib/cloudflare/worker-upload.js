/**
 * The one multipart upload a deploy sends: its metadata and its modules.
 * Pure: it reads no file and makes no request.
 *
 * The upload never holds `keep_bindings`, `migrations`, `tags`, or a
 * `secret_text` binding. Secrets are carried by `inherit` bindings, so the
 * caller uploads with `bindingsInherit: 'strict'`.
 * @module cloudflare/worker-upload
 */

import UsageError from '../usage-error.js';
import { bindingNamesOfType, buildWorkerBindings } from './worker-bindings.js';
import { buildDurableObjectExports } from './durable-object-exports.js';
import { assert, assertNonEmptyString, isNonEmptyString, isObjectNotNull, isString } from '../vendor/kixx-assert/mod.js';


/**
 * The compatibility date of an upload whose environment sets none, and of
 * the placeholder Worker. Fixed, so one kixx-dev version always uploads the
 * same thing.
 * @type {string}
 */
export const DEFAULT_COMPATIBILITY_DATE = '2026-12-01';

/** A module part's content type. */
export const MODULE_CONTENT_TYPE = 'application/javascript+module';

const WORKER_VERSION_KEY = 'WORKER_VERSION';

// Copied into the metadata as they are, in this order.
const PASSED_THROUGH_KEYS = Object.freeze([ 'limits', 'placement', 'cache_options', 'observability' ]);

const WORKER_VERSION_KEYS = Object.freeze([ 'compatibility_date', 'compatibility_flags', ...PASSED_THROUGH_KEYS ]);

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

// Cloudflare's limits on the two annotations.
const MAX_MESSAGE_LENGTH = 1000;
const MAX_TAG_BYTES = 100;

const SHORT_COMMIT_LENGTH = 12;

/**
 * Reads `environments.<env>.WORKER_VERSION` of `cloudflare-config.jsonc`:
 * the upload settings a project may choose for itself.
 * @param {import('./cloudflare-environment.js').CloudflareEnvironment} model
 * @returns {Object} The settings given, each under its metadata key; empty when the block is absent
 * @throws {UsageError} When the block or a setting is malformed, or a key is not one of the allowed ones
 */
export function readWorkerVersionSettings(model) {
    const environmentName = model.environment.name;
    const basePath = `environments.${ environmentName }.${ WORKER_VERSION_KEY }`;
    const block = readOwn(readOwn(readOwn(model.cloudflareConfig, 'environments'), environmentName), WORKER_VERSION_KEY);

    const problem = (dottedPath, rule) => new UsageError(`${ dottedPath } in ${ model.configFilepath } ${ rule }`);

    if (block === undefined || block === null) {
        return {};
    }

    if (!isRecord(block)) {
        throw problem(basePath, 'must be an object.');
    }

    const settings = {};

    for (const key of Object.keys(block)) {
        if (!WORKER_VERSION_KEYS.includes(key)) {
            throw problem(`${ basePath }.${ key }`, `is not a setting kixx-dev sends. The allowed keys are ${ WORKER_VERSION_KEYS.join(', ') }.`);
        }
    }

    // Read in a fixed order, so the metadata doesn't follow the file's.
    for (const key of WORKER_VERSION_KEYS) {
        if (!Object.hasOwn(block, key)) {
            continue;
        }

        const value = block[key];
        const dottedPath = `${ basePath }.${ key }`;

        if (key === 'compatibility_date') {
            if (!isCalendarDate(value)) {
                throw problem(dottedPath, 'must be a date as "YYYY-MM-DD", such as "2026-12-01".');
            }
        } else if (key === 'compatibility_flags') {
            if (!Array.isArray(value) || !value.every(isNonEmptyString)) {
                throw problem(dottedPath, 'must be a list of flag names.');
            }
        } else if (!isRecord(value)) {
            throw problem(dottedPath, 'must be an object.');
        }

        settings[key] = structuredClone(value);
    }

    return settings;
}

/**
 * @typedef {Object} WorkerUploadSummary
 * @property {number} moduleCount
 * @property {number} sizeBytes - The modules' size as UTF-8
 * @property {string} compatibilityDate
 * @property {string[]} plainTextNames - Sorted
 * @property {string[]} inheritedSecretNames - Sorted
 * @property {string[]} durableObjectClasses - In declaration order
 */

/**
 * @param {Object} args
 * @param {import('./cloudflare-environment.js').CloudflareEnvironment} args.model
 * @param {string} args.buildId
 * @param {string} args.commit - The commit being deployed, as a git object id, for the version's message
 * @param {Object<string, string>} [args.envars] - Values from `.env.<env>`
 * @param {{ mainModule: string, modules: Array<{ name: string, content: string }> }} args.packaged - What
 *     `packageWorkerModules()` resolved
 * @param {string[]} [args.secretNames] - The names of the secrets on the Worker
 * @param {string[]} [args.classesToDelete] - The Durable Object classes this upload deletes: those the environment
 *     marks deleted that the Worker still has
 * @returns {{ metadata: Object, modules: Array<{ name: string, content: string, contentType: string }>, summary: WorkerUploadSummary }}
 *     `metadata` and `modules` are what `client.uploadScript()` takes
 * @throws {UsageError} For a refused `WORKER_VERSION`, a KV namespace with no id, and a name that can't be bound
 */
export function buildWorkerUpload(args) {
    const { model, buildId, commit, envars = {}, packaged, secretNames = [], classesToDelete = [] } = args ?? {};

    assertNonEmptyString(buildId, 'buildWorkerUpload() requires a buildId');
    assertNonEmptyString(commit, 'buildWorkerUpload() requires a commit');
    assert(Array.isArray(packaged?.modules) && packaged.modules.length > 0, 'buildWorkerUpload() requires modules');
    assert(
        packaged.modules.some(({ name }) => name === packaged.mainModule),
        'buildWorkerUpload() requires the main module among the modules',
    );

    const settings = readWorkerVersionSettings(model);
    const bindings = buildWorkerBindings({ model, buildId, envars, secretNames });
    const compatibilityDate = settings.compatibility_date ?? DEFAULT_COMPATIBILITY_DATE;

    const metadata = {
        main_module: packaged.mainModule,
        compatibility_date: compatibilityDate,
    };

    if (settings.compatibility_flags) {
        metadata.compatibility_flags = settings.compatibility_flags;
    }

    for (const key of PASSED_THROUGH_KEYS) {
        if (settings[key]) {
            metadata[key] = settings[key];
        }
    }

    metadata.bindings = bindings;
    metadata.exports = buildDurableObjectExports(model.durableObjects, classesToDelete);
    metadata.annotations = buildAnnotations({ buildId, commit });

    const encoder = new TextEncoder();
    let sizeBytes = 0;

    const modules = packaged.modules.map(({ name, content }) => {
        assert(isString(content), 'buildWorkerUpload() requires each module\'s content');
        sizeBytes += encoder.encode(content).length;

        return { name, content, contentType: MODULE_CONTENT_TYPE };
    });

    return {
        metadata,
        modules,
        summary: {
            moduleCount: modules.length,
            sizeBytes,
            compatibilityDate,
            plainTextNames: bindingNamesOfType(bindings, 'plain_text'),
            inheritedSecretNames: bindingNamesOfType(bindings, 'inherit'),
            durableObjectClasses: model.durableObjects.map(({ className }) => className),
        },
    };
}

function buildAnnotations({ buildId, commit }) {
    const message = `kixx-dev deploy: ${ commit.slice(0, SHORT_COMMIT_LENGTH) } build ${ buildId }`;
    const annotations = { 'workers/message': message.slice(0, MAX_MESSAGE_LENGTH) };

    if (new TextEncoder().encode(buildId).length <= MAX_TAG_BYTES) {
        annotations['workers/tag'] = buildId;
    }

    return annotations;
}

// A real day of the calendar, so "2026-13-40" is refused here and not by Cloudflare.
function isCalendarDate(value) {
    const match = isString(value) ? DATE_PATTERN.exec(value) : null;

    if (!match) {
        return false;
    }

    const date = new Date(`${ value }T00:00:00Z`);

    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function readOwn(value, key) {
    return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

// Not kixx-assert's isPlainObject(): it is false for an object with an own
// "constructor" key, and "constructor" may name an environment.
function isRecord(value) {
    if (!isObjectNotNull(value) || Array.isArray(value)) {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
