import { describe } from 'kixx-test';
import {
    assert,
    assertEqual,
    assertMatches,
    assertNotMatches,
    assertUndefined,
} from '../../../lib/vendor/kixx-assert/mod.js';

import AdminAPIClient from '../../../lib/admin/admin-api-client.js';

const ORIGIN = 'https://admin.example.test';
// Made up. No message or error may ever hold it.
const DEPLOY_KEY = 'not-a-real-deploy-key-sentinel-0123456789';
const INVITE_TOKEN = 'invite-secret-value';
const JSON_API_CONTENT_TYPE = 'application/vnd.api+json';


describe('admin/admin-api-client', ({ it }) => {

    it('lists migrations with the deploy key and returns each record', async () => {
        const fetchMock = makeRecordingFetch(() => makeResponse(200, {
            data: [
                {
                    type: 'Migration',
                    id: '2026-07-17-example-noop',
                    attributes: { owner: 'app', description: 'Example', status: 'pending' },
                },
            ],
        }));
        const client = makeClient(fetchMock);

        const migrations = await client.listMigrations();

        assertEqual(1, migrations.length);
        assertEqual('2026-07-17-example-noop', migrations[0].id);
        assertEqual('pending', migrations[0].status);
        assertEqual('app', migrations[0].owner);
        assertEqual(`${ ORIGIN }/admin-api/v1/migrations`, fetchMock.calls[0].url.href);
        assertEqual('GET', fetchMock.calls[0].init.method);
        assertEqual(`Bearer ${ DEPLOY_KEY }`, fetchMock.calls[0].init.headers.authorization);
        assertUndefined(fetchMock.calls[0].init.body);
    });

    it('refuses a migrations call on a client made without a deploy key, before any request', async () => {
        const fetchMock = makeRecordingFetch();
        const client = new AdminAPIClient({ origin: ORIGIN, fetch: fetchMock });

        const listed = await catchAsyncError(() => client.listMigrations());
        const ran = await catchAsyncError(() => client.runMigration('x', {}));

        assertEqual('AssertionError', listed?.name);
        assertEqual('AssertionError', ran?.name);
        assertEqual(0, fetchMock.calls.length);
    });

    it('lists a page of jobs, sending only supplied filters, and returns the cursor (CLI-5)', async () => {
        const job = { type: 'Job', id: 'a', attributes: { name: 'x', status: 'failed' } };
        const fetchMock = makeRecordingFetch(() => makeResponse(200, { data: [ job ], meta: { cursor: 'c-2' } }));
        const client = makeClient(fetchMock);

        const page = await client.listJobs({ status: 'failed', name: 'a&b=c d', limit: undefined });
        await client.listJobs();

        assertEqual(JSON.stringify({ jobs: [ { id: 'a', name: 'x', status: 'failed' } ], cursor: 'c-2' }), JSON.stringify(page));
        assertEqual(`${ ORIGIN }/admin-api/v1/jobs?status=failed&name=a%26b%3Dc+d`, fetchMock.calls[0].url.href);
        assertEqual('a&b=c d', fetchMock.calls[0].url.searchParams.get('name'));
        assertEqual(`${ ORIGIN }/admin-api/v1/jobs`, fetchMock.calls[1].url.href);
    });

    it('has a null cursor when the answer names none', async () => {
        for (const meta of [ undefined, {}, { cursor: null } ]) {
            const client = makeClient(makeRecordingFetch(() => makeResponse(200, { data: [], meta })));

            assertEqual(null, (await client.listJobs()).cursor);
        }
    });

    it('reads one job, and lists the schedules, with the deploy key (CLI-5)', async () => {
        const fetchMock = makeRecordingFetch((url) => {
            const data = { type: 'x', id: 'a', attributes: { status: 'failed' } };
            return makeResponse(200, { data: url.pathname.endsWith('/schedules') ? [ data ] : data });
        });
        const client = makeClient(fetchMock);

        assertEqual('failed', (await client.getJob('a/b')).status);
        assertEqual('a', (await client.listJobSchedules())[0].id);
        assertEqual(`${ ORIGIN }/admin-api/v1/jobs/a%2Fb`, fetchMock.calls[0].url.href);
        assertEqual(`${ ORIGIN }/admin-api/v1/jobs/schedules`, fetchMock.calls[1].url.href);
        assertEqual(`Bearer ${ DEPLOY_KEY }`, fetchMock.calls[1].init.headers.authorization);
    });

    it('sends a job retry once after a 5xx or a network failure (CLI-5)', async () => {
        const failures = [ () => makeResponse(500, {}), () => makeResponse(503, {}), () => Promise.reject(new TypeError('no answer')) ];

        for (const fail of failures) {
            const fetchMock = makeRecordingFetch(fail);
            const error = await catchAsyncError(() => makeClient(fetchMock).retryJob('a'));

            assertEqual('AdminApiError', error?.name);
            assertEqual(1, fetchMock.calls.length);
            assertEqual('POST', fetchMock.calls[0].init.method);
            assertEqual(`${ ORIGIN }/admin-api/v1/jobs/a/retry`, fetchMock.calls[0].url.href);
        }
    });

    it('redacts a deploy key the server sends back in a success', async () => {
        const client = makeClient(makeRecordingFetch(() => makeResponse(200, {
            data: { id: 'a', attributes: { payload: { note: `key ${ DEPLOY_KEY }` } } },
        })));

        assertEqual('key [redacted]', (await client.getJob('a')).payload.note);
    });

    // CLI-5, DATA-3
    it('uploads media as raw bytes with the deploy key, and says whether it was created', async () => {
        const attributes = { path: '/media/abc.png', contentType: 'image/png', size: 3 };
        const statuses = [ 201, 200 ];
        const fetchMock = makeRecordingFetch(() => makeResponse(statuses.shift(), {
            data: { type: 'Media', id: 'abc.png', attributes },
        }));
        const client = makeClient(fetchMock);
        const bytes = new Uint8Array([ 1, 2, 3 ]);

        const first = await client.uploadMedia(bytes);
        const second = await client.uploadMedia(bytes);

        const { url, init } = fetchMock.calls[0];

        assertEqual(JSON.stringify({ id: 'abc.png', ...attributes, created: true }), JSON.stringify(first));
        assertEqual(false, second.created);
        assertEqual(`${ ORIGIN }/admin-api/v1/media`, url.href);
        assertEqual('POST', init.method);
        assertEqual(`Bearer ${ DEPLOY_KEY }`, init.headers.authorization);
        assertEqual('application/octet-stream', init.headers['content-type']);
        assert(init.body === bytes, 'the bytes as given');
    });

    it('retries an upload on a network failure, a 5xx, and a 429, because it is idempotent', async () => {
        const answers = [
            () => {
                throw new Error('connection reset');
            },
            () => makeResponse(500, { errors: [ { code: 'INTERNAL_SERVER_ERROR' } ] }),
            () => makeResponse(429, { errors: [ { code: 'RateLimited' } ] }),
            () => makeResponse(201, { data: { id: 'abc.png', attributes: {} } }),
        ];
        const fetchMock = makeRecordingFetch(() => answers.shift()());

        await makeClient(fetchMock).uploadMedia(new Uint8Array(1));

        assertEqual(4, fetchMock.calls.length);
    });

    it('never retries an upload the site refused', async () => {
        for (const [ status, code ] of [ [ 415, 'MediaTypeNotAllowed' ], [ 429, 'TooManyFailedAttempts' ] ]) {
            const fetchMock = makeRecordingFetch(() => makeResponse(status, { errors: [ { code, detail: 'No.' } ] }));

            // eslint-disable-next-line no-await-in-loop
            const caught = await catchAsyncError(() => makeClient(fetchMock).uploadMedia(new Uint8Array(1)));

            assertEqual(1, fetchMock.calls.length);
            assertEqual(status, caught.status);
            assertEqual(code, caught.apiCode);
        }
    });

    it('refuses a blank deploy key', () => {
        let caught = null;
        try {
            new AdminAPIClient({ origin: ORIGIN, deployKey: '', fetch: async () => {} });
        } catch (error) {
            caught = error;
        }
        assertEqual('AssertionError', caught?.name);
    });

    it('runs a migration batch sending only supplied attributes', async () => {
        const fetchMock = makeRecordingFetch(() => makeResponse(200, {
            data: {
                type: 'MigrationRun',
                id: 'example-noop',
                attributes: {
                    done: true, cursor: null, stats: { scanned: 0 }, status: 'applied', dryRun: false,
                },
            },
        }));
        const client = makeClient(fetchMock);

        const result = await client.runMigration('example-noop', { dryRun: true });

        assertEqual(true, result.done);
        assertEqual('applied', result.status);

        const { url, init } = fetchMock.calls[0];
        assertEqual(`${ ORIGIN }/admin-api/v1/migrations/example-noop/run`, url.href);
        assertEqual('POST', init.method);
        assertEqual(`Bearer ${ DEPLOY_KEY }`, init.headers.authorization);
        assertEqual(JSON_API_CONTENT_TYPE, init.headers['content-type']);

        const resource = JSON.parse(init.body).data;
        assertEqual('MigrationRun', resource.type);
        assertEqual(true, resource.attributes.dryRun);
        assertUndefined(resource.attributes.force);
        assertUndefined(resource.attributes.cursor);
    });

    it('sends force and cursor attributes when supplied', async () => {
        const fetchMock = makeRecordingFetch(() => makeResponse(200, {
            data: { type: 'MigrationRun', id: 'x', attributes: {} },
        }));
        const client = makeClient(fetchMock);

        await client.runMigration('x', { force: true });
        await client.runMigration('x', { dryRun: true, cursor: 'c-1' });

        assertEqual(true, JSON.parse(fetchMock.calls[0].init.body).data.attributes.force);
        assertEqual('c-1', JSON.parse(fetchMock.calls[1].init.body).data.attributes.cursor);
    });

    it('URL-encodes the migration id in the request path', async () => {
        const fetchMock = makeRecordingFetch(() => makeResponse(200, {
            data: { type: 'MigrationRun', id: 'a/b', attributes: {} },
        }));
        const client = makeClient(fetchMock);

        await client.runMigration('a/b', {});

        assertEqual('/admin-api/v1/migrations/a%2Fb/run', fetchMock.calls[0].url.pathname);
    });

    it('rejects a call passing both dryRun and force before issuing a request', async () => {
        const fetchMock = makeRecordingFetch();
        const client = makeClient(fetchMock);

        const caught = await catchAsyncError(() => {
            return client.runMigration('example-noop', { dryRun: true, force: true });
        });

        assert(caught, 'expected an error to be thrown');
        assertEqual(0, fetchMock.calls.length);
    });

    it('accepts an invite with the invite token, on a client with no deploy key', async () => {
        const fetchMock = makeRecordingFetch(() => makeResponse(201, {
            data: {
                type: 'AdminUser',
                id: 'admin-id',
                attributes: {
                    emailAddress: 'new-admin@example.test',
                    userCreationDate: '2026-08-27T12:00:00.000Z',
                },
            },
        }));
        const client = new AdminAPIClient({ origin: ORIGIN, fetch: fetchMock });

        const account = await client.acceptInvite(INVITE_TOKEN, {
            emailAddress: 'new-admin@example.test',
            password: 'twelve-chars',
        });

        assertEqual('admin-id', account.adminUserId);
        assertEqual('new-admin@example.test', account.emailAddress);
        assertEqual('2026-08-27T12:00:00.000Z', account.userCreationDate);

        const { url, init } = fetchMock.calls[0];
        assertEqual(`${ ORIGIN }/admin-api/v1/users/invite`, url.href);
        assertEqual('POST', init.method);
        assertEqual(`Bearer ${ INVITE_TOKEN }`, init.headers.authorization);
        assertEqual(JSON_API_CONTENT_TYPE, init.headers['content-type']);

        const resource = JSON.parse(init.body).data;
        assertEqual('AdminUser', resource.type);
        assertEqual('new-admin@example.test', resource.attributes.emailAddress);
        assertEqual('twelve-chars', resource.attributes.password);
    });

    it('maps each protocol error code to its own error class', async () => {
        const cases = [
            [ 409, 'MigrationAlreadyAppliedError', 'MigrationAlreadyAppliedError' ],
            [ 409, 'MigrationCursorConflictError', 'MigrationCursorConflictError' ],
            [ 409, 'MigrationConcurrencyError', 'MigrationConcurrencyError' ],
            [ 403, 'InvalidInvite', 'InvalidInviteError' ],
            [ 409, 'NewUserConflictError', 'NewUserConflictError' ],
            [ 409, 'InviteSpentInEmailRace', 'InviteSpentInEmailRaceError' ],
            [ 422, 'VALIDATION_ERROR', 'AdminApiError' ],
        ];

        for (const [ status, code, expectedName ] of cases) {
            const client = makeClient(async () => makeResponse(status, {
                errors: [ { status: String(status), code, detail: 'failed' } ],
            }));

            // eslint-disable-next-line no-await-in-loop
            const caught = await catchAsyncError(() => client.listMigrations());

            assert(caught, `expected an error to be thrown for code ${ code }`);
            assertEqual(expectedName, caught.name);
            assertEqual(status, caught.status);
            assertMatches(code, caught.message);
        }
    });

    it('retries a read request on 429 and on 5xx, and eventually raises', async () => {
        let callCount = 0;
        const client = makeClient(async () => {
            callCount += 1;
            return makeResponse(503, { errors: [] });
        });

        const caught = await catchAsyncError(() => client.listMigrations());

        assertEqual(4, callCount);
        assertEqual(503, caught.status);
        assertEqual(4, caught.attempts);
    });

    it('retries a write request on 429 but not on 5xx', async () => {
        let callCount = 0;
        const client = makeClient(async () => {
            callCount += 1;
            return makeResponse(503, { errors: [] });
        });

        const caught = await catchAsyncError(() => client.runMigration('example-noop', {}));

        assertEqual(1, callCount);
        assertEqual(503, caught.status);
    });

    it('retries a write request on 429 up to the attempt limit', async () => {
        let callCount = 0;
        const client = makeClient(async () => {
            callCount += 1;
            return makeResponse(429, { errors: [] });
        });

        const caught = await catchAsyncError(() => client.runMigration('example-noop', {}));

        assertEqual(4, callCount);
        assertEqual(429, caught.status);
    });

    it('retries read network failures and surfaces write network failures immediately', async () => {
        let readCalls = 0;
        const readClient = makeClient(async () => {
            readCalls += 1;
            throw new Error('network down');
        });
        await catchAsyncError(() => readClient.listMigrations());
        assertEqual(4, readCalls);

        let writeCalls = 0;
        const writeClient = makeClient(async () => {
            writeCalls += 1;
            throw new Error('network down');
        });
        const caught = await catchAsyncError(() => writeClient.runMigration('example-noop', {}));
        assertEqual(1, writeCalls);
        assertEqual('AdminApiError', caught.name);
        assertEqual(null, caught.status);
    });

    it('redacts the deploy key from error messages and error objects', async () => {
        const client = makeClient(async () => makeResponse(422, {
            errors: [
                {
                    status: '422',
                    code: 'VALIDATION_ERROR',
                    detail: `Rejected Bearer ${ DEPLOY_KEY }`,
                    source: { header: DEPLOY_KEY },
                },
            ],
        }));

        const caught = await catchAsyncError(() => client.listMigrations());

        assertNotMatches(DEPLOY_KEY, caught.message);
        assertNotMatches(DEPLOY_KEY, JSON.stringify(caught.errors));
        assertMatches('[redacted]', caught.message);
    });

    it('sends the invite token, not the deploy key, to accept an invite', async () => {
        const fetchMock = makeRecordingFetch(() => makeResponse(201, {
            data: { type: 'AdminUser', id: 'admin-id', attributes: {} },
        }));
        const client = makeClient(fetchMock);

        await client.acceptInvite(INVITE_TOKEN, { emailAddress: 'a@example.test', password: 'twelve-chars' });

        assertEqual(`Bearer ${ INVITE_TOKEN }`, fetchMock.calls[0].init.headers.authorization);
    });

    it('waits the Retry-After of a 429 before trying again', async () => {
        const waits = [];
        let callCount = 0;
        const client = makeClient(async () => {
            callCount += 1;
            if (callCount === 1) {
                return makeResponse(429, { errors: [] }, { 'retry-after': '2' });
            }
            return makeResponse(200, {
                data: { type: 'MigrationRun', id: 'x', attributes: { done: true } },
            });
        }, { wait: async (ms) => waits.push(ms) });

        const result = await client.runMigration('x', {});

        assertEqual(true, result.done);
        assertEqual(2, callCount);
        assertEqual(1, waits.length);
        assert(waits[0] >= 2000, `waited ${ waits[0] } ms`);
    });

    it('never retries a 429 for too many wrong deploy keys, and keeps its wait', async () => {
        let callCount = 0;
        const client = makeClient(async () => {
            callCount += 1;
            return makeResponse(429, {
                errors: [ { status: '429', code: 'TooManyFailedAttempts', detail: 'Too many' } ],
            }, { 'retry-after': '90' });
        });

        const caught = await catchAsyncError(() => client.listMigrations());

        assertEqual(1, callCount);
        assertEqual(429, caught.status);
        assertEqual('TooManyFailedAttempts', caught.apiCode);
        assertEqual(90, caught.retryAfterSeconds);
    });

    it('redacts an echoed invite token and new password from an accept-invite failure', async () => {
        const newPassword = 'new-admin-password';
        const client = new AdminAPIClient({
            origin: ORIGIN,
            fetch: async () => makeResponse(403, {
                errors: [
                    { status: '403', code: 'InvalidInvite', detail: `Rejected ${ INVITE_TOKEN } ${ newPassword }` },
                ],
            }),
        });

        const caught = await catchAsyncError(() => {
            return client.acceptInvite(INVITE_TOKEN, {
                emailAddress: 'new-admin@example.test',
                password: newPassword,
            });
        });

        assertEqual('InvalidInviteError', caught.name);
        assertNotMatches(INVITE_TOKEN, caught.message);
        assertNotMatches(newPassword, caught.message);
        assertNotMatches(INVITE_TOKEN, JSON.stringify(caught.errors));
        assertNotMatches(newPassword, JSON.stringify(caught.errors));
    });

    it('redacts secrets echoed in a non-JSON error body', async () => {
        const client = makeClient(async () => ({
            ok: false,
            status: 500,
            async text() {
                return `upstream failure for ${ DEPLOY_KEY }`;
            },
        }));

        const caught = await catchAsyncError(() => client.runMigration('x', {}));

        assertNotMatches(DEPLOY_KEY, caught.message);
    });

    it('produces an AdminApiError instead of a runtime error for a malformed response', async () => {
        const client = makeClient(async () => ({
            ok: true,
            status: 200,
            async text() {
                return 'not json';
            },
        }));

        const caught = await catchAsyncError(() => client.listMigrations());

        assert(caught, 'expected an error to be thrown');
        assertEqual('AdminApiError', caught.name);
    });
});

function makeClient(fetchImpl, options) {
    return new AdminAPIClient({
        origin: ORIGIN,
        deployKey: DEPLOY_KEY,
        fetch: fetchImpl,
        wait: async () => {},
        random: () => 0,
        ...options,
    });
}

function makeRecordingFetch(responder = () => makeResponse(200, { data: {} })) {
    const fetchMock = async (url, init) => {
        fetchMock.calls.push({ url, init });
        return await responder(url, init);
    };
    fetchMock.calls = [];
    return fetchMock;
}

function makeResponse(status, document, headers = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(headers),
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
