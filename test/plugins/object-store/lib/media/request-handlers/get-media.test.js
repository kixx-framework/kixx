import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import getMedia from '../../../../../../plugins/object-store/lib/media/request-handlers/get-media.js';
import ServerResponse from '../../../../../../kixx/http-router/server-response.js';
import { IMMUTABLE_CACHE_CONTROL } from '../../../../../../kixx/static-assets/static-asset-request-handler.js';


const SHA256 = 'ab'.repeat(32);
const KEY = `${ SHA256 }.png`;

// Asks for a name from a store that holds one object, KEY. `calls` lists the
// store's methods the handler called.
async function getFile(filename, options) {
    const { method = 'GET', ifNoneMatch } = options ?? {};
    const calls = [];

    const read = (name, extra) => async (_context, bucket, key) => {
        assertEqual('media', bucket);
        calls.push(name);
        return key === KEY ? { key, contentLength: 5, ...extra } : null;
    };
    const store = { head: read('head'), get: read('get', { body: new Blob([ 'image' ]).stream() }) };

    const request = {
        pathnameParams: { filename },
        url: new URL(`https://example.com/media/${ encodeURIComponent(filename) }`),
        headers: new Headers(ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {}),
        isHeadRequest: () => method === 'HEAD',
    };

    try {
        const response = await getMedia({ getService: () => store }, request, new ServerResponse('id'));
        return { response, calls };
    } catch (error) {
        return { error, calls };
    }
}


describe('getMedia()', ({ it }) => {
    it('serves media with an immutable cache header, its type, and nosniff (DATA-3)', async () => {
        const { response, calls } = await getFile(KEY);

        assertEqual(200, response.status);
        assertEqual('image/png', response.headers.get('content-type'));
        assertEqual('5', response.headers.get('content-length'));
        assertEqual(`"${ SHA256 }"`, response.headers.get('etag'));
        assertEqual('public, max-age=31536000, immutable', response.headers.get('cache-control'));
        assertEqual(IMMUTABLE_CACHE_CONTROL, response.headers.get('cache-control'));
        assertEqual('nosniff', response.headers.get('x-content-type-options'));
        assertEqual('image', await new Response(response.body).text());
        assertEqual('get', calls.join(','));
    });

    it('answers HEAD with the same headers and no body, and reads none', async () => {
        const { response: get } = await getFile(KEY);
        const { response: head, calls } = await getFile(KEY, { method: 'HEAD' });

        assertEqual(200, head.status);
        assertEqual(null, head.body);
        assertEqual(JSON.stringify([ ...get.headers ]), JSON.stringify([ ...head.headers ]));
        assertEqual('head', calls.join(','));
    });

    it('answers 304 when If-None-Match has the hash, and reads no body', async () => {
        for (const ifNoneMatch of [ `"${ SHA256 }"`, `W/"${ SHA256 }"`, `"other", "${ SHA256 }"` ]) {
            const { response, calls } = await getFile(KEY, { ifNoneMatch });

            assertEqual(304, response.status);
            assertEqual(null, response.body);
            assertEqual(IMMUTABLE_CACHE_CONTROL, response.headers.get('cache-control'));
            assertEqual('head', calls.join(','));
        }

        assertEqual(200, (await getFile(KEY, { ifNoneMatch: '"other"' })).response.status);
    });

    it('is not found when nothing is stored, or the hash has another extension', async () => {
        for (const filename of [ `${ 'cd'.repeat(32) }.png`, `${ SHA256 }.jpg` ]) {
            assertEqual('NotFoundError', (await getFile(filename)).error?.name);
            assertEqual('NotFoundError', (await getFile(filename, { ifNoneMatch: '*' })).error?.name);
        }
    });

    it('is not found for a name that can\'t be media, without asking the store', async () => {
        for (const filename of [
            SHA256,
            `${ SHA256 }.svg`,
            `${ SHA256 }.jpeg`,
            `${ SHA256 }.PNG`,
            `${ SHA256.toUpperCase() }.png`,
            `${ SHA256.slice(1) }.png`,
            `${ KEY }.png`,
            `${ KEY }\n`,
            `../${ KEY }`,
        ]) {
            const { error, calls } = await getFile(filename);

            assertEqual('NotFoundError', error?.name, filename);
            assertEqual(0, calls.length);
        }
    });
});
