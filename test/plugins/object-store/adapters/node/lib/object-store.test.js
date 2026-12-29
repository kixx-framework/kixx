import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import ObjectStore from '../../../../../../plugins/object-store/adapters/node/lib/object-store.js';
import Logger from '../../../../../../kixx/logger/logger.js';
import objectStoreConformance from '../../../lib/object-store/object-store-conformance.js';

async function makeStore() {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-object-'));
    const store = new ObjectStore({
        logger: new Logger({ name: 'Test', level: 'NONE' }),
        path: root,
        buckets: { files: {} },
    });
    return {
        store,
        context: {},
        async close() {
            store.close();
            await fsp.rm(root, { recursive: true, force: true });
        },
    };
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

describe('Node ObjectStore', ({ describe, it }) => {
    objectStoreConformance(describe, makeStore);

    it('rejects short and excessive streams before publication', async () => {
        const subject = await makeStore();
        const short = await catchAsyncError(() => subject.store.put(
            subject.context,
            'files',
            'short',
            new Blob([ 'ab' ]).stream(),
            { contentLength: 3 },
        ));
        const excess = await catchAsyncError(() => subject.store.put(
            subject.context,
            'files',
            'excess',
            new Blob([ 'abcd' ]).stream(),
            { contentLength: 3 },
        ));

        assert(short);
        assert(excess);
        assertEqual(null, await subject.store.head(subject.context, 'files', 'short'));
        assertEqual(null, await subject.store.head(subject.context, 'files', 'excess'));
        await subject.close();
    });

    it('shares one root with another store, as two environments on one host do (DATA-3)', async () => {
        const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-object-'));
        const stores = [ 'first', 'second' ].map(() => new ObjectStore({
            logger: new Logger({ name: 'Test', level: 'NONE' }),
            path: root,
            buckets: { media: {} },
        }));

        try {
            const [ first, second ] = stores;

            await Promise.all([
                first.put({}, 'media', 'from-first', 'one'),
                second.put({}, 'media', 'from-second', 'two'),
            ]);

            const seenBySecond = await second.get({}, 'media', 'from-first');
            const seenByFirst = await first.get({}, 'media', 'from-second');

            assertEqual('one', await new Response(seenBySecond.body).text());
            assertEqual('two', await new Response(seenByFirst.body).text());

            await second.delete({}, 'media', 'from-first');
            assertEqual(null, await first.head({}, 'media', 'from-first'));
        } finally {
            stores.forEach((store) => store.close());
            await fsp.rm(root, { recursive: true, force: true });
        }
    });
});
