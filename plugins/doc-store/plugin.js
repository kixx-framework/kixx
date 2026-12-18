import DocumentStore from './lib/document-store/document-store.js';
import MigrationCollection from './lib/migrations/migration-collection.js';
import MigrationRegistry from './lib/migrations/migration-registry.js';


/**
 * Registers the DocumentStore facade, and the Migration ledger collection
 * with the migrations the app and plugins declare. Opens nothing: the engine
 * connects on the store's first operation, and no migration runs until an
 * operator runs it.
 * @param {import('../../kixx/context/application-context.js').default} context
 */
export function register(context) {
    const documentStore = new DocumentStore({ logger: context.logger });

    context.registerService('DocumentStore', documentStore);

    context.registerCollection('Migration', new MigrationCollection({
        db: documentStore,
        registry: new MigrationRegistry(context.migrations),
    }));
}

/**
 * Connects the facade to the engine the platform adapter registered. Plugins
 * and the app declare secondary indexes with `defineIndexes()` from their own
 * hooks; they reach the engine on the first operation.
 * @param {import('../../kixx/context/application-context.js').default} context
 */
export function initialize(context) {
    const engine = context.getService('DocumentStoreEngine');
    context.getService('DocumentStore').initialize({ engine });
}
