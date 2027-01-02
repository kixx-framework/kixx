// Shared setup for the admin plugin's tests. Not a test file.
//
// Builds a request context the way boot does, with the plugin's own hooks: the
// real collections over the document store on the D1 fake, and over the
// key/value store on the Workers KV fake. Or over the Node.js stores, each in
// memory, for a test of what the stores themselves do.

import ApplicationContext from '../../../../kixx/context/application-context.js';
import Logger from '../../../../kixx/logger/logger.js';
import KeyValueStore from '../../../../kixx/adapters/cloudflare/key-value-store/lib/key-value-store.js';
import NodeKeyValueStore from '../../../../kixx/adapters/node/key-value-store/lib/key-value-store.js';
import DocumentStore from '../../../../plugins/doc-store/lib/document-store/document-store.js';
import DocumentStoreEngine from '../../../../plugins/doc-store/adapters/cloudflare/lib/document-store-engine.js';
import NodeDocumentStoreEngine from '../../../../plugins/doc-store/adapters/node/lib/document-store-engine.js';
import * as adminPlugin from '../../../../plugins/admin/plugin.js';
import { createFakeD1Database } from '../../../fakes/d1-database.js';
import { createFakeKVNamespace } from '../../../fakes/workers-kv.js';
import { readAdminManifest } from './admin-manifest.js';


// So a test that hashes a password takes no time.
export const TEST_ITERATIONS = 2;

// The id of a session or an invite that doesn't exist, in the right form.
export const UNKNOWN_ID = '0'.repeat(64);

// Values that don't have the form of a session's or an invite's id.
export const MALFORMED_IDS = [
    undefined,
    null,
    '',
    42,
    'not-an-id',
    'a'.repeat(63),
    'a'.repeat(65),
    'A'.repeat(64),
    `${ 'a'.repeat(64) }\n`,
    `${ 'a'.repeat(63) }\u0000`,
    '..',
];


/**
 * Runs a test with a request context whose collections the plugin registered.
 * @param {function(Object, { advance: function(number): void }, { appContext: Object, env: Object }): Promise<void>} fn - Takes the
 *   context, a clock that moves the key/value store's time by a number of seconds, and what makes another context
 * @param {Object} [options]
 * @param {Object} [options.env] - Environment variables beside the signing secret
 * @param {Object} [options.rateLimits] - ADMIN.rateLimits policies to use instead of the manifest's
 * @param {Object[]} [options.permissions] - Grants of other manifests, as `context.permissions` holds them
 * @param {Object[]} [options.navigation] - Navigation items of other manifests, as `context.adminPanel.navigation` holds them
 * @param {Logger} [options.logger] - Logs nothing by default
 * @param {boolean} [options.useNodeStores] - Use the Node.js stores, whose time the clock doesn't move
 * @returns {Promise<void>}
 */
export async function useAdmin(fn, options) {
    const manifest = readAdminManifest();
    const adminConfig = manifest.config.defaults.all.ADMIN;
    const logger = options?.logger ?? new Logger({ name: 'Test', level: 'NONE' });
    const d1 = createFakeD1Database();
    let offsetMs = 0;

    adminConfig.passwordHashing.iterations = TEST_ITERATIONS;
    Object.assign(adminConfig.rateLimits, options?.rateLimits);

    const env = {
        CSRF_TOKEN_SIGNING_SECRET: 'a-secret-for-tests',
        DOCUMENT_STORE: d1,
        KEY_VALUE_STORE: createFakeKVNamespace({ now: () => Date.now() + offsetMs }),
        ...options?.env,
    };

    const appContext = new ApplicationContext({
        logger,
        env,
        runtime: {},
        config: {
            environment: 'production',
            env: { ADMIN: adminConfig, DOCUMENT_STORE: { bindingName: 'DOCUMENT_STORE' } },
        },
        permissions: [
            ...manifest.permissions.map((entry) => ({ owner: 'admin', ...entry })),
            ...options?.permissions ?? [],
        ],
        adminPanel: {
            navigation: [
                ...manifest.adminPanel.navigation.map((item) => ({ owner: 'admin', ...item })),
                ...options?.navigation ?? [],
            ],
        },
    });

    const engine = options?.useNodeStores
        ? new NodeDocumentStoreEngine({ logger, path: ':memory:' })
        : new DocumentStoreEngine({ logger });
    const keyValueStore = options?.useNodeStores
        ? new NodeKeyValueStore({ logger, path: ':memory:' })
        : new KeyValueStore();

    const documentStore = new DocumentStore({ logger });
    documentStore.initialize({ engine });

    appContext.registerService('DocumentStore', documentStore);
    appContext.registerService('KeyValueStore', keyValueStore);

    adminPlugin.register(appContext);
    adminPlugin.initialize(appContext);

    const clock = {
        advance(seconds) {
            offsetMs += seconds * 1000;
        },
    };

    try {
        await fn(appContext.createRequestContext(env), clock, { appContext, env });
    } finally {
        d1.close();
        engine.close?.();
        keyValueStore.close?.();
    }
}

/**
 * Builds a context whose every collection fails on any use.
 * @returns {Object}
 */
export function createUntouchableContext() {
    return {
        getCollection(name) {
            throw new Error(`a collection was used: ${ name }`);
        },
    };
}

/**
 * Stands a failing method in for one of a collection's own.
 * @param {Object} context
 * @param {string} collectionName
 * @param {string} methodName
 * @returns {Error} The error the method rejects with
 */
export function breakCollection(context, collectionName, methodName) {
    const cause = new Error('the store is down');

    context.getCollection(collectionName)[methodName] = () => Promise.reject(cause);

    return cause;
}

/**
 * @param {Promise<*>} promise
 * @returns {Promise<Error|null>} What the promise rejected with, or null
 */
export async function catchRejection(promise) {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    return null;
}

/**
 * Moves a stored invite's dates back, so that it expired a second ago.
 * @param {Object} context
 * @param {string} inviteId
 * @returns {Promise<void>}
 */
export async function expireInvite(context, inviteId) {
    const invites = context.getCollection('AdminInvite');
    const record = await invites.get(context, inviteId);
    const expiredAt = Date.now() - 1000;

    record.set('inviteCreationDate', new Date(expiredAt - (72 * 60 * 60 * 1000)).toISOString());
    record.set('inviteExpirationDate', new Date(expiredAt).toISOString());

    await invites.update(context, record);
}
