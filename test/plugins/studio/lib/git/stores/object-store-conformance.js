/**
 * Shared ObjectStore contract tests. Every ObjectStore implementation runs
 * this suite from inside its own top-level `describe`.
 * @module test/plugins/studio/lib/git/stores/object-store-conformance
 */

import { assert, assertEqual } from 'kixx-assert';
import { encodeUtf8, toHex } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';


const EMPTY_BLOB_OID = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
const HELLO_BLOB_OID = 'ce013625030ba8dba906f756967f9e9ca394464a';
const MISSING_OID = '0123456789abcdef0123456789abcdef01234567';

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

/**
 * @param {Function} describe - The enclosing `describe` handle
 * @param {function(): Promise<ObjectStore>|ObjectStore} makeStore - Returns a
 *   new, empty store
 */
export function objectStoreConformance(describe, makeStore) {
    describe('ObjectStore conformance', ({ it }) => {
        it('returns git oids from write', async () => {
            const store = await makeStore();

            assertEqual(EMPTY_BLOB_OID, await store.write('blob', new Uint8Array(0)));
            assertEqual(HELLO_BLOB_OID, await store.write('blob', encodeUtf8('hello\n')));
        });

        it('round-trips type and bytes through read', async () => {
            const store = await makeStore();
            const data = new Uint8Array([ 0, 1, 2, 255, 10, 0 ]);

            const oid = await store.write('blob', data);
            const object = await store.read(oid);

            assertEqual('blob', object.type);
            assertEqual(toHex(data), toHex(object.data));
            assertEqual(true, await store.has(oid));
        });

        it('treats rewrites as idempotent', async () => {
            const store = await makeStore();

            const first = await store.write('blob', encodeUtf8('hello\n'));
            const second = await store.write('blob', encodeUtf8('hello\n'));
            const object = await store.read(second);

            assertEqual(first, second);
            assertEqual('hello\n', new TextDecoder().decode(object.data));
        });

        it('distinguishes types with the same bytes', async () => {
            const store = await makeStore();
            const data = encodeUtf8('x');

            const blobOid = await store.write('blob', data);
            const tagOid = await store.write('tag', data);

            assert(blobOid !== tagOid, 'expected different oids');
            assertEqual('tag', (await store.read(tagOid)).type);
        });

        it('reports a missing oid as null and false', async () => {
            const store = await makeStore();

            assertEqual(null, await store.read(MISSING_OID));
            assertEqual(false, await store.has(MISSING_OID));
        });

        it('rejects an invalid type', async () => {
            const store = await makeStore();

            const caught = await catchAsyncError(() => store.write('bogus', new Uint8Array(0)));

            assert(caught, 'expected an error');
            assertEqual('GitError', caught.name);
            assertEqual('InvalidArgument', caught.code);
        });
    });
}
