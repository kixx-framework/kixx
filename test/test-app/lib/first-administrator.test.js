import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';

import { createFirstAdministrator } from '../../../test-app/lib/first-administrator.js';
import { createFakeClock, createFakeFetch } from './process-fakes.js';


// Made up. Nothing accepts them.
const BOOTSTRAP_TOKEN = 'made-up-bootstrap-token';
const PASSWORD = 'made-up-password';

const ENDPOINT = 'http://localhost:2026/admin-api/v1/users/invite';


describe('test-app/lib/first-administrator.js', ({ describe, it }) => {

    it('posts the account to the accept-invite endpoint, with the bootstrap token as the bearer', async () => {
        const { error, calls } = await create(() => answer(201, { data: { type: 'AdminUser', id: 'user-1' } }));

        assertEqual(null, error);
        assertEqual(1, calls.length);

        const [ { url, init } ] = calls;

        assertEqual(ENDPOINT, url);
        assertEqual('POST', init.method);
        assertEqual(`Bearer ${ BOOTSTRAP_TOKEN }`, init.headers.authorization);
        assertEqual('application/vnd.api+json', init.headers['content-type']);
        assertEqual(
            JSON.stringify({
                data: { type: 'AdminUser', attributes: { emailAddress: 'first@example.com', password: PASSWORD } },
            }),
            init.body,
        );
    });

    it('follows no redirect, so the token goes to the test app alone', async () => {
        const { error, calls } = await create(() => answer(307, null));

        assertFailed(error);
        assertMatches('answered 307', error.message);
        assertEqual('manual', calls[0].init.redirect);
    });

    describe('a request that fails', ({ it }) => {
        it('names the status and the error code of a refused token', async () => {
            const { error } = await create(() => answer(403, {
                errors: [ { code: 'InvalidInvite', detail: 'This invite link is invalid, expired, or already used.' } ],
            }));

            assertFailed(error);
            assertEqual('POST /admin-api/v1/users/invite answered 403 (InvalidInvite)', error.message);
        });

        it('repeats nothing else the server answers', async () => {
            const echoes = [
                answer(422, { errors: [ { code: `Bad ${ PASSWORD }`, detail: `${ BOOTSTRAP_TOKEN } ${ PASSWORD }` } ] }),
                answer(500, { errors: [ { detail: BOOTSTRAP_TOKEN } ] }),
                new Response(`${ BOOTSTRAP_TOKEN } ${ PASSWORD }`, { status: 502 }),
            ];

            for (const response of echoes) {
                const { error } = await create(() => response);

                assertFailed(error);
                assertEqual(`POST /admin-api/v1/users/invite answered ${ response.status }`, error.message);
            }
        });

        it('says so when there is no answer, without the cause', async () => {
            const { error } = await create(() => {
                throw new Error(`${ BOOTSTRAP_TOKEN } ${ PASSWORD }`);
            });

            assertFailed(error);
            assertEqual('The request failed: POST /admin-api/v1/users/invite', error.message);
        });

        it('gives up on a server that never answers', async () => {
            const clock = createFakeClock();
            const startedAt = clock.now();

            const error = await catchAsyncError(() => createFirstAdministrator({
                ...makeOptions(),
                clock,
                fetch: (_url, { signal }) => new Promise((_resolve, reject) => {
                    signal.addEventListener('abort', () => reject(new Error('aborted')));
                }),
            }));

            assertFailed(error);
            assertEqual(10000, clock.now() - startedAt);
        });
    });

    it('refuses a missing option, and shows no value', async () => {
        for (const name of [ 'fetch', 'baseUrl', 'bootstrapToken', 'emailAddress', 'password' ]) {
            const error = await catchAsyncError(() => createFirstAdministrator({ ...makeOptions(), [name]: undefined }));

            assertEqual('AssertionError', error?.name);
            assertMatches(name, error.message);
            assertHoldsNoSecret(error);
        }
    });
});


function makeOptions() {
    return {
        fetch: createFakeFetch(() => undefined),
        clock: createFakeClock(),
        baseUrl: 'http://localhost:2026/',
        bootstrapToken: BOOTSTRAP_TOKEN,
        emailAddress: 'first@example.com',
        password: PASSWORD,
    };
}

async function create(respond) {
    const fakeFetch = createFakeFetch(respond);
    const error = await catchAsyncError(() => createFirstAdministrator({ ...makeOptions(), fetch: fakeFetch }));

    return { error, calls: fakeFetch.calls };
}

function answer(status, body) {
    return new Response(JSON.stringify(body), { status });
}

function assertFailed(error) {
    assertEqual('OperationalError', error?.name);
    assertEqual('FirstAdministratorNotCreated', error.code);
    assertHoldsNoSecret(error);
}

// Every property, hidden ones and the stack among them.
function assertHoldsNoSecret(error) {
    const text = Object.getOwnPropertyNames(error).map((name) => String(error[name])).join('\n');

    assert(text.length > 0);
    assertFalsy(text.includes(BOOTSTRAP_TOKEN), 'the error holds the bootstrap token');
    assertFalsy(text.includes(PASSWORD), 'the error holds the password');
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
