import { WritableStream } from 'node:stream/web';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';
import ObjectStore from '../../../../../../plugins/object-store/adapters/cloudflare/lib/object-store.js';
import Logger from '../../../../../../kixx/logger/logger.js';
import objectStoreConformance from '../../../lib/object-store/object-store-conformance.js';
import { FakeFixedLengthStream, createFakeR2Bucket } from '../../../../../fakes/r2-bucket.js';

const UNDERFLOW_MESSAGE = 'FixedLengthStream did not see all expected bytes before close().';
const OVERFLOW_MESSAGE = 'Attempt to write too many bytes through a FixedLengthStream.';

async function makeStore(options) {
    const { putError, buckets = { files: { bindingName: 'FILES' } } } = options ?? {};
    const bucket = createFakeR2Bucket();
    const r2 = putError ? { ...bucket, put: () => Promise.reject(putError) } : bucket;

    return {
        store: new ObjectStore({ logger: new Logger({ name: 'Test', level: 'NONE' }) }),
        context: {
            config: { env: { OBJECT_STORE: { buckets } } },
            env: { FILES: r2 },
        },
        async close() {},
    };
}

function installFixedLengthStream() {
    globalThis.FixedLengthStream = FakeFixedLengthStream;
}

function installSeparatedFixedLengthStream(producerError) {
    globalThis.FixedLengthStream = class FixedLengthStream {
        constructor() {
            this.readable = new ReadableStream({
                start(controller) {
                    controller.close();
                },
            });
            this.writable = new WritableStream({
                close() {
                    if (producerError) {
                        throw producerError;
                    }
                },
            });
        }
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

async function assertLengthMismatch(args) {
    const { producerError, storageError } = args;
    installSeparatedFixedLengthStream(producerError);

    const subject = await makeStore({ putError: storageError });
    const error = await catchAsyncError(() => {
        const body = new Blob([ 'abc' ]).stream();
        return subject.store.put(subject.context, 'files', 'mismatch', body, { contentLength: 2 });
    });
    const nativeError = producerError ?? storageError;

    assert(error);
    assertEqual('OperationalError', error.name);
    assertEqual('ObjectContentLengthMismatch', error.code);
    assertEqual(nativeError, error.cause);
    assertEqual(null, await subject.store.head(subject.context, 'files', 'mismatch'));
    await subject.close();
    installFixedLengthStream();
}

describe('Cloudflare ObjectStore', ({ describe, before, after, it }) => {
    before(installFixedLengthStream);
    after(() => {
        delete globalThis.FixedLengthStream;
    });

    objectStoreConformance(describe, makeStore);

    it('stores a stream of the declared length', async () => {
        const subject = await makeStore();
        const body = new Blob([ 'abc' ]).stream();

        await subject.store.put(subject.context, 'files', 'stream', body, { contentLength: 3 });

        const object = await subject.store.get(subject.context, 'files', 'stream');
        assertEqual('abc', await new Response(object.body).text());
    });

    it('refuses a bucket block with no bindingName, naming its config path (DATA-2)', async () => {
        for (const block of [ {}, 'FILES', null, { bindingName: '' } ]) {
            const subject = await makeStore({ buckets: { files: block } });
            const error = await catchAsyncError(() => subject.store.head(subject.context, 'files', 'a'));

            assertEqual('AssertionError', error?.name);
            assertMatches('OBJECT_STORE.buckets.files must be an object with a "bindingName"', error.message);
        }
    });

    it('refuses a bucket the config does not declare', async () => {
        for (const bucket of [ 'other', 'constructor' ]) {
            const subject = await makeStore();
            const error = await catchAsyncError(() => subject.store.head(subject.context, bucket, 'a'));

            assertEqual('AssertionError', error?.name);
            assertMatches(`bucket "${ bucket }" is not configured`, error.message);
        }
    });

    describe('FixedLengthStream failures', ({ it }) => {
        it('normalizes a producer-side underflow', async () => {
            await assertLengthMismatch({
                producerError: new TypeError(UNDERFLOW_MESSAGE),
                storageError: new Error('R2 stream aborted'),
            });
        });

        it('normalizes a producer-side overflow', async () => {
            await assertLengthMismatch({
                producerError: new TypeError(OVERFLOW_MESSAGE),
                storageError: new Error('R2 stream aborted'),
            });
        });

        it('normalizes a consumer-side underflow', async () => {
            await assertLengthMismatch({
                storageError: new TypeError(UNDERFLOW_MESSAGE),
            });
        });

        it('normalizes a consumer-side overflow', async () => {
            await assertLengthMismatch({
                storageError: new TypeError(OVERFLOW_MESSAGE),
            });
        });

        it('keeps an unrelated R2 TypeError generic', async () => {
            const nativeError = new TypeError('R2 unavailable');
            installSeparatedFixedLengthStream();

            const subject = await makeStore({ putError: nativeError });
            const error = await catchAsyncError(() => {
                const body = new Blob([ 'abc' ]).stream();
                return subject.store.put(subject.context, 'files', 'failed', body, { contentLength: 3 });
            });

            assert(error);
            assertEqual('OperationalError', error.name);
            assertEqual('OPERATIONAL_ERROR', error.code);
            assertEqual(nativeError, error.cause);
            assertEqual(null, await subject.store.head(subject.context, 'files', 'failed'));
            await subject.close();
            installFixedLengthStream();
        });
    });

    it('keeps an unrelated producer failure generic', async () => {
        const nativeError = new TypeError('Request body failed');
        installSeparatedFixedLengthStream(nativeError);

        const subject = await makeStore({ putError: new Error('R2 stream aborted') });
        const error = await catchAsyncError(() => {
            const body = new Blob([ 'abc' ]).stream();
            return subject.store.put(subject.context, 'files', 'failed', body, { contentLength: 3 });
        });

        assert(error);
        assertEqual('OperationalError', error.name);
        assertEqual('OPERATIONAL_ERROR', error.code);
        assertEqual(nativeError, error.cause);
        assertEqual(null, await subject.store.head(subject.context, 'files', 'failed'));
        await subject.close();
        installFixedLengthStream();
    });
});
