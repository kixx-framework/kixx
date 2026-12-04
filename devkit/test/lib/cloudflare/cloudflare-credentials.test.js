import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { resolveCloudflareCredentials } from '../../../lib/cloudflare/cloudflare-credentials.js';


const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const OTHER_ACCOUNT_ID = 'fedcba9876543210fedcba9876543210';
const TOKEN = `sentinel-token-${ Math.random().toString(16).slice(2) }`;

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function resolve({ env = {}, secrets = {}, cloudflareConfig = { accountId: ACCOUNT_ID } } = {}) {
    return resolveCloudflareCredentials({ env, secrets, cloudflareConfig });
}


describe('cloudflare/cloudflare-credentials', ({ it }) => {
    it('takes the token from CLOUDFLARE_API_TOKEN, trimmed, over the secrets file', () => {
        const credentials = resolve({
            env: { CLOUDFLARE_API_TOKEN: `  ${ TOKEN }\n` },
            secrets: { cloudflare: { apiToken: 'from-the-file' } },
        });

        assertEqual(TOKEN, credentials.apiToken);
        assertEqual('environment-variable', credentials.tokenSource);
    });

    it('takes the token from cloudflare.apiToken when the variable is empty or unset', () => {
        for (const env of [ {}, { CLOUDFLARE_API_TOKEN: '  ' } ]) {
            const credentials = resolve({ env, secrets: { cloudflare: { apiToken: TOKEN } } });

            assertEqual(TOKEN, credentials.apiToken);
            assertEqual('secrets-file', credentials.tokenSource);
        }
    });

    it('refuses a missing token, naming both places to put one', () => {
        const error = catchError(() => resolve({ secrets: { cloudflare: { apiToken: '' } } }));

        assertEqual('UsageError', error.name);
        assertMatches('CLOUDFLARE_API_TOKEN', error.message);
        assertMatches('cloudflare.apiToken in .kixx/secrets.json', error.message);
        assertMatches('permissions', error.message);
    });

    it('refuses a token with whitespace from either source, never showing it', () => {
        const badToken = `${ TOKEN } ${ TOKEN }`;
        const cases = [
            [ { env: { CLOUDFLARE_API_TOKEN: badToken } }, 'CLOUDFLARE_API_TOKEN' ],
            [ { secrets: { cloudflare: { apiToken: badToken } } }, 'cloudflare.apiToken' ],
        ];

        for (const [ input, where ] of cases) {
            const error = catchError(() => resolve(input));

            assertEqual('UsageError', error.name);
            assertMatches('whitespace', error.message);
            assertMatches(where, error.message);
            assertNotMatches(TOKEN, error.message);
        }
    });

    it('takes the account id from CLOUDFLARE_ACCOUNT_ID over the file, and reports the recorded one', () => {
        const credentials = resolve({
            env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ` ${ OTHER_ACCOUNT_ID } ` },
        });

        assertEqual(OTHER_ACCOUNT_ID, credentials.accountId);
        assertEqual('environment-variable', credentials.accountIdSource);
        assertEqual(ACCOUNT_ID, credentials.recordedAccountId);
    });

    it('takes the account id from cloudflare-config.jsonc', () => {
        const credentials = resolve({ env: { CLOUDFLARE_API_TOKEN: TOKEN } });

        assertEqual(ACCOUNT_ID, credentials.accountId);
        assertEqual('config-file', credentials.accountIdSource);
        assertEqual(ACCOUNT_ID, credentials.recordedAccountId);
    });

    it('counts an absent or placeholder recorded id as not recorded', () => {
        for (const cloudflareConfig of [ {}, { accountId: 'replace-with-account-id' }, { accountId: null }, { accountId: '' } ]) {
            const credentials = resolve({
                env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
                cloudflareConfig,
            });

            assertEqual(null, credentials.recordedAccountId);
            assertEqual(ACCOUNT_ID, credentials.accountId);

            const error = catchError(() => resolve({ env: { CLOUDFLARE_API_TOKEN: TOKEN }, cloudflareConfig }));

            assertEqual('UsageError', error.name);
            assertMatches('No Cloudflare account id', error.message);
            assertMatches('"accountId" in cloudflare-config.jsonc', error.message);
            assertMatches('CLOUDFLARE_ACCOUNT_ID', error.message);
        }
    });

    it('refuses an account id that is not 32 lowercase hex, naming where it came from', () => {
        const fromVariable = catchError(() => resolve({
            env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: 'ABC' },
        }));
        const fromFile = catchError(() => resolve({
            env: { CLOUDFLARE_API_TOKEN: TOKEN },
            cloudflareConfig: { accountId: ACCOUNT_ID.toUpperCase() },
        }));
        const notAString = catchError(() => resolve({
            env: { CLOUDFLARE_API_TOKEN: TOKEN },
            cloudflareConfig: { accountId: 12 },
        }));

        assertMatches('CLOUDFLARE_ACCOUNT_ID is "ABC"', fromVariable.message);
        assertMatches('32 lowercase hex', fromVariable.message);
        assertMatches('"accountId" in cloudflare-config.jsonc', fromFile.message);
        assertMatches(ACCOUNT_ID.toUpperCase(), fromFile.message);
        assert(notAString, 'a number is refused');
        assertMatches('32 lowercase hex', notAString.message);
    });
});
