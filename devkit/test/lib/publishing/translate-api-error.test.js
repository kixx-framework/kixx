import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';

import { getExitCodeForError } from '../../../lib/exit-codes.js';
import PublishingAPIClient from '../../../lib/publishing/publishing-api-client.js';
import PublishingApiError from '../../../lib/publishing/publishing-api-error.js';
import translateApiError from '../../../lib/publishing/translate-api-error.js';
import UsageError from '../../../lib/usage-error.js';


const ORIGIN = 'https://staging.example.com';
const DEPLOY_KEY = `kxdk_${ 'cd34'.repeat(16) }`;
const DISCOVERY_URL = `${ ORIGIN }/publishing-api/v1/`;
const BUILD_URL = `${ ORIGIN }/publishing-api/v1/builds/build-7`;

const CONTEXT = Object.freeze({
    environment: 'staging',
    origin: ORIGIN,
    buildId: 'build-7',
    deployKeySource: 'environment-variable',
});

// A transport error as the client throws it.
function makeApiError(status, code, options) {
    const { method = 'PUT', url = BUILD_URL, retryAfterSeconds, attempts = 1 } = options ?? {};

    return new PublishingApiError(`Publishing API returned HTTP ${ status } from ${ method } ${ url }`, {
        status,
        errors: code ? [ { status: String(status), code, detail: `The server said ${ code }.` } ] : [],
        method,
        url,
        attempts,
        retryAfterSeconds,
    });
}


describe('publishing/translate-api-error', ({ it }) => {

    it('returns anything that is not a transport error as it is', () => {
        const usage = new UsageError('No.');
        const defect = new TypeError('undefined is not a function');

        assertEqual(usage, translateApiError(usage, CONTEXT));
        assertEqual(defect, translateApiError(defect, CONTEXT));
        assertEqual(undefined, translateApiError(undefined, CONTEXT));
    });

    it('turns a network failure into ServerUnreachableError', () => {
        const error = makeApiError(null, null, { method: 'GET', url: DISCOVERY_URL, attempts: 4 });
        const refusal = translateApiError(error, CONTEXT);

        assertEqual('ServerUnreachableError', refusal.name);
        assertEqual('ServerUnreachableError', refusal.code);
        assertEqual(2, getExitCodeForError(refusal));
        assertEqual(error, refusal.cause);
        assertEqual(
            'Could not reach the "staging" environment at https://staging.example.com. Check that the app is '
            + 'running, and that app.environments.staging.origin in .kixx/config.json is its site origin.',
            refusal.message,
        );
        assert(!Object.hasOwn(refusal, 'data'), 'no data');
    });

    it('turns a network failure on a build write into ServerUnreachableError too', () => {
        const refusal = translateApiError(makeApiError(null, null), CONTEXT);

        assertEqual('ServerUnreachableError', refusal.name);
        assertMatches('Could not reach the "staging" environment at https://staging.example.com.', refusal.message);
    });

    it('turns a 404 from discovery into ServerUnreachableError: no Publishing API is there', () => {
        for (const code of [ null, 'NOT_FOUND_ERROR' ]) {
            const error = makeApiError(404, code, { method: 'GET', url: DISCOVERY_URL });
            const refusal = translateApiError(error, CONTEXT);

            assertEqual('ServerUnreachableError', refusal.name);
            assertEqual(2, getExitCodeForError(refusal));
            assertEqual(error, refusal.cause);
            assertEqual(
                'No Publishing API answered at https://staging.example.com, the site origin of the "staging" '
                + 'environment. Check that the app running there is a Kixx app, and that '
                + 'app.environments.staging.origin in .kixx/config.json is its site origin.',
                refusal.message,
            );
        }
    });

    it('turns a 401 into DeployKeyRejectedError, and names where the key was read from', () => {
        const error = makeApiError(401, 'DeployKeyRequired', { method: 'GET', url: DISCOVERY_URL });

        const fromVariable = translateApiError(error, CONTEXT);
        const fromFile = translateApiError(error, { ...CONTEXT, deployKeySource: 'secrets-file' });
        const unknown = translateApiError(error, { ...CONTEXT, deployKeySource: undefined });

        for (const refusal of [ fromVariable, fromFile, unknown ]) {
            assertEqual('DeployKeyRejectedError', refusal.name);
            assertEqual('DeployKeyRejectedError', refusal.code);
            assertEqual(2, getExitCodeForError(refusal));
            assertEqual(error, refusal.cause);
        }

        assertEqual(
            'The "staging" environment at https://staging.example.com refused the deploy key. The key was read '
            + 'from the KIXX_DEPLOY_KEY environment variable. The server\'s DEPLOY_KEY_HASH must be the hash of '
            + 'this key.',
            fromVariable.message,
        );
        assertMatches(
            'The key was read from app.environments.staging.deployKey in .kixx/secrets.json (your project\'s, or '
            + 'the one in your home directory).',
            fromFile.message,
        );
        assertEqual(
            'The "staging" environment at https://staging.example.com refused the deploy key. The server\'s '
            + 'DEPLOY_KEY_HASH must be the hash of this key.',
            unknown.message,
        );
    });

    it('turns a 429 TooManyFailedAttempts into a plain UsageError that gives the wait', () => {
        const waits = [
            [ 540, 'about 9 minutes' ],
            [ 121, 'about 3 minutes' ],
            [ 119, '119 seconds' ],
            [ 1, '1 second' ],
            [ 0, '0 seconds' ],
            [ null, 'a few minutes' ],
            [ undefined, 'a few minutes' ],
        ];

        for (const [ retryAfterSeconds, wait ] of waits) {
            const error = makeApiError(429, 'TooManyFailedAttempts', { method: 'GET', url: DISCOVERY_URL, retryAfterSeconds });
            const refusal = translateApiError(error, CONTEXT);

            // No class of its own: a script has nothing to do but stop.
            assertEqual(UsageError, refusal.constructor);
            assertEqual('UsageError', refusal.code);
            assertEqual(2, getExitCodeForError(refusal));
            assertEqual(error, refusal.cause);
            assertEqual(
                'The "staging" environment at https://staging.example.com is refusing requests from this address, '
                + 'because too many had a wrong deploy key. Fix the key first. The key was read from the '
                + 'KIXX_DEPLOY_KEY environment variable. The server\'s DEPLOY_KEY_HASH must be the hash of this key. '
                + `Then wait ${ wait } and try again.`,
                refusal.message,
            );
        }
    });

    it('turns a 503 that outlasted the retries into ServerOverloadedError', () => {
        for (const options of [ { method: 'PUT', url: `${ ORIGIN }/publishing-api/v1/objects/abc`, attempts: 4 }, undefined ]) {
            const error = makeApiError(503, 'ContentStoreOverloaded', options);
            const refusal = translateApiError(error, CONTEXT);

            assertEqual('ServerOverloadedError', refusal.name);
            assertEqual('ServerOverloadedError', refusal.code);
            assertEqual(2, getExitCodeForError(refusal));
            assertEqual(error, refusal.cause);
            assertEqual(
                'The "staging" environment at https://staging.example.com is overloaded and did not take the request. '
                + 'Try again later.',
                refusal.message,
            );
        }
    });

    it('turns each refusal of the publish gate into its row of the exit-code table', () => {
        const rows = [
            [
                404, 'BuildNotFound', 'BuildNotFoundError', 'BuildNotFound', 21,
                'Build "build-7" has no Release assigned yet in the "staging" environment at https://staging.example.com.',
            ],
            [
                409, 'BuildCodeUnknown', 'BuildCodeUnknownError', 'BuildCodeUnknown', 19,
                'Build "build-7" has no code recorded in the "staging" environment at https://staging.example.com, '
                + 'so the server can\'t tell whether this commit\'s code is the code it runs.',
            ],
            [
                409, 'CodeFingerprintMismatch', 'CodeFingerprintMismatchError', 'CodeFingerprintMismatch', 18,
                'The commit\'s code differs from the code of build "build-7" in the "staging" environment at '
                + 'https://staging.example.com.',
            ],
            [
                409, 'BuildCodeMismatch', 'BuildCodeMismatchError', 'BuildCodeMismatch', 20,
                'Build "build-7" already names other code in the "staging" environment at https://staging.example.com.',
            ],
        ];

        for (const [ status, apiCode, name, code, exitCode, message ] of rows) {
            const error = makeApiError(status, apiCode);
            const refusal = translateApiError(error, CONTEXT);

            assertEqual(name, refusal.name);
            assertEqual(code, refusal.code);
            assertEqual(exitCode, getExitCodeForError(refusal));
            assertEqual(error, refusal.cause);
            assertEqual(message, refusal.message);
            assertEqual('{"buildId":"build-7"}', JSON.stringify(refusal.data));
        }
    });

    it('turns a 400 InvalidBuildId into a plain UsageError that names the build id', () => {
        const error = makeApiError(400, 'InvalidBuildId');
        const translated = translateApiError(error, CONTEXT);

        assert(translated instanceof UsageError);
        assertEqual('UsageError', translated.name);
        assertEqual(2, getExitCodeForError(translated));
        assertEqual(error, translated.cause);
        assertMatches('refused build "build-7"', translated.message);
        assertMatches('letters, digits, "_", ".", and "-"', translated.message);
        assertMatches('"staging" environment at https://staging.example.com', translated.message);
    });

    it('turns a 404 BuildNotFound from the Activations list into BuildNotFound too', () => {
        const error = makeApiError(404, 'BuildNotFound', { method: 'GET', url: `${ BUILD_URL }/activations?limit=20` });

        assertEqual(21, getExitCodeForError(translateApiError(error, CONTEXT)));
    });

    it('turns a 412 into BuildPointerConflictError, whatever its code', () => {
        for (const code of [ 'BuildPointerConflict', null ]) {
            const error = makeApiError(412, code);
            const refusal = translateApiError(error, CONTEXT);

            assertEqual('BuildPointerConflictError', refusal.name);
            assertEqual('BuildPointerConflictError', refusal.code);
            assertEqual(2, getExitCodeForError(refusal));
            assertEqual(error, refusal.cause);
            assertEqual(
                'Someone else changed the Release of build "build-7" in the "staging" environment at '
                + 'https://staging.example.com while this command ran. Nothing was assigned. Run the same command '
                + 'again.',
                refusal.message,
            );
            assertEqual('{"buildId":"build-7"}', JSON.stringify(refusal.data));
        }
    });

    it('says "the build", and carries no data, when it was given no build id', () => {
        const { buildId: _buildId, ...context } = CONTEXT;

        const notFound = translateApiError(makeApiError(404, 'BuildNotFound'), context);
        const mismatch = translateApiError(makeApiError(409, 'CodeFingerprintMismatch'), context);
        const conflict = translateApiError(makeApiError(412, 'BuildPointerConflict'), context);

        assertMatches(/^The build has no Release assigned yet in the "staging" environment/, notFound.message);
        assertMatches('differs from the code of the build in the "staging" environment', mismatch.message);
        assertMatches('changed the Release of the build in the "staging" environment', conflict.message);

        for (const refusal of [ notFound, mismatch, conflict ]) {
            assert(!Object.hasOwn(refusal, 'data'), 'no data');
        }
    });

    it('leaves every other answer a defect: the same error, which exits 1', () => {
        const answers = [
            [ 422, 'InvalidBuildAssignment' ],
            [ 422, 'InvalidProvenance' ],
            [ 404, 'ReleaseNotFound' ],
            // No Publishing API route answers this, and it is not discovery.
            [ 404, null ],
            [ 404, 'NOT_FOUND_ERROR' ],
            [ 409, 'JsonApiResourceTypeMismatch' ],
            [ 409, null ],
            [ 428, 'PreconditionRequired' ],
            [ 429, 'TOO_MANY_REQUESTS_ERROR' ],
            [ 429, null ],
            [ 400, 'InvalidCursor' ],
            [ 400, null ],
            [ 422, 'InvalidBuildId' ],
            [ 400, 'BuildNotFound' ],
            [ 403, null ],
            [ 500, null ],
            [ 502, null ],
            [ 200, null ],
        ];

        for (const [ status, code ] of answers) {
            const error = makeApiError(status, code);
            const translated = translateApiError(error, CONTEXT);

            assertEqual(error, translated, `${ status } ${ code }`);
            assertEqual('PublishingApiError', translated.name);
            assertEqual(1, getExitCodeForError(translated));
        }
    });

    it('takes a 404 for discovery only from a GET of the API\'s root', () => {
        const notDiscovery = [
            { method: 'GET', url: `${ ORIGIN }/publishing-api/v1/releases` },
            { method: 'GET', url: `${ ORIGIN }/publishing-api/v1/builds/build-7` },
            { method: 'POST', url: DISCOVERY_URL },
            { method: 'GET', url: 'not a url' },
            { method: 'GET', url: undefined },
        ];

        for (const options of notDiscovery) {
            const error = makeApiError(404, null, options);

            assertEqual(error, translateApiError(error, CONTEXT));
        }
    });

    it('never holds the deploy key, even when the server echoes it', async () => {
        const answers = [
            [ 401, 'DeployKeyRequired' ],
            [ 429, 'TooManyFailedAttempts' ],
            [ 404, 'BuildNotFound' ],
            [ 409, 'CodeFingerprintMismatch' ],
            [ 412, 'BuildPointerConflict' ],
            [ 503, 'ContentStoreOverloaded' ],
            [ 422, 'InvalidBuildAssignment' ],
        ];

        for (const [ status, code ] of answers) {
            const client = new PublishingAPIClient({
                origin: ORIGIN,
                deployKey: DEPLOY_KEY,
                wait: async () => {},
                random: () => 0,
                async fetch(_url, init) {
                    return {
                        ok: false,
                        status,
                        async text() {
                            return JSON.stringify({
                                errors: [ { status: String(status), code, detail: `Got ${ init.headers.authorization }` } ],
                            });
                        },
                    };
                },
            });

            let caught = null;

            try {
                await client.listBuildActivations('build-7');
            } catch (error) {
                caught = error;
            }

            const translated = translateApiError(caught, CONTEXT);

            assertEqual(code, caught.apiCode);

            for (const error of [ translated, translated.cause ?? caught ]) {
                assertNotMatches(DEPLOY_KEY, error.message);
                assertNotMatches(DEPLOY_KEY, error.stack);
                assertNotMatches(DEPLOY_KEY, JSON.stringify(error));
                assertNotMatches(DEPLOY_KEY, JSON.stringify(error.data ?? {}));
                assertNotMatches(DEPLOY_KEY, JSON.stringify(error.errors ?? []));
            }
        }
    });
});
