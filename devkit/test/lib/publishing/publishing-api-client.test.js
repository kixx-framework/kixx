import { describe } from 'kixx-test';
import {
    assert,
    assertEqual,
    assertMatches,
    assertNotMatches,
    assertUndefined,
} from '../../../lib/vendor/kixx-assert/mod.js';

import PublishingAPIClient from '../../../lib/publishing/publishing-api-client.js';
import * as publishingApiErrorModule from '../../../lib/publishing/publishing-api-error.js';
import PublishingApiError from '../../../lib/publishing/publishing-api-error.js';

const ORIGIN = 'https://app.example.test';
const DEPLOY_KEY = `kxdk_${ 'ab12'.repeat(16) }`;
const JSON_API_CONTENT_TYPE = 'application/vnd.api+json';

// Opaque to this client, but shaped like the server's version-4 UUIDs.
const ASSIGNMENT_ID = '4a2f7b2e-6d1c-4f0a-9b83-1c5d7e9a0f21';
const NEXT_ASSIGNMENT_ID = '8f3c1d40-52ab-4e19-8d77-6b0e2a4c9153';

const RELEASE_ID = 'a'.repeat(64);
const COMMIT = 'c'.repeat(40);
const FINGERPRINT = 'f'.repeat(64);

// A build id that is not safe in a path as it is.
const ODD_BUILD_ID = 'a b#c';
const ODD_BUILD_PATHNAME = '/publishing-api/v1/builds/a%20b%23c';

// The two writes protocol 4 has, each with everything it requires.
const PRESTAGE = Object.freeze({
    intent: 'prestage',
    releaseId: RELEASE_ID,
    expectedAssignmentId: null,
    sourceRevision: COMMIT,
    code: Object.freeze({ revision: COMMIT, fingerprint: FINGERPRINT }),
});

const PUBLISH = Object.freeze({
    intent: 'publish',
    releaseId: RELEASE_ID,
    expectedAssignmentId: ASSIGNMENT_ID,
    sourceRevision: COMMIT,
    codeFingerprint: FINGERPRINT,
});


describe('publishing/publishing-api-client', ({ it }) => {
    it('discovers publishing capabilities without making a write', async () => {
        const capabilities = {
            runningBuildId: 'production',
            contentContractVersion: 2,
            addressingFormat: 4,
            buildAssignmentProtocolVersion: 4,
            limits: {
                maxObjectBytes: 26_214_400,
                maxObjectStatusIds: 100,
                maxManifestEntries: 10_000,
            },
        };
        const fetchMock = makeRecordingFetch(() => makeResponse(200, {
            data: { type: 'PublishingApi', id: 'v1', attributes: capabilities },
        }));
        const client = makeClient(fetchMock);

        const result = await client.discover();

        assertEqual(JSON.stringify(capabilities), JSON.stringify(result));
        assertEqual('/publishing-api/v1/', fetchMock.calls[0].url.pathname);
        assertEqual('GET', fetchMock.calls[0].init.method);
        assertEqual(`Bearer ${ DEPLOY_KEY }`, fetchMock.calls[0].init.headers.authorization);
    });

    it('issues one discovery request for repeated and concurrent callers', async () => {
        const fetchMock = makeRecordingFetch(() => makeResponse(200, {
            data: {
                type: 'PublishingApi',
                id: 'v1',
                attributes: { runningBuildId: 'production' },
            },
        }));
        const client = makeClient(fetchMock);

        const [ first, second ] = await Promise.all([ client.discover(), client.discover() ]);
        const third = await client.discover();

        assertEqual(1, fetchMock.calls.length);
        assertEqual('production', first.runningBuildId);
        assertEqual('production', second.runningBuildId);
        assertEqual('production', third.runningBuildId);
    });

    it('retries discovery after a failure instead of caching the rejection', async () => {
        let serverIsDown = true;
        const fetchMock = makeRecordingFetch(() => {
            if (serverIsDown) {
                return makeResponse(500, { errors: [ { status: '500' } ] });
            }
            return makeResponse(200, {
                data: {
                    type: 'PublishingApi',
                    id: 'v1',
                    attributes: { runningBuildId: 'production' },
                },
            });
        });
        const client = makeClient(fetchMock);

        // The first call exhausts the retry loop and rejects. The client must
        // not stay broken for the rest of the process.
        const caught = await catchAsyncError(() => client.discover());
        serverIsDown = false;
        const capabilities = await client.discover();

        assert(caught);
        assertEqual('production', capabilities.runningBuildId);
    });

    it('asks again, once, and leaves the memo alone when discovery is fresh', async () => {
        let runningBuildId = 'build-1';
        const fetchMock = makeRecordingFetch(() => {
            if (runningBuildId === null) {
                return makeResponse(503, { errors: [ { status: '503' } ] });
            }

            return makeResponse(200, {
                data: { type: 'PublishingApi', id: 'v1', attributes: { runningBuildId } },
            });
        });
        const client = makeClient(fetchMock);

        assertEqual('build-1', (await client.discover()).runningBuildId);

        runningBuildId = 'build-2';

        assertEqual('build-2', (await client.discover({ fresh: true })).runningBuildId);
        assertEqual('build-2', (await client.discover({ fresh: true })).runningBuildId);
        assertEqual('build-1', (await client.discover()).runningBuildId);
        assertEqual(3, fetchMock.calls.length);

        // A 503 is retried four times by every other request.
        runningBuildId = null;

        const caught = await catchAsyncError(() => client.discover({ fresh: true }));

        assertEqual(503, caught?.status);
        assertEqual(4, fetchMock.calls.length);
    });

    it('deduplicates and batches object status requests using the discovered limit', async () => {
        const requestedIds = Array.from({ length: 205 }, (_, index) => `object-${ index }`);
        const fetchMock = makeRecordingFetch((_url, init) => {
            const ids = JSON.parse(init.body).data.attributes.objectIds;
            return makeResponse(200, {
                data: ids
                    .filter((_id, index) => index % 2 === 0)
                    .reverse()
                    .map((id) => ({
                        type: 'Object',
                        id,
                        attributes: { size: id.length },
                    })),
            });
        });
        const client = makeClient(fetchMock);

        const stored = await client.getObjectStatus(
            [ ...requestedIds, 'object-0', 'object-100' ],
            { maxObjectStatusIds: 100 },
        );

        assertEqual(3, fetchMock.calls.length);
        assertEqual('100,100,5', fetchMock.calls.map((call) => {
            return JSON.parse(call.init.body).data.attributes.objectIds.length;
        }).join(','));
        assertEqual(103, stored.length);
        const storedIds = new Set(stored.map(({ objectId }) => objectId));
        assert(storedIds.has('object-0'));
        assert(storedIds.has('object-204'));
        assert(!storedIds.has('object-1'));

        const sentIds = fetchMock.calls.flatMap((call) => {
            assertEqual('/publishing-api/v1/objects/status', call.url.pathname);
            assertEqual('POST', call.init.method);
            assertEqual(JSON_API_CONTENT_TYPE, call.init.headers['content-type']);
            return JSON.parse(call.init.body).data.attributes.objectIds;
        });
        assertEqual(205, new Set(sentIds).size);
    });

    it('returns an empty status without sending an empty request', async () => {
        const fetchMock = makeRecordingFetch();
        const client = makeClient(fetchMock);

        const stored = await client.getObjectStatus([], { maxObjectStatusIds: 100 });

        assertEqual(0, stored.length);
        assertEqual(0, fetchMock.calls.length);
    });

    it('uploads raw bytes and distinguishes created from already present', async () => {
        const statuses = [ 201, 200 ];
        const fetchMock = makeRecordingFetch((url, init) => makeResponse(statuses.shift(), {
            data: {
                type: 'Object',
                id: decodeURIComponent(url.pathname.split('/').at(-1)),
                attributes: { size: init.body.byteLength },
            },
        }));
        const client = makeClient(fetchMock);
        const binary = Uint8Array.from([ 1, 2, 3 ]).buffer;

        const created = await client.uploadObject('text/id', 'hello', { maxObjectBytes: 5 });
        const present = await client.uploadObject('binary-id', binary, { maxObjectBytes: 3 });

        assertEqual('text/id', created.objectId);
        assertEqual(5, created.size);
        assertEqual(true, created.created);
        assertEqual(false, present.created);
        // Byte buffers, never strings or streams, so fetch sets Content-Length.
        assert(fetchMock.calls[0].init.body instanceof Uint8Array, 'text body is not a Uint8Array');
        assert(fetchMock.calls[1].init.body instanceof Uint8Array, 'binary body is not a Uint8Array');
        assertEqual('1,2,3', Array.from(fetchMock.calls[1].init.body).join(','));
        assertEqual('PUT', fetchMock.calls[0].init.method);
        assertEqual(`Bearer ${ DEPLOY_KEY }`, fetchMock.calls[0].init.headers.authorization);
        assertUndefined(fetchMock.calls[0].init.headers['content-type']);
        assertEqual('/publishing-api/v1/objects/text%2Fid', fetchMock.calls[0].url.pathname);
    });

    it('rejects an oversized object before sending a request', async () => {
        const fetchMock = makeRecordingFetch();
        const client = makeClient(fetchMock);

        const caught = await catchAsyncError(() => {
            return client.uploadObject('object-id', 'hello', { maxObjectBytes: 4 });
        });

        assert(caught, 'expected an error to be thrown');
        assertMatches('5 bytes', caught.message);
        assertMatches('4 bytes', caught.message);
        assertEqual(0, fetchMock.calls.length);
    });

    it('retries 429 and 503 responses before succeeding', async () => {
        const statuses = [ 429, 503, 201 ];
        const waits = [];
        const client = makeClient(async () => makeObjectResponse(statuses.shift()), {
            wait: async (milliseconds) => waits.push(milliseconds),
            random: () => 0.5,
        });

        const result = await client.uploadObject('object-id', 'x', { maxObjectBytes: 1 });

        assertEqual(true, result.created);
        assertEqual(2, waits.length);
        // 429 keeps the fast backoff; a bare 503 backs off from 1 s.
        assertEqual(100, waits[0]);
        assertEqual(2000, waits[1]);
    });

    it('retries a 404 that is not JSON, backing off from 1 s, before succeeding', async () => {
        // A new workers.dev address answers with the platform's HTML page
        // until it routes to the Worker.
        const responses = [ makeHtmlResponse(404), makeHtmlResponse(404), makeObjectResponse(201) ];
        const waits = [];
        const fetchMock = makeRecordingFetch(() => responses.shift());
        const client = makeClient(fetchMock, {
            wait: async (milliseconds) => waits.push(milliseconds),
            random: () => 0.5,
        });

        const result = await client.uploadObject('object-id', 'x', { maxObjectBytes: 1 });

        assertEqual(true, result.created);
        assertEqual(3, fetchMock.calls.length);
        assertEqual(1000, waits[0]);
        assertEqual(2000, waits[1]);
    });

    it('does not retry a 404 the Publishing API answered', async () => {
        const fetchMock = makeRecordingFetch(() => makeResponse(404, {
            errors: [ { status: '404', code: 'NOT_FOUND_ERROR' } ],
        }));
        const client = makeClient(fetchMock);

        const caught = await catchAsyncError(() => client.uploadObject('object-id', 'x', { maxObjectBytes: 1 }));

        assertEqual(404, caught.status);
        assertEqual(1, fetchMock.calls.length);
    });

    it('does not retry a 404 that is not JSON on a request that must not be sent twice', async () => {
        const fetchMock = makeRecordingFetch(() => makeHtmlResponse(404));
        const client = makeClient(fetchMock);

        const caught = await catchAsyncError(() => client.discover({ fresh: true }));

        assertEqual(404, caught.status);
        assertEqual(1, fetchMock.calls.length);
    });

    it('waits for a Retry-After delay plus jitter on a 503', async () => {
        const responses = [
            makeResponse(503, { errors: [] }, { 'retry-after': '5' }),
            makeObjectResponse(201),
        ];
        const waits = [];
        const client = makeClient(async () => responses.shift(), {
            wait: async (milliseconds) => waits.push(milliseconds),
            random: () => 0.25,
        });

        const result = await client.uploadObject('object-id', 'x', { maxObjectBytes: 1 });

        assertEqual(true, result.created);
        assertEqual(1, waits.length);
        assertEqual(5000 + (0.25 * 1000), waits[0]);
    });

    it('caps a long Retry-After delay at 30 seconds', async () => {
        const responses = [
            makeResponse(503, { errors: [] }, { 'retry-after': '120' }),
            makeObjectResponse(201),
        ];
        const waits = [];
        const client = makeClient(async () => responses.shift(), {
            wait: async (milliseconds) => waits.push(milliseconds),
            random: () => 0.25,
        });

        await client.uploadObject('object-id', 'x', { maxObjectBytes: 1 });

        assertEqual(30000 + (0.25 * 1000), waits[0]);
    });

    it('honors an HTTP-date Retry-After using the injected clock', async () => {
        const nowMs = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
        const responses = [
            makeResponse(503, { errors: [] }, { 'retry-after': 'Wed, 21 Oct 2026 07:28:03 GMT' }),
            makeObjectResponse(201),
        ];
        const waits = [];
        const client = makeClient(async () => responses.shift(), {
            wait: async (milliseconds) => waits.push(milliseconds),
            random: () => 0,
            now: () => nowMs,
        });

        await client.uploadObject('object-id', 'x', { maxObjectBytes: 1 });

        assertEqual(3000, waits[0]);
    });

    it('honors Retry-After on a 429', async () => {
        const responses = [
            makeResponse(429, { errors: [] }, { 'retry-after': '2' }),
            makeObjectResponse(201),
        ];
        const waits = [];
        const client = makeClient(async () => responses.shift(), {
            wait: async (milliseconds) => waits.push(milliseconds),
            random: () => 0.25,
        });

        await client.uploadObject('object-id', 'x', { maxObjectBytes: 1 });

        assertEqual(2000 + (0.25 * 1000), waits[0]);
    });

    it('backs off from one second on a bare 503', async () => {
        const waits = [];
        const client = makeClient(async () => makeResponse(503, { errors: [] }), {
            wait: async (milliseconds) => waits.push(milliseconds),
            random: () => 0.25,
        });

        const caught = await catchAsyncError(() => client.discover());

        assertEqual(JSON.stringify([ 750, 1500, 3000 ]), JSON.stringify(waits));
        assertEqual(503, caught.status);
        assertEqual(4, caught.attempts);
    });

    it('falls back to the 503 backoff when Retry-After is invalid', async () => {
        const responses = [
            makeResponse(503, { errors: [] }, { 'retry-after': 'soon' }),
            makeObjectResponse(201),
        ];
        const waits = [];
        const client = makeClient(async () => responses.shift(), {
            wait: async (milliseconds) => waits.push(milliseconds),
            random: () => 0.25,
        });

        await client.uploadObject('object-id', 'x', { maxObjectBytes: 1 });

        assertEqual(750, waits[0]);
    });

    it('keeps the fast backoff for 500 responses and network failures', async () => {
        const serverWaits = [];
        const serverClient = makeClient(async () => makeResponse(500, { errors: [] }), {
            wait: async (milliseconds) => serverWaits.push(milliseconds),
            random: () => 0.25,
        });
        const networkWaits = [];
        const networkClient = makeClient(async () => {
            throw new Error('connection reset');
        }, {
            wait: async (milliseconds) => networkWaits.push(milliseconds),
            random: () => 0.25,
        });

        await catchAsyncError(() => serverClient.discover());
        await catchAsyncError(() => networkClient.discover());

        assertEqual(JSON.stringify([ 75, 150, 300 ]), JSON.stringify(serverWaits));
        assertEqual(JSON.stringify([ 75, 150, 300 ]), JSON.stringify(networkWaits));
    });

    it('reports serverOverloaded after any 503, and only a 503', async () => {
        const responses = [ makeResponse(503, { errors: [] }), makeObjectResponse(201) ];
        const recovered = makeClient(async () => responses.shift());

        assertEqual(false, recovered.serverOverloaded);
        await recovered.uploadObject('object-id', 'x', { maxObjectBytes: 1 });
        assertEqual(true, recovered.serverOverloaded);

        const assignFetch = makeRecordingFetch(() => makeResponse(503, { errors: [] }));
        const assignClient = makeClient(assignFetch);
        await catchAsyncError(() => assignClient.assignBuild('production', PRESTAGE));
        assertEqual(1, assignFetch.calls.length);
        assertEqual(true, assignClient.serverOverloaded);

        for (const responder of [
            async () => makeResponse(429, { errors: [] }),
            async () => makeResponse(500, { errors: [] }),
            async () => {
                throw new Error('connection reset');
            },
        ]) {
            const client = makeClient(responder);
            await catchAsyncError(() => client.discover());
            assertEqual(false, client.serverOverloaded);
        }
    });

    it('requires now to be a function', () => {
        let caught = null;
        try {
            makeClient(async () => makeObjectResponse(200), { now: 1 });
        } catch (error) {
            caught = error;
        }

        assert(caught, 'expected an error to be thrown');
        assertMatches('now function', caught.message);
    });

    it('requires a deploy key, and never shows what it was given instead', () => {
        // What resolveDeployKey() returns, passed whole by mistake.
        for (const deployKey of [ undefined, '', { deployKey: DEPLOY_KEY, source: 'secrets-file' } ]) {
            let caught = null;
            try {
                makeClient(async () => makeObjectResponse(200), { deployKey });
            } catch (error) {
                caught = error;
            }

            assertEqual('AssertionError', caught?.name);
            assertMatches('PublishingAPIClient() requires a deploy key', caught.message);
            assertNotMatches(DEPLOY_KEY, caught.message);
        }
    });

    it('takes no token', () => {
        let caught = null;
        try {
            new PublishingAPIClient({ origin: ORIGIN, token: DEPLOY_KEY, fetch: async () => makeObjectResponse(200) });
        } catch (error) {
            caught = error;
        }

        assertEqual('AssertionError', caught?.name);
    });

    it('raises after the fourth retryable response', async () => {
        let callCount = 0;
        const client = makeClient(async () => {
            callCount += 1;
            return makeResponse(503, { errors: [ { status: '503', detail: 'Unavailable' } ] });
        });

        const caught = await catchAsyncError(() => client.discover());

        assert(caught, 'expected an error to be thrown');
        assertEqual('PublishingApiError', caught.name);
        assertEqual(503, caught.status);
        assertEqual(4, caught.attempts);
        assertEqual(4, callCount);
    });

    it('retries network failures without exposing their text', async () => {
        let callCount = 0;
        const client = makeClient(async () => {
            callCount += 1;
            throw new Error(`network rejected ${ DEPLOY_KEY }`);
        });

        const caught = await catchAsyncError(() => client.discover());

        assertEqual(4, callCount);
        assertEqual('PublishingApiError', caught.name);
        assertEqual(null, caught.status);
        assertEqual(null, caught.apiCode);
        assertEqual(null, caught.retryAfterSeconds);
        assertEqual(4, caught.attempts);
        assertEqual('GET', caught.method);
        assertEqual(`${ ORIGIN }/publishing-api/v1/`, caught.url);
        assertNotMatches(DEPLOY_KEY, caught.message);
        assertEqual(undefined, caught.cause);
    });

    it('raises immediately for object protocol errors', async () => {
        for (const [ status, code ] of [
            [ 413, 'PAYLOAD_TOO_LARGE_ERROR' ],
            [ 422, 'ObjectIdMismatch' ],
            [ 422, 'ObjectIdInvalid' ],
        ]) {
            let callCount = 0;
            const client = makeClient(async () => {
                callCount += 1;
                return makeResponse(status, {
                    errors: [ { status: String(status), code, detail: `Rejected ${ code }` } ],
                });
            });

            const caught = await catchAsyncError(() => {
                return client.uploadObject('object-id', 'x', { maxObjectBytes: 1 });
            });

            assertEqual(1, callCount);
            assertEqual(status, caught.status);
            assertEqual(code, caught.errors[0].code);
            assertMatches(`code ${ code }`, caught.message);
        }
    });

    it('reports a refused deploy key once, and says nothing of where a key is kept', async () => {
        const fetchMock = makeRecordingFetch(() => makeResponse(401, {
            errors: [ { status: '401', code: 'DeployKeyRequired', detail: 'A valid deploy key is required.' } ],
        }));
        const client = makeClient(fetchMock);

        const caught = await catchAsyncError(() => client.discover());

        assertEqual(1, fetchMock.calls.length);
        assertEqual('PublishingApiError', caught.name);
        assertEqual(401, caught.status);
        assertEqual('DeployKeyRequired', caught.apiCode);
        assertEqual(1, caught.attempts);

        // translateApiError() writes the instructions: it knows the environment.
        // Kixx 6 called the key a publishing token, and named that setting here.
        assertNotMatches('secrets.json', caught.message);
        assertNotMatches(/token/i, caught.message);
    });

    it('attempts a 429 TooManyFailedAttempts once, and carries the wait in seconds', async () => {
        const waits = [];
        const fetchMock = makeRecordingFetch(() => makeResponse(429, {
            errors: [ { status: '429', code: 'TooManyFailedAttempts', detail: 'Too many failed attempts.' } ],
        }, { 'retry-after': '540' }));
        const client = makeClient(fetchMock, { wait: async (milliseconds) => waits.push(milliseconds) });

        const read = await catchAsyncError(() => client.discover());
        const write = await catchAsyncError(() => client.uploadObject('object-id', 'x', { maxObjectBytes: 1 }));

        assertEqual(2, fetchMock.calls.length);
        assertEqual(0, waits.length);

        for (const caught of [ read, write ]) {
            assertEqual('PublishingApiError', caught.name);
            assertEqual(429, caught.status);
            assertEqual('TooManyFailedAttempts', caught.apiCode);
            assertEqual(1, caught.attempts);
            assertEqual(540, caught.retryAfterSeconds);
        }
    });

    it('carries an HTTP-date Retry-After as whole seconds, and null when there is none', async () => {
        const nowMs = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
        const tooMany = { errors: [ { status: '429', code: 'TooManyFailedAttempts' } ] };

        const dated = makeClient(
            async () => makeResponse(429, tooMany, { 'retry-after': 'Wed, 21 Oct 2026 07:30:00 GMT' }),
            { now: () => nowMs + 500 },
        );
        const bare = makeClient(async () => makeResponse(429, tooMany));

        assertEqual(120, (await catchAsyncError(() => dated.discover())).retryAfterSeconds);
        assertEqual(null, (await catchAsyncError(() => bare.discover())).retryAfterSeconds);
    });

    it('still retries a 429 with any other code', async () => {
        for (const errors of [ [], [ { status: '429', code: 'TOO_MANY_REQUESTS_ERROR' } ] ]) {
            const statuses = [ 429, 429, 200 ];
            const fetchMock = makeRecordingFetch(() => {
                const status = statuses.shift();
                return status === 200 ? makeObjectResponse(200) : makeResponse(status, { errors });
            });
            const client = makeClient(fetchMock);

            const result = await client.uploadObject('object-id', 'x', { maxObjectBytes: 1 });

            assertEqual(false, result.created);
            assertEqual(3, fetchMock.calls.length);
        }
    });

    it('names the failure with the code of the server\'s first error, or null', async () => {
        for (const [ errors, apiCode ] of [
            [ [ { status: '422', code: 'InvalidBuildAssignment' }, { status: '422', code: 'Other' } ], 'InvalidBuildAssignment' ],
            [ [ { status: '422' }, { status: '422', code: 'Second' } ], null ],
            [ [ { status: '422', code: 7 } ], null ],
            [ [], null ],
        ]) {
            const client = makeClient(async () => makeResponse(422, { errors }));
            const caught = await catchAsyncError(() => client.discover());

            assertEqual(apiCode, caught.apiCode);
            assertEqual(errors.length, caught.errors.length);
        }

        const notJson = makeClient(async () => ({
            ok: false,
            status: 404,
            async text() {
                return '<html>Not Found</html>';
            },
        }));
        const caught = await catchAsyncError(() => notJson.discover());

        assertEqual(404, caught.status);
        assertEqual(null, caught.apiCode);
        assertEqual(null, caught.retryAfterSeconds);
        assertEqual(4, caught.attempts);

        // A platform's HTML page is named, not quoted.
        assertMatches('an HTML page, not a Publishing API answer. The request did not reach the app.', caught.message);
        assertEqual(false, caught.message.includes('<html>'));

        // A body that is neither JSON nor HTML is still quoted.
        const plain = makeClient(async () => ({
            ok: false,
            status: 500,
            async text() {
                return 'upstream timed out';
            },
        }));

        assertMatches('upstream timed out', (await catchAsyncError(() => plain.discover())).message);
    });

    it('has one transport error class, with no subclass', () => {
        assertEqual('default', Object.keys(publishingApiErrorModule).join(','));
        assertEqual(Error, Object.getPrototypeOf(PublishingApiError));
    });

    it('surfaces every build refusal as the one class, attempted once', async () => {
        for (const [ status, code ] of [
            [ 404, 'BuildNotFound' ],
            [ 404, 'ReleaseNotFound' ],
            [ 409, 'BuildCodeUnknown' ],
            [ 409, 'CodeFingerprintMismatch' ],
            [ 409, 'BuildCodeMismatch' ],
            [ 412, 'BuildPointerConflict' ],
            [ 422, 'InvalidBuildAssignment' ],
            [ 428, 'PreconditionRequired' ],
        ]) {
            const fetchMock = makeRecordingFetch(() => makeResponse(status, {
                errors: [ { status: String(status), code, detail: code } ],
            }));
            const client = makeClient(fetchMock);

            const caught = await catchAsyncError(() => client.assignBuild('build-id', PUBLISH));

            assertEqual(PublishingApiError, caught.constructor);
            assertEqual('PublishingApiError', caught.name);
            assertEqual('PublishingApiError', caught.code);
            assertEqual(status, caught.status);
            assertEqual(code, caught.apiCode);
            assertEqual(1, caught.attempts);
            assertEqual(1, fetchMock.calls.length);
        }
    });

    it('redacts the deploy key from response text and structured errors', async () => {
        const client = makeClient(async () => makeResponse(422, {
            errors: [
                {
                    status: '422',
                    code: 'echo',
                    detail: `Rejected ${ DEPLOY_KEY }`,
                    source: { header: `Bearer ${ DEPLOY_KEY }`, [DEPLOY_KEY]: [ DEPLOY_KEY, 7, null ] },
                },
            ],
        }));

        const caught = await catchAsyncError(() => {
            return client.uploadObject('object-id', 'x', { maxObjectBytes: 1 });
        });

        assertNotMatches(DEPLOY_KEY, caught.message);
        assertNotMatches(DEPLOY_KEY, JSON.stringify(caught.errors));
        assertNotMatches(DEPLOY_KEY, JSON.stringify(caught));
        assertMatches('[redacted]', caught.message);
        assertEqual('Rejected [redacted]', caught.errors[0].detail);
        assertEqual('Bearer [redacted]', caught.errors[0].source.header);
        assertEqual('[redacted],7,', caught.errors[0].source['[redacted]'].join(','));
        assertEqual('echo', caught.apiCode);
    });

    it('redacts a deploy key that JSON would escape, and one in a body that is not JSON', async () => {
        const deployKey = 'a "quoted" \\ key';
        const structured = makeClient(async () => makeResponse(400, {
            errors: [ { status: '400', detail: `Rejected ${ deployKey }` } ],
        }), { deployKey });
        const text = makeClient(async () => ({
            ok: false,
            status: 502,
            async text() {
                return `Bad gateway for Bearer ${ deployKey }`;
            },
        }), { deployKey });

        const fromErrors = await catchAsyncError(() => structured.discover());
        const fromText = await catchAsyncError(() => text.discover());

        assertEqual('Rejected [redacted]', fromErrors.errors[0].detail);
        assertNotMatches(deployKey, fromErrors.message);
        assertMatches('Bad gateway for Bearer [redacted]', fromText.message);
        assertNotMatches(deployKey, fromText.message);
    });

    it('creates byte-identical Releases without an idempotency key', async () => {
        const release = {
            type: 'Release',
            id: 'release-id',
            attributes: { objectCount: 2, totalBytes: 12, contractVersion: 1 },
        };
        const fetchMock = makeRecordingFetch(() => makeResponse(201, { data: release }));
        const client = makeClient(fetchMock);
        const manifest = { staticAssets: {}, pages: {}, emails: {} };

        const first = await client.createRelease(manifest, { client: 'devkit' });
        const second = await client.createRelease(manifest, { client: 'devkit' });

        assertEqual('release-id', first.releaseId);
        assertEqual('release-id', second.releaseId);
        assertEqual(2, first.objectCount);
        for (const call of fetchMock.calls) {
            assertEqual('POST', call.init.method);
            assertEqual('/publishing-api/v1/releases', call.url.pathname);
            assertUndefined(call.init.headers['idempotency-key']);
            const resource = JSON.parse(call.init.body).data;
            assertEqual('Release', resource.type);
            assertEqual(JSON.stringify(manifest), JSON.stringify(resource.attributes.manifest));
        }
    });

    it('lists one page of Releases, and sends a limit and a cursor only when given', async () => {
        const release = (id) => ({
            type: 'Release',
            id,
            attributes: {
                createdAt: '2026-12-01T00:00:00.000Z',
                createdBy: { type: 'deploy-key', id: 'deploy-key', name: 'Deploy key' },
                objectCount: 2,
                totalBytes: 12,
                contractVersion: 2,
                provenance: { sourceRevision: COMMIT },
            },
        });
        const pages = [
            { data: [ release('release-2'), release('release-1') ], meta: { cursor: 'next page&more' } },
            { data: [], meta: { cursor: null } },
            { data: [ release('release-0') ] },
        ];
        const fetchMock = makeRecordingFetch(() => makeResponse(200, pages.shift()));
        const client = makeClient(fetchMock);

        const first = await client.listReleases();
        const last = await client.listReleases({ limit: 20, cursor: first.cursor });
        const bare = await client.listReleases({ cursor: null });

        assertEqual('release-2,release-1', first.items.map(({ releaseId }) => releaseId).join(','));
        assertEqual(COMMIT, first.items[0].provenance.sourceRevision);
        assertEqual(2, first.items[0].objectCount);
        assertEqual('next page&more', first.cursor);
        assertEqual('items,cursor', Object.keys(first).join(','));

        assertEqual(0, last.items.length);
        assertEqual(null, last.cursor);
        assertEqual(null, bare.cursor);

        assertEqual(3, fetchMock.calls.length);
        assertEqual(`${ ORIGIN }/publishing-api/v1/releases`, fetchMock.calls[0].url.href);
        assertEqual(
            `${ ORIGIN }/publishing-api/v1/releases?limit=20&cursor=next+page%26more`,
            fetchMock.calls[1].url.href,
        );
        assertEqual(`${ ORIGIN }/publishing-api/v1/releases`, fetchMock.calls[2].url.href);

        for (const { init } of fetchMock.calls) {
            assertEqual('GET', init.method);
            assertEqual(`Bearer ${ DEPLOY_KEY }`, init.headers.authorization);
            assertEqual('authorization', Object.keys(init.headers).join(','));
            assertUndefined(init.body);
        }
    });

    it('lists one page of a build\'s Activations, with the build id encoded', async () => {
        const activation = {
            buildId: ODD_BUILD_ID,
            assignmentId: ASSIGNMENT_ID,
            fromReleaseId: null,
            toReleaseId: RELEASE_ID,
            activatedAt: '2026-12-01T00:00:00.000Z',
            reason: 'publish',
            actor: { type: 'deploy-key', id: 'deploy-key', name: 'Deploy key' },
            sourceRevision: COMMIT,
            summary: null,
            forceReason: null,
        };
        const fetchMock = makeRecordingFetch(() => makeResponse(200, {
            data: [ { type: 'Activation', id: `${ ODD_BUILD_ID }:${ ASSIGNMENT_ID }`, attributes: activation } ],
            meta: { cursor: 'older' },
        }));
        const client = makeClient(fetchMock);

        const first = await client.listBuildActivations(ODD_BUILD_ID);
        await client.listBuildActivations(ODD_BUILD_ID, { limit: 5, cursor: 'older' });

        assertEqual(JSON.stringify([ activation ]), JSON.stringify(first.items));
        assertEqual('older', first.cursor);

        assertEqual(`${ ODD_BUILD_PATHNAME }/activations`, fetchMock.calls[0].url.pathname);
        assertEqual('', fetchMock.calls[0].url.search);
        assertEqual(`${ ODD_BUILD_PATHNAME }/activations`, fetchMock.calls[1].url.pathname);
        assertEqual('?limit=5&cursor=older', fetchMock.calls[1].url.search);

        for (const { init } of fetchMock.calls) {
            assertEqual('GET', init.method);
            assertEqual('authorization', Object.keys(init.headers).join(','));
            assertUndefined(init.body);
        }
    });

    it('rejects a page request it can\'t send, before any request', async () => {
        const fetchMock = makeRecordingFetch();
        const client = makeClient(fetchMock);

        for (const call of [
            () => client.listReleases({ limit: 0 }),
            () => client.listReleases({ limit: '20' }),
            () => client.listReleases({ limit: 1.5 }),
            () => client.listReleases({ cursor: '' }),
            () => client.listBuildActivations('build-id', { cursor: 7 }),
            () => client.listBuildActivations(''),
            () => client.listBuildActivations(),
        ]) {
            const caught = await catchAsyncError(call);

            assertEqual('AssertionError', caught?.name);
        }

        assertEqual(0, fetchMock.calls.length);
    });

    it('treats a page that is not a list as a defect', async () => {
        const client = makeClient(async () => makeResponse(200, { data: { type: 'Release', id: 'r', attributes: {} } }));

        const caught = await catchAsyncError(() => client.listReleases());

        assertEqual('AssertionError', caught?.name);
    });

    it('gets a build with its assignment identity, its code, and its live commit', async () => {
        const attributes = {
            releaseId: RELEASE_ID,
            assignedAt: '2026-09-01T00:00:00.000Z',
            assignmentId: ASSIGNMENT_ID,
            code: { revision: COMMIT, fingerprint: FINGERPRINT },
            liveSourceRevision: COMMIT,
        };
        const fetchMock = makeRecordingFetch(() => makeResponse(200, {
            data: { type: 'Build', id: ODD_BUILD_ID, attributes },
        }));
        const client = makeClient(fetchMock);

        const build = await client.getBuild(ODD_BUILD_ID);

        assertEqual(1, fetchMock.calls.length);
        assertEqual('GET', fetchMock.calls[0].init.method);
        assertEqual(ODD_BUILD_PATHNAME, fetchMock.calls[0].url.pathname);
        assertEqual('', fetchMock.calls[0].url.search);
        assertEqual('', fetchMock.calls[0].url.hash);
        assertEqual('authorization', Object.keys(fetchMock.calls[0].init.headers).join(','));
        assertEqual(`Bearer ${ DEPLOY_KEY }`, fetchMock.calls[0].init.headers.authorization);
        assertUndefined(fetchMock.calls[0].init.body);

        assertEqual(JSON.stringify({ buildId: ODD_BUILD_ID, ...attributes }), JSON.stringify(build));

        // The identity travels in the body alone: nothing falls back to a
        // response header.
        assertUndefined(build.etag);
    });

    it('resolves null for a build that has never been assigned', async () => {
        const fetchMock = makeRecordingFetch(() => makeResponse(404, {
            errors: [ { status: '404', code: 'BuildNotFound', detail: 'Build "next" was not found.' } ],
        }));
        const client = makeClient(fetchMock);

        assertEqual(null, await client.getBuild('next'));
        assertEqual(1, fetchMock.calls.length);
    });

    it('asks once for a build when fresh, and still resolves null for one never assigned', async () => {
        const failing = makeRecordingFetch(() => makeResponse(500, { errors: [] }));
        const caught = await catchAsyncError(() => makeClient(failing).getBuild('next', { fresh: true }));

        assertEqual(500, caught.status);
        assertEqual(1, failing.calls.length);

        const unassigned = makeRecordingFetch(() => makeResponse(404, {
            errors: [ { status: '404', code: 'BuildNotFound' } ],
        }));

        assertEqual(null, await makeClient(unassigned).getBuild('next', { fresh: true }));
        assertEqual(1, unassigned.calls.length);
    });

    it('throws for every other failure to get a build', async () => {
        for (const [ status, errors, attempts ] of [
            [ 404, [], 1 ],
            [ 404, [ { status: '404', code: 'NOT_FOUND_ERROR' } ], 1 ],
            [ 401, [ { status: '401', code: 'DeployKeyRequired' } ], 1 ],
            [ 400, [ { status: '400', code: 'BuildNotFound' } ], 1 ],
            [ 503, [ { status: '503', code: 'ContentStoreOverloaded' } ], 4 ],
        ]) {
            const client = makeClient(async () => makeResponse(status, { errors }));
            const caught = await catchAsyncError(() => client.getBuild('next'));

            assertEqual('PublishingApiError', caught?.name);
            assertEqual(status, caught.status);
            assertEqual(attempts, caught.attempts);
        }

        const network = makeClient(async () => {
            throw new Error('connection reset');
        });
        const caught = await catchAsyncError(() => network.getBuild('next'));

        assertEqual(null, caught.status);
        assertEqual(4, caught.attempts);
    });

    it('sends the deploy key as a Bearer credential and the JSON:API media type on JSON writes', async () => {
        const fetchMock = makeRecordingFetch((url) => {
            return url.pathname.endsWith('/status')
                ? makeResponse(200, { data: [] })
                : makeResponse(201, { data: { type: 'Release', id: 'r', attributes: {} } });
        });
        const client = makeClient(fetchMock);

        await client.getObjectStatus([ 'a' ], { maxObjectStatusIds: 10 });
        await client.createRelease({ staticAssets: {}, pages: {}, emails: {} });

        for (const call of fetchMock.calls) {
            assertEqual('POST', call.init.method);
            assertEqual(`Bearer ${ DEPLOY_KEY }`, call.init.headers.authorization);
            assertEqual(JSON_API_CONTENT_TYPE, call.init.headers['content-type']);
        }

        assertEqual('/publishing-api/v1/objects/status', fetchMock.calls[0].url.pathname);
        assertEqual('ObjectStatus', JSON.parse(fetchMock.calls[0].init.body).data.type);
        assertEqual('/publishing-api/v1/releases', fetchMock.calls[1].url.pathname);
        assertUndefined(JSON.parse(fetchMock.calls[1].init.body).data.attributes.provenance);
    });

    it('sends a prestage with its code and its commit, and no code fingerprint', async () => {
        const fetchMock = makeRecordingFetch(() => makeBuildResponse(ODD_BUILD_ID, {
            releaseId: RELEASE_ID,
            assignedAt: 'now',
            assignmentId: NEXT_ASSIGNMENT_ID,
            code: { revision: COMMIT, fingerprint: FINGERPRINT },
            liveSourceRevision: COMMIT,
        }));
        const client = makeClient(fetchMock);

        const assigned = await client.assignBuild(ODD_BUILD_ID, PRESTAGE);

        // The answer carries the identity the next write must quote.
        assertEqual(ODD_BUILD_ID, assigned.buildId);
        assertEqual(NEXT_ASSIGNMENT_ID, assigned.assignmentId);
        assertEqual(FINGERPRINT, assigned.code.fingerprint);

        const { url, init } = fetchMock.calls[0];

        assertEqual(1, fetchMock.calls.length);
        assertEqual('PUT', init.method);
        assertEqual(ODD_BUILD_PATHNAME, url.pathname);
        assertEqual('', url.search);
        assertEqual('', url.hash);
        assertEqual('authorization,content-type', Object.keys(init.headers).join(','));
        assertEqual(`Bearer ${ DEPLOY_KEY }`, init.headers.authorization);
        assertEqual(JSON_API_CONTENT_TYPE, init.headers['content-type']);

        assertEqual(
            JSON.stringify({
                data: {
                    type: 'Build',
                    id: ODD_BUILD_ID,
                    attributes: {
                        intent: 'prestage',
                        releaseId: RELEASE_ID,
                        // Leaving it out is a 428, so null is sent as null.
                        expectedAssignmentId: null,
                        reason: 'publish',
                        sourceRevision: COMMIT,
                        code: { revision: COMMIT, fingerprint: FINGERPRINT },
                    },
                },
            }),
            init.body,
        );
    });

    it('sends a content-only publish with its code fingerprint and its commit, and no code', async () => {
        const fetchMock = makeRecordingFetch(() => makeBuildResponse('production', {
            releaseId: RELEASE_ID,
            assignmentId: NEXT_ASSIGNMENT_ID,
        }));
        const client = makeClient(fetchMock);

        await client.assignBuild('production', { ...PUBLISH, reason: 'rollback' });

        const { url, init } = fetchMock.calls[0];

        assertEqual('PUT', init.method);
        assertEqual('/publishing-api/v1/builds/production', url.pathname);
        assertEqual(
            JSON.stringify({
                data: {
                    type: 'Build',
                    id: 'production',
                    attributes: {
                        intent: 'publish',
                        releaseId: RELEASE_ID,
                        expectedAssignmentId: ASSIGNMENT_ID,
                        reason: 'rollback',
                        sourceRevision: COMMIT,
                        codeFingerprint: FINGERPRINT,
                    },
                },
            }),
            init.body,
        );
    });

    it('infers no intent from the precondition', async () => {
        const fetchMock = makeRecordingFetch(() => makeBuildResponse('next', {}));
        const client = makeClient(fetchMock);

        // A second prestage of a build that is already assigned, and a
        // publish the server will refuse with 404 BuildNotFound.
        await client.assignBuild('next', { ...PRESTAGE, expectedAssignmentId: ASSIGNMENT_ID });
        await client.assignBuild('next', { ...PUBLISH, expectedAssignmentId: null });

        const [ prestage, publish ] = fetchMock.calls.map(({ init }) => JSON.parse(init.body).data.attributes);

        assertEqual('prestage', prestage.intent);
        assertEqual(ASSIGNMENT_ID, prestage.expectedAssignmentId);
        assertEqual('publish', publish.intent);
        assert(Object.hasOwn(publish, 'expectedAssignmentId'), 'the precondition is always sent');
        assertEqual(null, publish.expectedAssignmentId);
    });

    it('sends force only as true, and only with its reason', async () => {
        const fetchMock = makeRecordingFetch(() => makeBuildResponse('production', {}));
        const client = makeClient(fetchMock);

        await client.assignBuild('production', { ...PUBLISH, force: true, forceReason: 'Studio edit, already merged' });
        await client.assignBuild('production', { ...PRESTAGE, force: true, forceReason: 'First deploy' });
        await client.assignBuild('production', { ...PUBLISH, force: false });
        await client.assignBuild('production', PUBLISH);

        const [ forced, forcedPrestage, notForced, plain ] = fetchMock.calls.map(({ init }) => {
            return JSON.parse(init.body).data.attributes;
        });

        assertEqual(
            'intent,releaseId,expectedAssignmentId,reason,sourceRevision,codeFingerprint,force,forceReason',
            Object.keys(forced).join(','),
        );
        assertEqual(true, forced.force);
        assertEqual('Studio edit, already merged', forced.forceReason);

        assertEqual(
            'intent,releaseId,expectedAssignmentId,reason,sourceRevision,code,force,forceReason',
            Object.keys(forcedPrestage).join(','),
        );

        for (const attributes of [ notForced, plain ]) {
            assertEqual(
                'intent,releaseId,expectedAssignmentId,reason,sourceRevision,codeFingerprint',
                Object.keys(attributes).join(','),
            );
        }
    });

    it('never sends an actor, a creator, a summary, or anything else it was not asked for by name', async () => {
        const fetchMock = makeRecordingFetch(() => makeBuildResponse('production', {}));
        const client = makeClient(fetchMock);
        const extras = { actor: 'me', createdBy: 'me', summary: 'A summary', somethingNew: true };

        await client.assignBuild('production', { ...PUBLISH, ...extras });
        await client.assignBuild('production', { ...PRESTAGE, ...extras, code: { ...PRESTAGE.code, extra: true } });

        const [ publish, prestage ] = fetchMock.calls.map(({ init }) => JSON.parse(init.body).data.attributes);

        assertEqual(
            'intent,releaseId,expectedAssignmentId,reason,sourceRevision,codeFingerprint',
            Object.keys(publish).join(','),
        );
        assertEqual(
            'intent,releaseId,expectedAssignmentId,reason,sourceRevision,code',
            Object.keys(prestage).join(','),
        );
        assertEqual('revision,fingerprint', Object.keys(prestage.code).join(','));
    });

    it('rejects a write of the wrong shape before any request', async () => {
        const fetchMock = makeRecordingFetch();
        const client = makeClient(fetchMock);
        const without = (assignment, key) => {
            const { [key]: _removed, ...rest } = assignment;
            return rest;
        };

        const cases = [
            [ 'requires an intent', without(PUBLISH, 'intent') ],
            [ 'requires an intent', { ...PUBLISH, intent: 'rollback' } ],
            [ 'requires a releaseId', without(PUBLISH, 'releaseId') ],
            [ 'requires a releaseId', { ...PUBLISH, releaseId: '' } ],
            [ 'requires expectedAssignmentId', without(PUBLISH, 'expectedAssignmentId') ],
            [ 'requires expectedAssignmentId', { ...PUBLISH, expectedAssignmentId: '' } ],
            [ 'requires expectedAssignmentId', { ...PRESTAGE, expectedAssignmentId: undefined } ],
            [ 'requires a reason', { ...PUBLISH, reason: '' } ],
            [ 'requires a sourceRevision', without(PUBLISH, 'sourceRevision') ],
            [ 'requires a sourceRevision', without(PRESTAGE, 'sourceRevision') ],
            [ 'requires code: { revision, fingerprint } for a prestage', without(PRESTAGE, 'code') ],
            [ 'requires code: { revision, fingerprint } for a prestage', { ...PRESTAGE, code: { revision: COMMIT } } ],
            [ 'requires code: { revision, fingerprint } for a prestage', { ...PRESTAGE, code: { fingerprint: FINGERPRINT } } ],
            [ 'takes no codeFingerprint for a prestage', { ...PRESTAGE, codeFingerprint: FINGERPRINT } ],
            [ 'requires a codeFingerprint for a publish', without(PUBLISH, 'codeFingerprint') ],
            [ 'takes no code for a publish', { ...PUBLISH, code: PRESTAGE.code } ],
            [ 'requires a forceReason with force', { ...PUBLISH, force: true } ],
            [ 'requires a forceReason with force', { ...PUBLISH, force: true, forceReason: '' } ],
            [ 'takes a forceReason only with force', { ...PUBLISH, forceReason: 'Why' } ],
            [ 'takes a forceReason only with force', { ...PUBLISH, force: false, forceReason: 'Why' } ],
            [ 'force must be a boolean', { ...PUBLISH, force: 'true', forceReason: 'Why' } ],
            [ 'requires an intent', undefined ],
        ];

        for (const [ message, assignment ] of cases) {
            const caught = await catchAsyncError(() => client.assignBuild('build-id', assignment));

            assertEqual('AssertionError', caught?.name, message);
            assertMatches(`assignBuild() ${ message }`, caught.message);
        }

        const noBuild = await catchAsyncError(() => client.assignBuild('', PUBLISH));

        assertEqual('AssertionError', noBuild?.name);
        assertMatches('assignBuild() requires a build id', noBuild.message);
        assertEqual(0, fetchMock.calls.length);
    });

    it('attempts a build assignment exactly once', async () => {
        // A write that was applied, but whose answer was lost, fails its
        // precondition when sent again.
        const retryableFetch = makeRecordingFetch(() => makeResponse(503, {
            errors: [ { status: '503' } ],
        }));
        const retryableClient = makeClient(retryableFetch);

        const serverFailure = await catchAsyncError(() => retryableClient.assignBuild('production', PUBLISH));

        const limitedFetch = makeRecordingFetch(() => makeResponse(429, { errors: [] }));
        const limitedFailure = await catchAsyncError(() => makeClient(limitedFetch).assignBuild('production', PUBLISH));

        const networkFetch = makeRecordingFetch(() => {
            throw new Error('connection reset');
        });
        const networkClient = makeClient(networkFetch);

        const networkFailure = await catchAsyncError(() => networkClient.assignBuild('production', PRESTAGE));

        assertEqual(1, retryableFetch.calls.length);
        assertEqual(503, serverFailure.status);
        assertEqual(1, serverFailure.attempts);
        assertEqual(1, limitedFetch.calls.length);
        assertEqual(429, limitedFailure.status);
        assertEqual(1, networkFetch.calls.length);
        assertEqual(null, networkFailure.status);
        assertEqual(1, networkFailure.attempts);
        assertMatches('failed after 1 attempt: PUT', networkFailure.message);
    });
});

function makeClient(fetchImpl, options) {
    return new PublishingAPIClient({
        origin: ORIGIN,
        deployKey: DEPLOY_KEY,
        fetch: fetchImpl,
        wait: async () => {},
        random: () => 0,
        ...options,
    });
}

function makeRecordingFetch(responder = () => makeObjectResponse(200)) {
    const fetchMock = async (url, init) => {
        fetchMock.calls.push({ url, init });
        return await responder(url, init);
    };
    fetchMock.calls = [];
    return fetchMock;
}

function makeObjectResponse(status) {
    return makeResponse(status, {
        data: {
            type: 'Object',
            id: 'object-id',
            attributes: { size: 1 },
        },
    });
}

function makeBuildResponse(buildId, attributes) {
    return makeResponse(200, { data: { type: 'Build', id: buildId, attributes } });
}

function makeHtmlResponse(status) {
    return {
        ok: false,
        status,
        headers: { get: () => null },
        async text() {
            return '<!DOCTYPE html>\n<html><head><title>Page not found</title></head></html>';
        },
    };
}

function makeResponse(status, document, headers) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: {
            get(name) {
                return headers?.[name.toLowerCase()] ?? null;
            },
        },
        async text() {
            return JSON.stringify(document);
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
