/**
 * The one rule for naming a Cloudflare resource after its environment's
 * Worker and its config path. What `kixx-dev add` and `kixx-dev env create`
 * write into `cloudflare-config.jsonc` and what `kixx-dev cloudflare
 * provision` suggests for a missing name come from here, so they can't
 * differ.
 * @module cloudflare/resource-names
 */

import { isNonEmptyString } from '../vendor/kixx-assert/mod.js';


/** What starts a value the developer must replace. Provisioning reads such a value as not recorded. */
export const PLACEHOLDER_PREFIX = 'replace-with-';

/**
 * Whether a value names something: a non-empty string that is not a
 * placeholder.
 * @param {*} value
 * @returns {boolean}
 */
export function isRecordedName(value) {
    return isNonEmptyString(value) && !value.startsWith(PLACEHOLDER_PREFIX);
}

/**
 * A name for the resource at a config path: `<Worker name>-<suffix>`. The
 * suffix is the config path in lowercase, with a hyphen at each word
 * boundary: `DOCUMENT_STORE` gives `document-store`, and
 * `CONTENT_STORE.kvNamespace` gives `content-store-kv-namespace`. Worker
 * names are unique per environment, so the names are too.
 * @param {Object} args
 * @param {*} args.workerName - The environment's `WORKER.name`. When it names no Worker, the result is the suffix alone.
 * @param {string} args.configPath - The resource block's dotted config path
 * @returns {string}
 */
export function suggestResourceName(args) {
    const { workerName, configPath } = args;
    const prefix = isRecordedName(workerName) ? `${ workerName }-` : '';

    return `${ prefix }${ toSuffix(configPath) }`;
}

/**
 * A name for an R2 bucket. Its suffix is the name of its member in the map
 * of buckets, by the rule of `suggestResourceName()`. A bucket of one
 * environment starts with the environment's Worker name. A shared bucket is
 * one bucket for every environment, so it starts with the app's name.
 * @param {Object} args
 * @param {string} args.bucket - The bucket's member name, such as `media`
 * @param {boolean} args.isShared - Whether the manifest marks it shared
 * @param {*} args.workerName - The environment's `WORKER.name`
 * @param {*} args.appName - The config file's top-level `name`
 * @returns {string} The suffix alone when what it starts with has no name
 */
export function suggestBucketName(args) {
    const { bucket, isShared, workerName, appName } = args;

    return suggestResourceName({ workerName: isShared ? appName : workerName, configPath: bucket });
}

/**
 * The placeholder to write when what the name starts with has no name yet:
 * `replace-with-<suffix>-name`.
 * @param {string} configPath - The resource block's dotted config path, or a bucket's member name
 * @returns {string}
 */
export function placeholderResourceName(configPath) {
    return `${ PLACEHOLDER_PREFIX }${ toSuffix(configPath) }-name`;
}

function toSuffix(configPath) {
    return configPath.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[._]/g, '-').toLowerCase();
}
