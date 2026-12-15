import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { createMemoryObjectStore, createMemoryRefStore } from '../../../../../../plugins/studio/lib/git/stores/memory-stores.js';
import { encodeUtf8 } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';
import { objectStoreConformance } from './object-store-conformance.js';
import { refStoreConformance } from './ref-store-conformance.js';


async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('git/stores/memory-stores', ({ describe }) => {
    describe('createMemoryObjectStore', ({ it, describe }) => {
        objectStoreConformance(describe, createMemoryObjectStore);

        it('returns the written bytes without copying', async () => {
            const store = createMemoryObjectStore();
            const data = encodeUtf8('shared\n');

            const oid = await store.write('blob', data);

            assert((await store.read(oid)).data === data, 'expected the same array');
        });

        it('throws TypeError for non-byte data', async () => {
            const store = createMemoryObjectStore();
            const caught = await catchAsyncError(() => store.write('blob', 'text'));

            assertEqual('TypeError', caught.name);
        });
    });

    describe('createMemoryRefStore', ({ it, describe }) => {
        refStoreConformance(describe, createMemoryRefStore);

        it('throws TypeError when update omits expected', async () => {
            const store = createMemoryRefStore();
            const caught = await catchAsyncError(() => store.update('refs/heads/main', 'x'));

            assertEqual('TypeError', caught.name);
        });
    });
});
