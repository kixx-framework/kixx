/**
 * The bindings of a Worker upload, from the model
 * `readCloudflareEnvironment()` returns.
 *
 * Secrets are carried by name as `inherit` bindings: this module never
 * holds a secret's value and never emits a `secret_text` binding.
 * @module cloudflare/worker-bindings
 */

import UsageError from '../usage-error.js';
import { BINDING_NAME_RULE, RESERVED_NAMES, isBindingName } from './binding-names.js';
import { assertNonEmptyString, isNonEmptyString, isObjectNotNull, isString } from '../vendor/kixx-assert/mod.js';


/**
 * @param {Object} args
 * @param {import('./cloudflare-environment.js').CloudflareEnvironment} args.model
 * @param {string} args.buildId - Bound as `BUILD_ID`
 * @param {Object<string, string>} [args.envars] - Values from `.env.<env>`, bound as `plain_text`
 * @param {string[]} [args.secretNames] - The names of the secrets on the Worker, each carried by an `inherit` binding
 * @returns {Array<Object>} Cloudflare binding definitions, sorted by name
 * @throws {UsageError} When a KV namespace or a D1 database has no recorded id, or a name from `.env.<env>` or a secret
 *     on the Worker can't be bound
 */
export function buildWorkerBindings(args) {
    const { model, buildId, envars = {}, secretNames = [] } = args ?? {};

    assertNonEmptyString(buildId, 'buildWorkerBindings() requires a buildId');

    const { name: environmentName, branch } = model.environment;
    const provision = `kixx-dev cloudflare provision -e ${ environmentName }`;
    const envFileName = `.env.${ environmentName }`;

    // Binding name to what binds it, for the collision messages.
    const owners = new Map();
    const bindings = [];

    const add = (binding, owner) => {
        owners.set(binding.name, owner);
        bindings.push(binding);
    };

    for (const { bindingName, namespaceId, config } of model.kvNamespaces) {
        if (!isNonEmptyString(namespaceId)) {
            throw new UsageError(
                `environments.${ environmentName }.${ config }.namespaceId in ${ model.configFilepath } records no `
                + `KV namespace id. Run "${ provision }" to find or create the namespace and record its id.`,
            );
        }

        add({ type: 'kv_namespace', name: bindingName, namespace_id: namespaceId }, `${ config }.bindingName`);
    }

    // A model of a project whose core declares no D1 database has none.
    for (const { bindingName, databaseId, config } of model.d1Databases ?? []) {
        if (!isNonEmptyString(databaseId)) {
            throw new UsageError(
                `environments.${ environmentName }.${ config }.databaseId in ${ model.configFilepath } records no `
                + `D1 database id. Run "${ provision }" to find or create the database and record its id.`,
            );
        }

        // The upload API's schema names the id `database_id`, and marks the
        // older `id` deprecated (developers.cloudflare.com, read 2026-12-18;
        // the multipart metadata guide still shows `id`). Unverified against
        // a real upload until the operator's run.
        add({ type: 'd1', name: bindingName, database_id: databaseId }, `${ config }.bindingName`);
    }

    // A bucket is bound by its name. Whether it exists is provisioning's
    // question, and Cloudflare's answer to the upload.
    for (const { bindingName, bucketName, config } of model.r2Buckets ?? []) {
        add({ type: 'r2_bucket', name: bindingName, bucket_name: bucketName }, `${ config }.bindingName`);
    }

    for (const { bindingName, className, config } of model.durableObjects) {
        add({ type: 'durable_object_namespace', name: bindingName, class_name: className }, `${ config }.bindingName`);
    }

    add({ type: 'plain_text', name: 'BUILD_ID', text: buildId }, null);
    add({ type: 'plain_text', name: 'ENVIRONMENT', text: environmentName }, null);
    add({ type: 'plain_text', name: 'BRANCH', text: branch }, null);

    const declaredSecretNames = new Set([
        ...model.secretsManifest.required,
        ...model.secretsManifest.optional,
        ...model.secretsManifest.requiredOutsideDevelopment,
    ]);
    const workerSecretNames = Array.from(new Set(secretNames));

    for (const name of Object.keys(envars)) {
        const value = envars[name];
        const subject = `"${ name }" in ${ envFileName }`;

        if (!isBindingName(name)) {
            throw new UsageError(`${ subject } can't be bound to the Worker: a name is ${ BINDING_NAME_RULE }.`);
        }

        if (RESERVED_NAMES.includes(name)) {
            throw new UsageError(`${ subject } is a name kixx-dev binds itself. Remove it from ${ envFileName }.`);
        }

        if (owners.has(name)) {
            throw new UsageError(
                `${ subject } is also the binding name of ${ owners.get(name) } in ${ model.configFilepath }. `
                + 'Rename one of them.',
            );
        }

        // The value is never quoted: a secret's value may have been put here by mistake.
        if (declaredSecretNames.has(name)) {
            throw new UsageError(
                `${ subject } is also a secret declared in example.env.secrets. A secret is never kept in `
                + `${ envFileName }: remove it from that file.`,
            );
        }

        if (workerSecretNames.includes(name)) {
            throw new UsageError(
                `${ subject } is also the name of a secret on the ${ model.workerName } Worker. `
                + `Rename it in ${ envFileName }, or delete that secret in the Cloudflare dashboard.`,
            );
        }

        if (!isString(value)) {
            throw new UsageError(`${ subject } must have a text value.`);
        }

        add({ type: 'plain_text', name, text: value }, envFileName);
    }

    for (const name of workerSecretNames) {
        const subject = `The ${ model.workerName } Worker has a secret named "${ name }"`;

        if (!isBindingName(name)) {
            throw new UsageError(`${ subject }, which can't be carried to a new version: a name is ${ BINDING_NAME_RULE }.`);
        }

        if (owners.has(name)) {
            const owner = owners.get(name);
            const other = owner
                ? `${ owner } in ${ model.configFilepath } also binds. Rename that binding`
                : 'kixx-dev binds itself. Delete that secret in the Cloudflare dashboard';

            throw new UsageError(`${ subject }, which ${ other }, then run this again.`);
        }

        add({ type: 'inherit', name }, null);
    }

    return bindings.sort(compareNames);
}

function compareNames(a, b) {
    if (a.name === b.name) {
        return 0;
    }

    return a.name < b.name ? -1 : 1;
}

/**
 * The names of an upload's bindings of one type, in the bindings' order.
 * @param {Array<Object>} bindings
 * @param {string} type - Such as `plain_text` or `inherit`
 * @returns {string[]}
 */
export function bindingNamesOfType(bindings, type) {
    return bindings.filter((binding) => isObjectNotNull(binding) && binding.type === type).map(({ name }) => name);
}
