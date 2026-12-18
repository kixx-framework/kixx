import { assert, assertNonEmptyString } from '../../../../../kixx/assertions/mod.js';


/**
 * The `DocStoreDatabase` service on Cloudflare: the doc-store's D1 binding,
 * handed over as it is.
 *
 * The binding is read from the request's environment on every call, under the
 * name in `DOCUMENT_STORE.bindingName`, the same database the document store
 * engine uses.
 *
 * @implements {import('../../../lib/database/doc-store-database-interface.js').DocStoreDatabaseInterface}
 */
export default class DocStoreDatabase {

    /**
     * Returns the D1 binding for this context.
     * @param {Object} context - Request or execution context holding `config` and `env`
     * @returns {import('../../../lib/database/doc-store-database-interface.js').DocStoreDatabaseHandle}
     * @throws {AssertionError} When the binding name isn't configured or the binding isn't bound
     */
    getDatabase(context) {
        const bindingName = context?.config?.env?.DOCUMENT_STORE?.bindingName;
        assertNonEmptyString(bindingName, 'DocStoreDatabase requires context.config.env.DOCUMENT_STORE.bindingName');

        const database = context.env?.[bindingName];
        assert(database, `DocStoreDatabase D1 binding "${ bindingName }" is not bound on context.env`);

        return database;
    }
}
