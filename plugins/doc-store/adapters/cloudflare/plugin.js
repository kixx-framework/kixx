import DocumentStoreEngine from './lib/document-store-engine.js';
import DocStoreDatabase from './lib/doc-store-database.js';


export function register(context) {
    const { logger } = context;
    context.registerService('DocumentStoreEngine', new DocumentStoreEngine({ logger }));
    context.registerService('DocStoreDatabase', new DocStoreDatabase());
}
