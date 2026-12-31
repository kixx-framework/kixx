/**
 * The model `readCloudflareEnvironment()` returns for a project with no
 * plugins whose resources are provisioned, for tests of what is built from
 * it. Frozen as the real one is.
 */

export const CONFIG_FILEPATH = '/work/my-site/cloudflare-config.jsonc';

/**
 * @param {Object} [options]
 * @param {Object} [options.environment] - Replaces `{ name, branch, origin }`
 * @param {Object} [options.block] - Keys merged into the environment's block of the parsed config
 * @param {Array<Object>} [options.kvNamespaces] - Replaces the two of core
 * @param {Array<Object>} [options.d1Databases] - None by default, as for a project with no plugins
 * @param {Array<Object>} [options.r2Buckets] - None by default, as for a project with no plugins
 * @param {Array<Object>} [options.durableObjects] - Added after core's one
 * @param {Object} [options.secretsManifest] - Replaces the manifest's three lists
 * @returns {Readonly<Object>}
 */
export function makeCloudflareModel(options) {
    const {
        environment = { name: 'production', branch: 'main', origin: 'https://www.example.com' },
        block = {},
        kvNamespaces = [
            {
                owner: 'kixx',
                config: 'KEY_VALUE_STORE',
                bindingName: 'KEY_VALUE_STORE',
                namespaceName: 'my-site-key-value-store',
                namespaceId: 'kv-key-value-id',
            },
            {
                owner: 'kixx',
                config: 'CONTENT_STORE.kvNamespace',
                bindingName: 'CA_STORE_KV_STORE',
                namespaceName: 'my-site-content-store',
                namespaceId: 'kv-content-id',
            },
        ],
        d1Databases = [],
        r2Buckets = [],
        durableObjects = [],
        secretsManifest = { required: [], optional: [ 'API_KEY' ], requiredOutsideDevelopment: [ 'DEPLOY_KEY_HASH' ] },
    } = options ?? {};

    return deepFreeze({
        environment,
        configFilepath: CONFIG_FILEPATH,
        configText: '',
        cloudflareConfig: {
            name: 'my-site',
            environments: {
                [environment.name]: { WORKER: { name: 'my-site' }, ...block },
            },
        },
        credentials: {},
        workerName: 'my-site',
        kvNamespaces,
        kvNamespaceIdsElsewhere: [],
        d1Databases,
        d1DatabaseIdsElsewhere: [],
        r2Buckets,
        durableObjects: [
            {
                owner: 'kixx',
                className: 'ContentAddressableIndexStore',
                config: 'CONTENT_STORE.durableObject',
                bindingName: 'CA_STORE_DURABLE_OBJECT',
            },
            ...durableObjects,
        ],
        secretsManifest,
    });
}

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
    }

    return value;
}
