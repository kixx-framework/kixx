import { createHash } from 'node:crypto';
import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import ObjectStore from '../../../../../../plugins/object-store/adapters/cloudflare/lib/object-store.js';
import postMedia from '../../../../../../plugins/object-store/lib/media/request-handlers/post-media.js';
import ServerResponse from '../../../../../../kixx/http-router/server-response.js';
import Logger from '../../../../../../kixx/logger/logger.js';
import { createFakeR2Bucket } from '../../../../../fakes/r2-bucket.js';
import { JPEG, PNG } from '../image-fixtures.js';


const DEPLOY_KEY_HASH = 'cd'.repeat(32);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

function makeSubject(media) {
    const store = new ObjectStore({ logger: new Logger({ name: 'Test', level: 'NONE' }) });
    const bucket = createFakeR2Bucket();
    const logged = [];

    const context = {
        requestId: 'request-1',
        logger: { info: (...args) => logged.push(JSON.stringify(args)) },
        config: {
            env: {
                MEDIA: { maxUploadBytes: 2000, allowedTypes: [ 'image/png', 'image/jpeg' ], ...media },
                OBJECT_STORE: { buckets: { media: { bindingName: 'MEDIA' } } },
            },
        },
        env: { MEDIA: bucket, DEPLOY_KEY_HASH },
        getService: () => store,
    };

    return { bucket, context, logged };
}

async function post(context, bytes, headers) {
    const request = {
        headers: new Headers(headers ?? { 'content-length': String(bytes.byteLength) }),
        readCount: 0,
        async arrayBuffer() {
            request.readCount += 1;
            return bytes.slice().buffer;
        },
    };

    try {
        const response = await postMedia(context, request, new ServerResponse('id'));
        return { response, document: JSON.parse(await new Response(response.body).text()) };
    } catch (error) {
        return { error, readCount: request.readCount };
    }
}

async function countObjects(bucket) {
    return (await bucket.list()).objects.length;
}


describe('postMedia()', ({ it }) => {
    it('answers 201 with the new media, and 200 for the same bytes again (DATA-3)', async () => {
        const { bucket, context, logged } = makeSubject();
        const id = `${ createHash('sha256').update(PNG).digest('hex') }.png`;
        const data = { type: 'Media', attributes: { path: `/media/${ id }`, contentType: 'image/png', size: PNG.byteLength }, id };

        const first = await post(context, PNG);
        assertEqual(201, first.response.status);
        assertEqual('application/vnd.api+json; charset=utf-8', first.response.headers.get('content-type'));
        assertEqual(JSON.stringify({ data }), JSON.stringify(first.document));

        const second = await post(context, PNG);
        assertEqual(200, second.response.status);
        assertEqual(JSON.stringify({ data }), JSON.stringify(second.document));

        assertEqual(1, await countObjects(bucket));

        assertEqual(1, logged.length, 'one line, for the one that was stored');
        assertMatches(id, logged[0]);
        assertMatches(DEPLOY_KEY_HASH.slice(0, 12), logged[0]);
    });

    it('takes the type from the bytes, whatever Content-Type says (DATA-3)', async () => {
        for (const contentType of [ 'image/svg+xml', 'text/plain', 'application/octet-stream' ]) {
            const { context } = makeSubject();
            const { response, document } = await post(context, PNG, {
                'content-length': String(PNG.byteLength),
                'content-type': contentType,
            });

            assertEqual(201, response.status, contentType);
            assertEqual('image/png', document.data.attributes.contentType);
            assertMatches(/\.png$/, document.data.attributes.path);
        }
    });

    it('refuses a length it can\'t use before it reads the body', async () => {
        const { bucket, context } = makeSubject();

        for (const [ contentLength, status, code ] of [
            [ null, 411, 'LengthRequired' ],
            [ '', 400, 'BAD_REQUEST_ERROR' ],
            [ '-1', 400, 'BAD_REQUEST_ERROR' ],
            [ '5.0', 400, 'BAD_REQUEST_ERROR' ],
            [ '0x5', 400, 'BAD_REQUEST_ERROR' ],
            [ '2001', 413, 'MediaTooLarge' ],
        ]) {
            const { error, readCount } = await post(context, PNG, contentLength === null ? {} : { 'content-length': contentLength });

            assertEqual(status, error?.httpStatusCode, `Content-Length: ${ contentLength }`);
            assertEqual(code, error.code);
            assertEqual(0, readCount);
        }

        assertEqual(0, await countObjects(bucket));
    });

    it('refuses a body over the limit that declared less (SEC-4)', async () => {
        const { bucket, context } = makeSubject({ maxUploadBytes: PNG.byteLength - 1 });

        const { error } = await post(context, PNG, { 'content-length': '5' });

        assertEqual(413, error?.httpStatusCode);
        assertEqual('MediaTooLarge', error.code);
        assertEqual(0, await countObjects(bucket));
    });

    it('refuses an SVG, and a type the config leaves out (SEC-4)', async () => {
        const { bucket, context } = makeSubject({ allowedTypes: [ 'image/png' ] });

        for (const bytes of [ SVG, JPEG ]) {
            const { error } = await post(context, bytes);

            assertEqual(415, error?.httpStatusCode);
            assertEqual('MediaTypeNotAllowed', error.code);
        }

        assertEqual(0, await countObjects(bucket));
    });
});
