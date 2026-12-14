import { describe } from 'kixx-test';
import { assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';
import CloudflareApiError from '../../../lib/cloudflare/cloudflare-api-error.js';


describe('cloudflare/cloudflare-api-error', ({ it }) => {
    it('says whether Cloudflare named an error code, as a number or a string', () => {
        const error = new CloudflareApiError('Refused.', {
            status: 400,
            errors: [ { code: 10057, message: 'a' }, { code: '100402', message: 'b' }, null ],
            method: 'PUT',
            url: 'https://api.cloudflare.com/client/v4/accounts/x/workers/scripts/my-site',
        });

        assertEqual(true, error.hasErrorCode(10057));
        assertEqual(true, error.hasErrorCode(100402));
        assertEqual(false, error.hasErrorCode(10021));
        assertEqual(false, new CloudflareApiError('Refused.', { status: 500, method: 'GET', url: 'x' }).hasErrorCode(10057));
    });
});
