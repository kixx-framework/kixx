/**
 * The life of one File, read at its public path after each step (DATA-5).
 *
 * Files has no HTTP upload of its own, so the integration-probe plugin's
 * routes run its transaction scripts. The bytes are images because a proxy
 * may compress text, and then changes its etag.
 *
 * The steps run in order, and one that fails stops the ones after it. The
 * last one deletes the File. A run that fails before it leaves one behind,
 * which no other run sees.
 */
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { MEDIA_IMAGES, isSameBytes } from '../test-helpers/media-fixtures.js';
import { fetchWithDeployKey, getBaseUrl } from '../test-helpers/target.js';


const API = '/integration-probe/files';

const JPEG = MEDIA_IMAGES.find(({ name }) => name === 'pixel.jpg');
const PNG = MEDIA_IMAGES.find(({ name }) => name === 'pixel.png');


describe('files', ({ it }) => {
    let failedStep = null;
    let fileId = null;
    let firstEtag = null;

    step('a new File is not served until it is published', async () => {
        const created = await send(`${ API }?filename=${ PNG.name }`, 201, { method: 'POST', body: PNG.bytes });

        fileId = created.id;

        assertEqual(false, created.isPublished);
        assertEqual(404, (await get()).status);
    });

    step('a published File is served, with an etag and no immutable cache', async () => {
        assertEqual(true, (await send(`${ API }/${ fileId }/publish`, 200, { method: 'POST' })).isPublished);

        const served = await get();

        assertServes(served, PNG);
        assertEqual('public, no-cache', served.headers.get('cache-control'));
        assertEqual('nosniff', served.headers.get('x-content-type-options'));

        firstEtag = served.headers.get('etag');

        assert(firstEtag, 'no etag');
        assertEqual(304, (await get({ headers: { 'if-none-match': firstEtag } })).status);

        const head = await get({ method: 'HEAD' });

        assertEqual(200, head.status);
        assertEqual(firstEtag, head.headers.get('etag'));
    });

    step('replaced bytes are served at the same path, under another etag', async () => {
        await send(`${ API }/${ fileId }?filename=${ JPEG.name }`, 200, { method: 'PUT', body: JPEG.bytes });

        const served = await get({ headers: { 'if-none-match': firstEtag } });

        assertServes(served, JPEG);
        assert(served.headers.get('etag') !== firstEtag, 'the etag is the first one');
    });

    step('a published File can\'t be deleted', async () => {
        const refused = await send(`${ API }/${ fileId }`, 409, { method: 'DELETE' });

        assertEqual('PublishedFileDeleteConflict', refused.errors?.[0]?.code);
        assertEqual(200, (await get()).status);
    });

    step('an unpublished File is no longer served', async () => {
        assertEqual(false, (await send(`${ API }/${ fileId }/unpublish`, 200, { method: 'POST' })).isPublished);
        assertEqual(404, (await get()).status);
    });

    step('a deleted File is gone', async () => {
        await send(`${ API }/${ fileId }`, 200, { method: 'DELETE' });

        const refused = await send(`${ API }/${ fileId }/publish`, 404, { method: 'POST' });

        assertEqual('FileNotFound', refused.errors?.[0]?.code);
        assertEqual(404, (await get()).status);
    });

    // The File at its public path, with its body read.
    async function get(init) {
        const response = await fetch(`${ getBaseUrl() }/files/${ fileId }`, { ...init, redirect: 'manual' });

        return {
            status: response.status,
            headers: response.headers,
            bytes: new Uint8Array(await response.arrayBuffer()),
        };
    }

    // A test that fails stops the ones after it, which need what it left.
    function step(name, fn) {
        it(name, async () => {
            assert(failedStep === null, `Not run: it needs what the step "${ failedStep }" left, and that step failed`);

            try {
                await fn();
            } catch (error) {
                failedStep = name;
                throw error;
            }
        });
    }
});


// A request to the probe's file routes that must answer with a status. The
// answer's JSON.
async function send(pathname, status, init) {
    const response = await fetchWithDeployKey(pathname, init);
    const text = await response.text();

    assertEqual(status, response.status, `${ init.method } ${ pathname }: ${ text.slice(0, 500) }`);

    return JSON.parse(text);
}

function assertServes({ status, headers, bytes }, image) {
    assertEqual(200, status);
    assertEqual(image.contentType, headers.get('content-type'));
    assert(isSameBytes(image.bytes, bytes), 'other bytes were served');
}
