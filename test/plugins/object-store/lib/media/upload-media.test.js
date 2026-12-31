import { createHash } from 'node:crypto';
import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import ObjectStore from '../../../../../plugins/object-store/adapters/cloudflare/lib/object-store.js';
import uploadMedia from '../../../../../plugins/object-store/lib/media/upload-media.js';
import Logger from '../../../../../kixx/logger/logger.js';
import { createFakeR2Bucket } from '../../../../fakes/r2-bucket.js';
import { AVIF, GIF_87A, JPEG, PNG, WEBP } from './image-fixtures.js';


const ALL_TYPES = [ 'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif' ];

// A context whose object store is over a fake R2 bucket. `binding` replaces
// some of the bucket's methods, and `calls` lists the methods called on it.
function makeSubject(options) {
    const { maxUploadBytes = 10000, allowedTypes = ALL_TYPES, binding } = options ?? {};
    const store = new ObjectStore({ logger: new Logger({ name: 'Test', level: 'NONE' }) });
    const bucket = createFakeR2Bucket();
    const methods = { ...bucket, ...binding?.(bucket) };
    const calls = [];

    const recorded = Object.fromEntries(Object.entries(methods).map(([ name, method ]) => {
        return [ name, (...args) => {
            calls.push(name);
            return method(...args);
        } ];
    }));

    return {
        bucket,
        calls,
        context: {
            config: {
                env: {
                    MEDIA: { maxUploadBytes, allowedTypes },
                    OBJECT_STORE: { buckets: { media: { bindingName: 'MEDIA' } } },
                },
            },
            env: { MEDIA: recorded },
            getService: () => store,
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


describe('uploadMedia()', ({ it }) => {
    it('stores each type under its hash and extension, with its content type (DATA-3)', async () => {
        const { context, bucket } = makeSubject();

        for (const [ bytes, extension, contentType ] of [
            [ JPEG, 'jpg', 'image/jpeg' ],
            [ PNG, 'png', 'image/png' ],
            [ WEBP, 'webp', 'image/webp' ],
            [ GIF_87A, 'gif', 'image/gif' ],
            [ AVIF, 'avif', 'image/avif' ],
        ]) {
            const sha256 = createHash('sha256').update(bytes).digest('hex');
            const key = `${ sha256 }.${ extension }`;

            assertEqual(
                JSON.stringify({ path: `/media/${ key }`, key, sha256, contentType, size: bytes.byteLength, created: true }),
                JSON.stringify(await uploadMedia(context, bytes)),
            );

            const object = await bucket.get(key);

            assertEqual(contentType, object.httpMetadata.contentType);
            assertEqual(sha256, createHash('sha256').update(new Uint8Array(await new Response(object.body).arrayBuffer())).digest('hex'));
        }
    });

    it('returns the same path for the same bytes, and writes nothing again (DATA-3, SEC-5)', async () => {
        const { context, calls } = makeSubject();

        const first = await uploadMedia(context, PNG);
        const second = await uploadMedia(context, PNG.slice().buffer);

        assertEqual(first.path, second.path);
        assertEqual(false, second.created);
        assertEqual('head,put,head', calls.join(','));
    });

    it('takes a file of exactly the limit, and refuses one byte more with 413 (SEC-4)', async () => {
        const atLimit = makeSubject({ maxUploadBytes: PNG.byteLength });
        assertEqual(true, (await uploadMedia(atLimit.context, PNG)).created);

        const overLimit = makeSubject({ maxUploadBytes: PNG.byteLength - 1 });
        const error = await catchAsyncError(() => uploadMedia(overLimit.context, PNG));

        assertEqual('PayloadTooLargeError', error?.name);
        assertEqual(413, error.httpStatusCode);
        assertEqual('MediaTooLarge', error.code);
        assertMatches(`${ PNG.byteLength - 1 } bytes`, error.message);
        assertEqual(0, overLimit.calls.length, 'nothing is stored');
    });

    it('refuses a type it can\'t recognize, or that is switched off, with 415 (SEC-4, A8)', async () => {
        for (const [ bytes, allowedTypes ] of [
            [ new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), ALL_TYPES ],
            [ new Uint8Array(), ALL_TYPES ],
            [ GIF_87A, [ 'image/png' ] ],
        ]) {
            const { context, calls } = makeSubject({ allowedTypes });
            const error = await catchAsyncError(() => uploadMedia(context, bytes));

            assertEqual('UnsupportedMediaTypeError', error?.name);
            assertEqual(415, error.httpStatusCode);
            assertEqual('MediaTypeNotAllowed', error.code);
            assertMatches(allowedTypes.join(', '), error.message);
            assertEqual(0, calls.length, 'nothing is stored');
        }
    });

    it('succeeds when its write fails but another upload stored the same bytes', async () => {
        const { context } = makeSubject({
            binding: (bucket) => ({
                async put(...args) {
                    await bucket.put(...args);
                    throw new Error('put: Rate limit exceeded. (10058)');
                },
            }),
        });

        assertEqual(false, (await uploadMedia(context, PNG)).created);
    });

    it('fails with the write\'s error when the object is not there after it', async () => {
        const cause = new Error('We encountered an internal error. (10001)');
        const { context } = makeSubject({ binding: () => ({ put: () => Promise.reject(cause) }) });

        const error = await catchAsyncError(() => uploadMedia(context, PNG));

        assertEqual('OperationalError', error?.name);
        assertEqual(cause, error.cause);
    });

    it('refuses anything but bytes', async () => {
        const { context } = makeSubject();

        for (const value of [ 'text', null, new Blob([ PNG ]) ]) {
            assertEqual('AssertionError', (await catchAsyncError(() => uploadMedia(context, value)))?.name);
        }
    });
});
