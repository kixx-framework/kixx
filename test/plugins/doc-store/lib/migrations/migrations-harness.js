// Shared setup for the migration tests. Not a test file.
//
// Builds a request context with the real DocumentStore over a real engine,
// the real Migration ledger collection, and the DocStoreDatabase service:
// on Node.js over in-memory node:sqlite, on Cloudflare over the D1 fake.

import DocumentStore from '../../../../../plugins/doc-store/lib/document-store/document-store.js';
import MigrationCollection from '../../../../../plugins/doc-store/lib/migrations/migration-collection.js';
import MigrationRegistry from '../../../../../plugins/doc-store/lib/migrations/migration-registry.js';
import NodeDocumentStoreEngine from '../../../../../plugins/doc-store/adapters/node/lib/document-store-engine.js';
import NodeDocStoreDatabase from '../../../../../plugins/doc-store/adapters/node/lib/doc-store-database.js';
import CloudflareDocumentStoreEngine from '../../../../../plugins/doc-store/adapters/cloudflare/lib/document-store-engine.js';
import CloudflareDocStoreDatabase from '../../../../../plugins/doc-store/adapters/cloudflare/lib/doc-store-database.js';
import Logger from '../../../../../kixx/logger/logger.js';
import { createFakeD1Database } from '../../../../fakes/d1-database.js';


// A made-up DEPLOY_KEY_HASH. The handlers never check a key; the middleware
// on the mount does. They only derive the actor from the hash.
export const TEST_HASH = '3f9a1c7e5b2d8f4a6c0e9b1d7f3a5c8e2b6d0f4a9c1e7b3d5f8a2c6e0b4d9f1a';

export const TARGETS = [ 'node', 'cloudflare' ];


/**
 * Builds a migration module namespace stand-in.
 * @param {Function} migrate - The module's migrate()
 * @param {string} [description]
 * @returns {{description: string, migrate: Function}}
 */
export function makeModule(migrate, description = 'A test migration.') {
    return { description, migrate };
}

/**
 * @param {Object} [options]
 * @param {Array<{owner: string, id: string, module: Object}>} [options.migrations] - Declared migrations
 * @param {('node'|'cloudflare')} [options.target]
 * @param {(string|null)} [options.hash] - DEPLOY_KEY_HASH; null leaves it unset
 * @param {string} [options.environment]
 * @returns {{context: Object, ledger: MigrationCollection, close: function(): void}}
 */
export function makeMigrationsContext(options = {}) {
    const {
        migrations = [],
        target = 'node',
        hash = TEST_HASH,
        environment = 'production',
    } = options;

    const logger = new Logger({ name: 'Test', level: 'NONE' });
    const env = hash === null ? {} : { DEPLOY_KEY_HASH: hash };
    const config = { environment, env: {} };

    let engine;
    let database;
    let closeBackend;

    if (target === 'cloudflare') {
        const d1 = createFakeD1Database();
        env.DOCUMENT_STORE = d1;
        config.env.DOCUMENT_STORE = { bindingName: 'DOCUMENT_STORE' };
        engine = new CloudflareDocumentStoreEngine({ logger });
        database = new CloudflareDocStoreDatabase();
        closeBackend = () => d1.close();
    } else {
        engine = new NodeDocumentStoreEngine({ logger, path: ':memory:' });
        database = new NodeDocStoreDatabase({ engine });
        closeBackend = () => engine.close();
    }

    const store = new DocumentStore({ logger });
    store.initialize({ engine });

    const ledger = new MigrationCollection({ db: store, registry: new MigrationRegistry(migrations) });
    const services = new Map([ [ 'DocumentStore', store ], [ 'DocStoreDatabase', database ] ]);

    const context = {
        logger,
        env,
        config,
        getService(name) {
            if (!services.has(name)) {
                throw new Error(`service ${ name } is not registered`);
            }
            return services.get(name);
        },
        getCollection(name) {
            if (name !== 'Migration') {
                throw new Error(`collection ${ name } is not registered`);
            }
            return ledger;
        },
    };

    return { context, ledger, close: closeBackend };
}

export async function catchError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
