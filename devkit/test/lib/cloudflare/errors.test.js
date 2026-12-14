import { describe } from 'kixx-test';
import { assert, assertEqual, assertUndefined } from '../../../lib/vendor/kixx-assert/mod.js';
import UsageError from '../../../lib/usage-error.js';
import {
    CloudflareRateLimitedError,
    CloudflareUnreachableError,
    DeployIncompleteError,
    WorkerVersionNotDeployedError,
} from '../../../lib/cloudflare/errors.js';


describe('cloudflare/errors', ({ it }) => {
    it('makes each a UsageError with its own code', () => {
        const cases = [
            [ WorkerVersionNotDeployedError, 'WorkerVersionNotDeployed' ],
            [ DeployIncompleteError, 'DeployIncomplete' ],
            [ CloudflareUnreachableError, 'CloudflareUnreachableError' ],
            [ CloudflareRateLimitedError, 'CloudflareRateLimitedError' ],
        ];

        for (const [ ErrorClass, code ] of cases) {
            const error = new ErrorClass('Refused.');

            assert(error instanceof UsageError, ErrorClass.name);
            assertEqual(ErrorClass.name, error.name);
            assertEqual(code, error.code);
            assertEqual('Refused.', error.message);
        }
    });

    it('keeps a plain-object data and a cause, and ignores any other data', () => {
        const cause = new Error('underlying');
        const data = { worker: 'my-site', latestVersionId: 'v2', servedVersionIds: [ 'v1' ] };

        const error = new WorkerVersionNotDeployedError('Refused.', { cause, data });

        assertEqual(data, error.data);
        assertEqual(cause, error.cause);
        assertUndefined(new WorkerVersionNotDeployedError('Refused.', { data: [ 1 ] }).data);
        assertUndefined(new CloudflareUnreachableError('Refused.').data);
    });

    it('exposes the wait of a rate limit, or null', () => {
        assertEqual(300, new CloudflareRateLimitedError('Wait.', { data: { retryAfterSeconds: 300 } }).retryAfterSeconds);
        assertEqual(null, new CloudflareRateLimitedError('Wait.').retryAfterSeconds);
    });
});
