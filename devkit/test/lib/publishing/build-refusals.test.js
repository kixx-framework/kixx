import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    createBuildCodeMismatchError,
    createBuildCodeUnknownError,
    createBuildNotFoundError,
    createCodeFingerprintMismatchError,
    describeAssignmentFailure,
    extendRefusal,
} from '../../../lib/publishing/build-refusals.js';
import { describeError } from '../../../lib/exit-codes.js';
import PublishingApiError from '../../../lib/publishing/publishing-api-error.js';
import { DeployKeyRejectedError } from '../../../lib/publishing/refusals.js';
import translateApiError from '../../../lib/publishing/translate-api-error.js';
import UsageError from '../../../lib/usage-error.js';


const ORIGIN = 'https://www.example.com';
const SITE = `the "production" environment at ${ ORIGIN }`;

const HEAD = 'a'.repeat(40);
const OTHER_COMMIT = 'c'.repeat(40);
const FINGERPRINT = `kxfp1:${ '1'.repeat(64) }`;
const OTHER_FINGERPRINT = `kxfp1:${ '2'.repeat(64) }`;

const RELEASE = 'releaseone'.padEnd(26, 'a');

const STORED = ` Release ${ RELEASE } and its content objects are stored and safe.`;
const PRESTAGE = '"kixx-dev publish -e production --build-id build-1"';

// What a publish knows when it refuses, and what a rollback does.
const PUBLISH = Object.freeze({ site: SITE, environment: 'production', buildId: 'build-1', head: HEAD, fingerprint: FINGERPRINT });
const ROLLBACK = Object.freeze({ site: SITE, environment: 'production', buildId: 'build-1', rollback: true });

// What the real client throws: `status` is null for a request that got no
// answer.
function makeApiError(status, apiCode) {
    const url = `${ ORIGIN }/publishing-api/v1/builds/build-1`;

    return new PublishingApiError(`Publishing API returned HTTP ${ status } from PUT ${ url }`, {
        status,
        errors: apiCode ? [ { status: String(status), code: apiCode, title: apiCode } ] : [],
        method: 'PUT',
        url,
        attempts: 1,
    });
}

// What a pipeline hands describeAssignmentFailure() after its build write.
function describeFailure(error, details) {
    const translate = (failure, buildId) => {
        return translateApiError(failure, { environment: 'production', origin: ORIGIN, buildId, deployKeySource: 'secrets-file' });
    };

    return describeAssignmentFailure(error, { ...details, releaseId: RELEASE, translate });
}


describe('publishing/build-refusals', ({ describe }) => {

    describe('createBuildNotFoundError()', ({ it }) => {
        it('says content can\'t be published to the build, and to pre-stage it', () => {
            const error = createBuildNotFoundError(PUBLISH);

            assertEqual(21, describeError(error).exitCode);
            assertEqual(
                `Build "build-1" has no Release assigned yet in ${ SITE }, so content can't be published to it. `
                + `Pre-stage it first with ${ PRESTAGE }.`,
                error.message,
            );
            assertEqual(JSON.stringify({ buildId: 'build-1' }), JSON.stringify(error.data));
            assertEqual(undefined, error.cause);
        });

        it('says there is nothing to roll back, for a rollback', () => {
            const error = createBuildNotFoundError(ROLLBACK);

            assertEqual(21, describeError(error).exitCode);
            assertEqual(
                `Build "build-1" has no Release assigned yet in ${ SITE }, so there is nothing to roll back. `
                + `To give the build content, pre-stage it with ${ PRESTAGE }.`,
                error.message,
            );
            assertEqual(JSON.stringify({ buildId: 'build-1' }), JSON.stringify(error.data));
        });

        it('carries the server\'s answer, what is stored, and the Release, when the write was refused', () => {
            const cause = makeApiError(404, 'BuildNotFound');
            const error = createBuildNotFoundError({ ...PUBLISH, cause, stored: STORED, releaseId: RELEASE });

            assert(error.cause === cause, 'the cause');
            assert(error.message.endsWith(`${ PRESTAGE }.${ STORED }`), 'ends with what is stored');
            assertEqual(JSON.stringify({ buildId: 'build-1', releaseId: RELEASE }), JSON.stringify(error.data));
        });
    });

    describe('createBuildCodeUnknownError()', ({ it }) => {
        it('says to pre-stage the build to record this commit\'s code', () => {
            const error = createBuildCodeUnknownError(PUBLISH);

            assertEqual(19, describeError(error).exitCode);
            assertEqual(
                `Build "build-1" has no code recorded in ${ SITE }, so the server can't tell whether this commit's `
                + `code is the code it runs. Pre-stage the build to record this commit's code: ${ PRESTAGE }.`,
                error.message,
            );
            assertEqual(JSON.stringify({ buildId: 'build-1' }), JSON.stringify(error.data));
        });

        it('names no commit of its own for a rollback, which has none', () => {
            const error = createBuildCodeUnknownError(ROLLBACK);

            assertEqual(19, describeError(error).exitCode);
            assertEqual(
                `Build "build-1" has no code recorded in ${ SITE }, so the server can't tell which content was `
                + 'written for the code it runs, and takes no rollback. Pre-stage the build from the commit whose '
                + `code it runs, to record that code: ${ PRESTAGE }.`,
                error.message,
            );
            assertNotMatches('this commit', error.message);
        });
    });

    describe('createCodeFingerprintMismatchError()', ({ it }) => {
        it('says the code must be deployed first, with both fingerprints as data', () => {
            const code = { revision: OTHER_COMMIT, fingerprint: OTHER_FINGERPRINT };
            const error = createCodeFingerprintMismatchError({ ...PUBLISH, code });

            assertEqual(18, describeError(error).exitCode);
            assertMatches(`This commit changes code: its code differs from the code of build "build-1" in ${ SITE }.`, error.message);
            assertMatches(
                'On Cloudflare, run "kixx-dev deploy -e production", which deploys the code and publishes the content together.',
                error.message,
            );
            assertMatches('"kixx-dev publish -e production --build-id <new id>", then restart the server with BUILD_ID=<new id>.', error.message);
            assertEqual(
                JSON.stringify({
                    buildId: 'build-1',
                    buildFingerprint: OTHER_FINGERPRINT,
                    commitFingerprint: FINGERPRINT,
                    buildRevision: OTHER_COMMIT,
                }),
                JSON.stringify(error.data),
            );
        });

        it('has null for what only a read of the build could know', () => {
            const error = createCodeFingerprintMismatchError({ ...PUBLISH, stored: STORED, releaseId: RELEASE });

            assertEqual(null, error.data.buildFingerprint);
            assertEqual(null, error.data.buildRevision);
            assertEqual(RELEASE, error.data.releaseId);
            assert(error.message.endsWith(STORED), 'ends with what is stored');
        });
    });

    describe('createBuildCodeMismatchError()', ({ it }) => {
        it('names both commits when the build was staged from another', () => {
            const error = createBuildCodeMismatchError({ ...PUBLISH, code: { revision: OTHER_COMMIT, fingerprint: FINGERPRINT } });

            assertEqual(20, describeError(error).exitCode);
            assertMatches(
                `Build "build-1" already names other code in ${ SITE }: it was staged from the commit cccccccccccc, `
                + 'and this commit is aaaaaaaaaaaa. A build id names the code of one commit.',
                error.message,
            );
            assertMatches('Choose a new build id', error.message);
            assertEqual(
                JSON.stringify({ buildId: 'build-1', buildRevision: OTHER_COMMIT, head: HEAD }),
                JSON.stringify(error.data),
            );
        });

        it('says the fingerprint differs when the build was staged from this commit', () => {
            const error = createBuildCodeMismatchError({ ...PUBLISH, code: { revision: HEAD, fingerprint: OTHER_FINGERPRINT } });

            assertMatches('already names other code in', error.message);
            assertMatches(': it was staged from this commit, with another code fingerprint.', error.message);
        });

        it('says no more than the fact when the build\'s code is not known', () => {
            const error = createBuildCodeMismatchError(PUBLISH);

            assertMatches(`Build "build-1" already names other code in ${ SITE }. A build id names`, error.message);
            assertEqual(null, error.data.buildRevision);
        });
    });

    describe('describeAssignmentFailure()', ({ it }) => {
        it('returns an error that is not the server\'s as it is', () => {
            const failure = new TypeError('Cannot read properties of undefined');

            assert(describeFailure(failure, PUBLISH) === failure, 'the same error');
            assert(describeFailure(failure, ROLLBACK) === failure, 'the same error');
        });

        it('returns an answer no refusal accounts for as it is: a defect', () => {
            const failure = makeApiError(422, 'InvalidBuildAssignment');

            assert(describeFailure(failure, PUBLISH) === failure, 'the transport error itself');
            assert(describeFailure(failure, ROLLBACK) === failure, 'the transport error itself');
        });

        it('says a write with no answer may have been applied, and that a second run is safe', () => {
            for (const details of [ PUBLISH, ROLLBACK ]) {
                const failure = makeApiError(null);
                const error = describeFailure(failure, details);

                assertEqual('ServerUnreachableError', error.code);
                assertEqual(2, describeError(error).exitCode);
                assertEqual(
                    `The request that assigns Release ${ RELEASE } to build "build-1" got no answer from ${ SITE }, so `
                    + 'the assignment may or may not have been applied. Running the same command again is safe, and '
                    + 'reports what is live.',
                    error.message,
                );
                assertEqual(JSON.stringify({ releaseId: RELEASE, buildId: 'build-1' }), JSON.stringify(error.data));
                assert(error.cause === failure, 'the cause');
            }
        });

        it('tells a publish to run again after a 412, and says what is stored', () => {
            const failure = makeApiError(412, 'BuildPointerConflict');
            const error = describeFailure(failure, PUBLISH);

            assertEqual('BuildPointerConflictError', error.code);
            assertEqual(2, describeError(error).exitCode);
            assertEqual(
                `Someone else published to build "build-1" in ${ SITE } while this command ran, so nothing was `
                + `assigned.${ STORED } Run the same command again: it reads what is live now, and checks this commit `
                + 'against it.',
                error.message,
            );
            assertEqual(JSON.stringify({ releaseId: RELEASE, buildId: 'build-1' }), JSON.stringify(error.data));
            assert(error.cause === failure, 'the cause');
        });

        it('tells a rollback to read the history and decide again after a 412', () => {
            const error = describeFailure(makeApiError(412, 'BuildPointerConflict'), ROLLBACK);

            assertEqual('BuildPointerConflictError', error.code);
            assertEqual(
                `Someone else published to build "build-1" in ${ SITE } while this command ran, so nothing was `
                + 'assigned. Run "kixx-dev release list -e production" to see what is live now, and decide again.',
                error.message,
            );
            assertNotMatches('Run the same command again', error.message);
            assertNotMatches('stored and safe', error.message);
            assertEqual(JSON.stringify({ releaseId: RELEASE, buildId: 'build-1' }), JSON.stringify(error.data));
        });

        it('throws the refusal of the check when the build changed after a publish read it', () => {
            const races = [
                [ 404, 'BuildNotFound', 21, 'so content can\'t be published to it' ],
                [ 409, 'BuildCodeUnknown', 19, 'whether this commit\'s code is the code it runs' ],
                [ 409, 'CodeFingerprintMismatch', 18, 'This commit changes code' ],
                [ 409, 'BuildCodeMismatch', 20, 'already names other code' ],
            ];

            for (const [ status, apiCode, exitCode, text ] of races) {
                const failure = makeApiError(status, apiCode);
                const error = describeFailure(failure, PUBLISH);

                assertEqual(apiCode, error.code);
                assertEqual(exitCode, describeError(error).exitCode);
                assertMatches(text, error.message);
                assert(error.message.endsWith(STORED), `${ apiCode } ends with what is stored`);
                assertEqual('build-1', error.data.buildId);
                assertEqual(RELEASE, error.data.releaseId);
                assert(error.cause === failure, 'the cause');
            }
        });

        it('throws the refusal of the check when the build changed after a rollback read it', () => {
            const races = [
                [ 404, 'BuildNotFound', 21, 'so there is nothing to roll back' ],
                [ 409, 'BuildCodeUnknown', 19, 'and takes no rollback' ],
            ];

            for (const [ status, apiCode, exitCode, text ] of races) {
                const failure = makeApiError(status, apiCode);
                const error = describeFailure(failure, ROLLBACK);

                assertEqual(apiCode, error.code);
                assertEqual(exitCode, describeError(error).exitCode);
                assertMatches(text, error.message);
                assertNotMatches('stored and safe', error.message);
                assertEqual(JSON.stringify({ buildId: 'build-1', releaseId: RELEASE }), JSON.stringify(error.data));
                assert(error.cause === failure, 'the cause');
            }
        });

        it('adds that nothing was assigned to any other refusal, and what a publish stored', () => {
            const failures = [
                [ 401, 'DeployKeyRequired', 'DeployKeyRejectedError' ],
                [ 503, 'ContentStoreOverloaded', 'ServerOverloadedError' ],
                [ 429, 'TooManyFailedAttempts', 'UsageError' ],
            ];

            for (const [ status, apiCode, code ] of failures) {
                const failure = makeApiError(status, apiCode);
                const published = describeFailure(failure, PUBLISH);
                const rolledBack = describeFailure(failure, ROLLBACK);

                assertEqual(code, published.code);
                assertEqual(2, describeError(published).exitCode);
                assert(published.message.endsWith(`Nothing was assigned to build "build-1".${ STORED }`), `${ apiCode }, a publish`);
                assert(published.cause === failure, 'the cause');

                assertEqual(code, rolledBack.code);
                assert(rolledBack.message.endsWith('Nothing was assigned to build "build-1".'), `${ apiCode }, a rollback`);
                assertNotMatches('stored and safe', rolledBack.message);
            }
        });
    });

    describe('extendRefusal()', ({ it }) => {
        it('adds a sentence, as the same class with the same cause and data', () => {
            const cause = makeApiError(401, 'DeployKeyRequired');
            const refusal = new DeployKeyRejectedError('The server refused the deploy key.', { cause, data: { buildId: 'build-1' } });

            const error = extendRefusal(refusal, 'Nothing was assigned.');

            assert(error !== refusal, 'a new error');
            assert(error instanceof DeployKeyRejectedError, 'the same class');
            assertEqual('The server refused the deploy key. Nothing was assigned.', error.message);
            assert(error.cause === cause, 'the cause');
            assertEqual(JSON.stringify({ buildId: 'build-1' }), JSON.stringify(error.data));
        });

        it('adds no data to a refusal that has none', () => {
            const error = extendRefusal(new UsageError('Wait a few minutes.'), 'Nothing was assigned.');

            assertEqual('Wait a few minutes. Nothing was assigned.', error.message);
            assertEqual(false, Object.hasOwn(error, 'data'));
        });

        it('returns a defect as it is', () => {
            const defect = new Error('boom');

            assert(extendRefusal(defect, 'Nothing was assigned.') === defect, 'the same error');
        });
    });
});
