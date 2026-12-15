import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { readObjectOfType, readTree, readCommit } from '../../../../../../plugins/studio/lib/git/object/read.js';
import { EMPTY_TREE_OID } from '../../../../../../plugins/studio/lib/git/object/object.js';
import { serializeTree } from '../../../../../../plugins/studio/lib/git/object/tree.js';
import { serializeCommit } from '../../../../../../plugins/studio/lib/git/object/commit.js';
import { createMemoryObjectStore } from '../../../../../../plugins/studio/lib/git/stores/memory-stores.js';
import { encodeUtf8, toHex } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';


const MISSING_OID = '0123456789abcdef0123456789abcdef01234567';
const IDENTITY = { name: 'A', email: 'a@example.com', timestamp: 1700000000, timezone: '+0000' };

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function assertGitError(code, reason, caught) {
    assert(caught, `expected a ${ code } error`);
    assertEqual('GitError', caught.name);
    assertEqual(code, caught.code);
    if (reason) {
        assertEqual(reason, caught.data.reason);
    }
}

function makeCountingStore() {
    const store = createMemoryObjectStore();
    let readCount = 0;

    return {
        get readCount() {
            return readCount;
        },
        has: store.has,
        write: store.write,
        read(oid) {
            readCount += 1;
            return store.read(oid);
        },
    };
}


describe('git/object/read', ({ describe }) => {
    describe('readObjectOfType', ({ it }) => {
        it('returns the data of a matching object', async () => {
            const objects = createMemoryObjectStore();
            const oid = await objects.write('blob', encodeUtf8('hi'));

            assertEqual(toHex(encodeUtf8('hi')), toHex(await readObjectOfType(objects, oid, 'blob')));
        });

        it('throws NotFound for a missing object', async () => {
            const objects = createMemoryObjectStore();
            const caught = await catchAsyncError(() => readObjectOfType(objects, MISSING_OID, 'blob'));

            assertGitError('NotFound', null, caught);
            assertEqual(MISSING_OID, caught.data.oid);
        });

        it('throws ParseError type-mismatch for a wrong type', async () => {
            const objects = createMemoryObjectStore();
            const oid = await objects.write('blob', encodeUtf8('hi'));

            const caught = await catchAsyncError(() => readObjectOfType(objects, oid, 'tree'));

            assertGitError('ParseError', 'type-mismatch', caught);
            assertEqual('blob', caught.data.actual);
        });
    });

    describe('readTree', ({ it }) => {
        it('parses a stored tree', async () => {
            const objects = createMemoryObjectStore();
            const blobOid = await objects.write('blob', encodeUtf8('x'));
            const treeOid = await objects.write('tree', serializeTree([ { mode: '100644', name: 'a.txt', oid: blobOid } ]));

            const entries = await readTree(objects, treeOid);

            assertEqual(JSON.stringify([ { mode: '100644', name: 'a.txt', oid: blobOid } ]), JSON.stringify(entries));
        });

        it('returns [] for null and the empty tree without a store read', async () => {
            const objects = makeCountingStore();

            assertEqual(0, (await readTree(objects, null)).length);
            assertEqual(0, (await readTree(objects, EMPTY_TREE_OID)).length);
            assertEqual(0, objects.readCount);
        });

        it('throws NotFound and type-mismatch', async () => {
            const objects = createMemoryObjectStore();
            const blobOid = await objects.write('blob', encodeUtf8('x'));

            assertGitError('NotFound', null, await catchAsyncError(() => readTree(objects, MISSING_OID)));
            assertGitError('ParseError', 'type-mismatch', await catchAsyncError(() => readTree(objects, blobOid)));
        });
    });

    describe('readCommit', ({ it }) => {
        it('parses a stored commit', async () => {
            const objects = createMemoryObjectStore();
            const commitOid = await objects.write('commit', serializeCommit({
                tree: EMPTY_TREE_OID,
                parents: [ MISSING_OID ],
                author: IDENTITY,
                committer: IDENTITY,
                message: 'msg\n',
            }));

            const commit = await readCommit(objects, commitOid);

            assertEqual(EMPTY_TREE_OID, commit.tree);
            assertEqual(MISSING_OID, commit.parents[0]);
            assertEqual('msg\n', commit.message);
        });

        it('throws NotFound and type-mismatch', async () => {
            const objects = createMemoryObjectStore();
            const blobOid = await objects.write('blob', encodeUtf8('x'));

            assertGitError('NotFound', null, await catchAsyncError(() => readCommit(objects, MISSING_OID)));
            assertGitError('ParseError', 'type-mismatch', await catchAsyncError(() => readCommit(objects, blobOid)));
        });
    });
});
