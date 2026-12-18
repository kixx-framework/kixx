import DocumentStoreEngine from './lib/document-store-engine.js';
import DocStoreDatabase from './lib/doc-store-database.js';
import {
    assertFunction,
    assertNonEmptyString,
} from '../../../../kixx/assertions/mod.js';


export function register(context) {
    const { config, logger } = context;
    const storeConfig = config?.env?.DOCUMENT_STORE;
    assertNonEmptyString(
        storeConfig?.path,
        'doc-store node adapter requires context.config.env.DOCUMENT_STORE.path',
    );
    assertFunction(
        config?.resolveFilepath,
        'doc-store node adapter requires context.config.resolveFilepath',
    );

    const storePath = config.resolveFilepath(storeConfig.path);
    assertNonEmptyString(
        storePath,
        'doc-store node adapter context.config.resolveFilepath() must return a non-empty string',
    );

    const engine = new DocumentStoreEngine({
        logger,
        path: storePath,
        sqliteOptions: storeConfig.sqliteOptions ?? {},
    });

    // Both services share the engine's connection, opened on first use.
    context.registerService('DocumentStoreEngine', engine);
    context.registerService('DocStoreDatabase', new DocStoreDatabase({ engine }));
}
