import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import DocStoreDatabase from '../../../../../../plugins/doc-store/adapters/cloudflare/lib/doc-store-database.js';
import { createFakeD1Database } from '../../../../../fakes/d1-database.js';
import docStoreDatabaseConformance from '../../../lib/database/doc-store-database-conformance.js';


function makeContext(binding, bindingName = 'DOCUMENT_STORE') {
    return {
        env: { [bindingName]: binding },
        config: { env: { DOCUMENT_STORE: { bindingName } } },
    };
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('doc-store Cloudflare DocStoreDatabase', ({ describe, it }) => {

    describe('D1 fake', ({ describe }) => {
        docStoreDatabaseConformance(describe, () => {
            const d1 = createFakeD1Database();

            return {
                database: new DocStoreDatabase(),
                context: makeContext(d1),
                close() {
                    d1.close();
                },
            };
        });
    });

    it('returns the configured D1 binding itself', () => {
        const d1 = createFakeD1Database();

        try {
            const database = new DocStoreDatabase();
            assertEqual(d1, database.getDatabase(makeContext(d1, 'MY_DB')));
        } finally {
            d1.close();
        }
    });

    it('throws when the binding name is not configured', () => {
        const error = catchError(() => new DocStoreDatabase().getDatabase({ env: {}, config: { env: {} } }));
        assertEqual('AssertionError', error?.name);
        assertMatches('DOCUMENT_STORE.bindingName', error.message);
    });

    it('throws when the binding is not bound', () => {
        const context = { env: {}, config: { env: { DOCUMENT_STORE: { bindingName: 'DOCUMENT_STORE' } } } };
        const error = catchError(() => new DocStoreDatabase().getDatabase(context));
        assertEqual('AssertionError', error?.name);
        assertMatches('is not bound', error.message);
    });
});
