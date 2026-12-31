import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';
import ObjectStore from '../../../../../../plugins/object-store/adapters/cloudflare/lib/object-store.js';
import Logger from '../../../../../../kixx/logger/logger.js';
import objectStoreConformance from '../../../lib/object-store/object-store-conformance.js';
import { FakeFixedLengthStream, createFakeR2Bucket } from '../../../../../fakes/r2-bucket.js';


// A store over a fake R2 bucket. `binding` replaces some of the bucket's
// methods, and `calls` lists the methods the adapter called on it.
function makeSubject(options) {
    const { binding, buckets = { files: { bindingName: 'FILES' } }, FixedLengthStream = FakeFixedLengthStream } = options ?? {};
    let now = Date.now();
    const bucket = { ...createFakeR2Bucket({ now: () => now }), ...binding };
    const calls = [];

    const recorded = Object.fromEntries(Object.entries(bucket).map(([ name, method ]) => {
        return [ name, (...args) => {
            calls.push(name);
            return method(...args);
        } ];
    }));

    return {
        store: new ObjectStore({ logger: new Logger({ name: 'Test', level: 'NONE' }), FixedLengthStream }),
        context: {
            config: { env: { OBJECT_STORE: { buckets } } },
            env: { FILES: recorded },
        },
        bucket: 'files',
        calls,

        // R2 takes one write per second to a key.
        async afterWrite() {
            now += 1000;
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

function makeStream(text) {
    return new Blob([ text ]).stream();
}


describe('Cloudflare ObjectStore', ({ describe }) => {

    objectStoreConformance(describe, makeSubject);

    describe('bucket config', ({ it }) => {
        it('refuses a bucket block with no bindingName, naming its config path (DATA-2)', async () => {
            for (const block of [ {}, 'FILES', null, { bindingName: '' } ]) {
                const { store, context } = makeSubject({ buckets: { files: block } });
                const error = await catchAsyncError(() => store.head(context, 'files', 'a'));

                assertEqual('AssertionError', error?.name);
                assertMatches('OBJECT_STORE.buckets.files must be an object with a "bindingName"', error.message);
            }
        });

        it('refuses the name of an inherited property', async () => {
            const { store, context } = makeSubject();
            const error = await catchAsyncError(() => store.head(context, 'constructor', 'a'));

            assertEqual('AssertionError', error?.name);
            assertMatches('bucket "constructor" is not configured', error.message);
        });

        it('refuses a binding the Worker does not have', async () => {
            const { store, context } = makeSubject({ buckets: { files: { bindingName: 'OTHER' } } });
            const error = await catchAsyncError(() => store.head(context, 'files', 'a'));

            assertEqual('AssertionError', error?.name);
            assertMatches('"OTHER" is not bound', error.message);
        });
    });

    describe('binding calls', ({ it }) => {
        it('makes one call for a put, and none to look for a conflicting key (DATA-2)', async () => {
            const { store, context, calls } = makeSubject();

            await store.put(context, 'files', 'a', 'x');
            await store.put(context, 'files', 'a/b', 'x');
            await store.put(context, 'files', 'A', makeStream('x'), { contentLength: 1 });

            assertEqual('put,put,put', calls.join(','));
        });

        it('makes no call for a refused key or a stream without its length', async () => {
            const { store, context, calls } = makeSubject();

            await catchAsyncError(() => store.put(context, 'files', 'a//b', 'x'));
            await catchAsyncError(() => store.put(context, 'files', 'a', makeStream('x')));

            assertEqual(0, calls.length);
        });
    });

    describe('failures', ({ it }) => {
        it('wraps an R2 failure in an OperationalError, on every operation', async () => {
            const cause = new Error('We encountered an internal error. Please try again. (10001)');
            const fail = () => Promise.reject(cause);
            const { store, context } = makeSubject({ binding: { put: fail, get: fail, head: fail, delete: fail, list: fail } });

            for (const operation of [ 'put', 'get', 'head', 'delete', 'list' ]) {
                const args = operation === 'list' ? [] : [ 'key', 'body' ];
                const error = await catchAsyncError(() => store[operation](context, 'files', ...args));

                assertEqual('OperationalError', error?.name, operation);
                assertEqual(cause, error.cause, operation);
            }
        });

        it('fails, and does not wait, when R2 refuses a stream before it reads it', async () => {
            const { store, context } = makeSubject();

            // More than one chunk, so the pipe waits for a reader.
            const body = new ReadableStream({
                start(controller) {
                    for (let i = 0; i < 10; i += 1) {
                        controller.enqueue(new Uint8Array(10));
                    }
                    controller.close();
                },
            });

            const error = await catchAsyncError(() => store.put(context, 'files', 'a', body, {
                contentLength: 100,
                customMetadata: { note: 'x'.repeat(8192) },
            }));

            assertEqual('OperationalError', error?.name);
            assertMatches('(10012)', error.cause.message);
        });

        it('gives the source\'s own error as the cause when a stream fails', async () => {
            const { store, context } = makeSubject();
            const cause = new TypeError('Request body failed');
            const body = new ReadableStream({
                pull(controller) {
                    controller.error(cause);
                },
            });

            const error = await catchAsyncError(() => store.put(context, 'files', 'a', body, { contentLength: 3 }));

            assertEqual('OPERATIONAL_ERROR', error?.code);
            assertEqual(cause, error.cause);
        });

        // The runtime's own error for a wrong length has no code, and its
        // words may change.
        it('reports a length mismatch whatever error R2 gives', async () => {
            for (const text of [ 'ab', 'abcd' ]) {
                const { store, context } = makeSubject({
                    binding: {
                        async put(_key, value) {
                            await new Response(value).arrayBuffer().catch(() => {});
                            throw new Error('Some other words');
                        },
                    },
                });

                const error = await catchAsyncError(() => store.put(context, 'files', 'a', makeStream(text), { contentLength: 3 }));

                assertEqual('ObjectContentLengthMismatch', error?.code);
            }
        });

        it('keeps the cause when R2 fails after it read the whole stream', async () => {
            const { store, context } = makeSubject();

            await store.put(context, 'files', 'a', 'x');

            const error = await catchAsyncError(() => store.put(context, 'files', 'a', makeStream('abc'), { contentLength: 3 }));

            assertEqual('OPERATIONAL_ERROR', error?.code);
            assertMatches('(10058)', error.cause.message);
        });

        it('refuses a stream when the runtime has no FixedLengthStream', async () => {
            const { store, context } = makeSubject({ FixedLengthStream: null });
            const error = await catchAsyncError(() => store.put(context, 'files', 'a', makeStream('abc'), { contentLength: 3 }));

            assertEqual('AssertionError', error?.name);
            assertMatches('FixedLengthStream', error.message);
        });
    });
});
