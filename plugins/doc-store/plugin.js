import DocumentStore from './lib/document-store/document-store.js';


/**
 * Registers the DocumentStore facade. Opens nothing: the engine connects on
 * the store's first operation.
 * @param {import('../../kixx/context/application-context.js').default} context
 */
export function register(context) {
    context.registerService('DocumentStore', new DocumentStore({ logger: context.logger }));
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
