/**
 * Media: an image uploaded with the deploy key, and served at a path made
 * from its bytes (DATA-3, SEC-4, SEC-5).
 *
 * Media is never deleted or changed, so a run leaves the images in the
 * target's media bucket, and the next run finds them there. That is why a
 * first upload may be a 201 or a 200. Upload nothing here but the fixtures.
 */
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { MEDIA_IMAGES, REFUSED_FILES, getMediaPath, isSameBytes } from '../test-helpers/media-fixtures.js';
import { describeOnTarget, fetchWithDeployKey, getBaseUrl } from '../test-helpers/target.js';


const API = '/admin-api/v1/media';
const CACHE_CONTROL = 'public, max-age=31536000, immutable';

// The default limit, which the test app keeps.
const MAX_UPLOAD_BYTES = 10485760;


describe('media', ({ it }) => {
    for (const image of MEDIA_IMAGES) {
        it(`stores ${ image.name } once and serves it (DATA-3, SEC-5)`, async () => {
            const pathname = await getMediaPath(image);

            const first = await upload(image.bytes);

            assert([ 200, 201 ].includes(first.status), `the first upload answered ${ first.status }`);
            assertEqual(pathname, first.body.data?.attributes?.path);
            assertEqual(image.contentType, first.body.data.attributes.contentType);
            assertEqual(image.bytes.byteLength, first.body.data.attributes.size);

            const second = await upload(image.bytes);

            assertEqual(200, second.status, 'the second upload');
            assertEqual(pathname, second.body.data?.attributes?.path);

            const served = await get(pathname);

            assertEqual(200, served.status);
            assertMediaHeaders(served, image, pathname);
            assert(isSameBytes(image.bytes, new Uint8Array(await served.arrayBuffer())), 'other bytes were served');

            const head = await get(pathname, { method: 'HEAD' });

            assertEqual(200, head.status);
            assertMediaHeaders(head, image, pathname);
            assertEqual(0, (await head.arrayBuffer()).byteLength);

            const notModified = await get(pathname, { headers: { 'if-none-match': served.headers.get('etag') } });

            assertEqual(304, notModified.status);
            assertEqual(0, (await notModified.arrayBuffer()).byteLength);
        });
    }

    for (const { name, bytes } of REFUSED_FILES) {
        it(`refuses ${ name } with a 415 (SEC-4)`, async () => {
            const { status, body } = await upload(bytes, { 'content-type': 'image/png' });

            assertEqual(415, status);
            assertEqual('MediaTypeNotAllowed', body.errors?.[0]?.code);
        });
    }

    it('refuses an upload with no deploy key', async () => {
        // A made-up client address, so the failure is counted against no
        // one else where the target trusts X-Forwarded-For.
        const [ a, b, c ] = crypto.getRandomValues(new Uint8Array(3));
        const response = await fetch(`${ getBaseUrl() }${ API }`, {
            method: 'POST',
            headers: { 'x-forwarded-for': `10.${ a }.${ b }.${ c }` },
            body: MEDIA_IMAGES[0].bytes,
            redirect: 'manual',
        });
        const body = await response.json();

        assertEqual(401, response.status);
        assertEqual('DeployKeyRequired', body.errors?.[0]?.code);
    });
});

// 10 MB over the network could outlast a test's 10 seconds.
describeOnTarget([ 'local' ], 'media: the size limit', ({ it }) => {
    it('refuses a file one byte over the limit with a 413 (SEC-4)', async () => {
        const bytes = new Uint8Array(MAX_UPLOAD_BYTES + 1);

        // A PNG by its first bytes, so only its size is wrong.
        bytes.set(MEDIA_IMAGES.find(({ name }) => name === 'pixel.png').bytes);

        const { status, body } = await upload(bytes);

        assertEqual(413, status);
        assertEqual('MediaTooLarge', body.errors?.[0]?.code);
    });
});


async function upload(bytes, headers = {}) {
    const response = await fetchWithDeployKey(API, { method: 'POST', headers, body: bytes });
    const text = await response.text();

    try {
        return { status: response.status, body: JSON.parse(text) };
    } catch {
        throw new Error(`POST ${ API } answered ${ response.status } with no JSON: ${ text.slice(0, 500) }`);
    }
}

function get(pathname, init) {
    return fetch(`${ getBaseUrl() }${ pathname }`, { ...init, redirect: 'manual' });
}

function assertMediaHeaders(response, { contentType }, pathname) {
    const sha256 = pathname.slice('/media/'.length).split('.')[0];

    assertEqual(contentType, response.headers.get('content-type'));
    assertEqual(`"${ sha256 }"`, response.headers.get('etag'));
    assertEqual(CACHE_CONTROL, response.headers.get('cache-control'));
    assertEqual('nosniff', response.headers.get('x-content-type-options'));
}
