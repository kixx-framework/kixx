/**
 * Turns a Cloudflare authentication failure into instructions for the user.
 * @module cloudflare-auth-guidance
 */

import UsageError from '../usage-error.js';
import { describeAccountIdSource, describeTokenSource } from './cloudflare-credentials.js';

const TOKEN_DASHBOARD_URL = 'https://dash.cloudflare.com/profile/api-tokens';

/**
 * The permissions `cloudflare provision` and `secrets` need, as the token
 * dashboard names them.
 * @type {ReadonlyArray<string>}
 */
export const CLOUDFLARE_TOKEN_PERMISSIONS = Object.freeze([
    'Account / Workers / Admin (creates the Worker; Editor, or "Workers Scripts Edit", is enough once it exists)',
    'Account / Workers KV Storage / Edit',
    // "D1 Edit" in the dashboard is the API's "D1 Write" (developers.cloudflare.com, read 2026-12-18).
    'Account / D1 / Edit, when an installed plugin declares a D1 database',
    // "Workers R2 Storage Edit" in the dashboard is the API's "Workers R2 Storage Write"
    // (developers.cloudflare.com, read 2026-12-29).
    'Account / Workers R2 Storage / Edit, when an installed plugin declares an R2 bucket',
    'Zone / Workers Routes / Edit, for each zone a custom domain uses',
    'Zone / Zone / Read, for each zone a custom domain uses',
    'Zone / DNS / Read, for each zone a custom domain uses',
]);

/**
 * @typedef {Object} CredentialSources
 * @property {string[]} [secretsFilepaths] - Secrets files searched, home layer first
 * @property {'environment-variable'|'secrets-file'} [tokenSource] - Where the token came from
 * @property {'environment-variable'|'config-file'} [accountIdSource] - Where the account id came from
 */

/**
 * Describes what to fix after Cloudflare refuses a request for an
 * authentication reason.
 *
 * The API client establishes whether Cloudflare rejected the token itself or
 * merely refused the request; the caller supplies where the token and the
 * account id came from, which the client has no reason to know. Neither half
 * is useful to a user without the other. The text never holds the token.
 *
 * @param {import('./cloudflare-api-error.js').default} error - Error thrown by the API client
 * @param {CredentialSources} [sources]
 * @returns {?string} Guidance to print, or null when the error was not an
 *     authentication failure and this module has nothing to say about it
 */
export function describeCloudflareAuthFailure(error, sources) {
    if (error?.name !== 'CloudflareApiError' || !error.tokenStatus) {
        return null;
    }

    const { secretsFilepaths = [], tokenSource, accountIdSource } = sources ?? {};
    const lines = [];

    if (error.tokenStatus === 'invalid') {
        lines.push('Cloudflare rejected the API token. It is invalid, revoked, or expired. Replace it.');
    } else if (error.tokenStatus === 'valid') {
        lines.push('Cloudflare accepted the API token but refused this request:');
        lines.push(`  ${ error.method } ${ error.url }`);
        lines.push('');
        lines.push('The token is missing a permission, or is not scoped to the account id. Check both.');
    } else {
        lines.push(`Cloudflare refused this request with HTTP status ${ error.status }:`);
        lines.push(`  ${ error.method } ${ error.url }`);
        lines.push('');
        lines.push('The API token could not be verified, so the cause is unconfirmed. Check the token and the account id.');
    }

    lines.push('');
    lines.push(`The token came from ${ tokenSource ? describeTokenSource(tokenSource) : 'the CLOUDFLARE_API_TOKEN environment variable or cloudflare.apiToken in a secrets file' }.`);

    if (secretsFilepaths.length > 0) {
        lines.push('The secrets files searched:');
        for (const filepath of secretsFilepaths) {
            lines.push(`  ${ filepath }`);
        }
    }

    lines.push(`The account id came from ${ accountIdSource ? describeAccountIdSource(accountIdSource) : 'the CLOUDFLARE_ACCOUNT_ID environment variable or "accountId" in cloudflare-config.jsonc' }.`);
    lines.push('');
    lines.push(`Manage tokens at ${ TOKEN_DASHBOARD_URL }. The token needs:`);

    for (const permission of CLOUDFLARE_TOKEN_PERMISSIONS) {
        lines.push(`  ${ permission }`);
    }

    return lines.join('\n');
}

/**
 * Converts a Cloudflare authentication failure into a `UsageError`, so the
 * CLI prints instructions instead of a stack trace. Any other error is
 * returned unchanged.
 * @param {Error} error - Error thrown by a command
 * @param {CredentialSources} [sources]
 * @returns {Error} A `UsageError` carrying the guidance, or the original error
 */
export function toCloudflareAuthUsageError(error, sources) {
    const guidance = describeCloudflareAuthFailure(error, sources);

    if (guidance) {
        return new UsageError(guidance, { cause: error });
    }

    return error;
}
