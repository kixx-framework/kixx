/**
 * Where a Cloudflare command's API token and account id come from.
 *
 * The token is secret: it comes from `CLOUDFLARE_API_TOKEN`, else
 * `cloudflare.apiToken` in the merged `.kixx/secrets.json`, and is never
 * printed. The account id is not secret: it is tracked as the top-level
 * `accountId` of `cloudflare-config.jsonc`, and `CLOUDFLARE_ACCOUNT_ID`
 * overrides it.
 * @module cloudflare/cloudflare-credentials
 */

import UsageError from '../usage-error.js';
import { isObjectNotNull, isString } from '../vendor/kixx-assert/mod.js';


export const API_TOKEN_VARIABLE = 'CLOUDFLARE_API_TOKEN';
export const ACCOUNT_ID_VARIABLE = 'CLOUDFLARE_ACCOUNT_ID';

const SECRETS_KEY = 'cloudflare.apiToken';
const SECRETS_FILE = '.kixx/secrets.json, in your project or your home directory';
const CONFIG_KEY = 'accountId';
const CONFIG_FILE = 'cloudflare-config.jsonc';

// A value the skeleton ships for the developer to replace.
const PLACEHOLDER_PREFIX = 'replace-with-';

const ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/;
const WHITESPACE_PATTERN = /\s/;

/**
 * @typedef {Object} CloudflareCredentials
 * @property {string} apiToken - Never print it
 * @property {string} accountId - 32 lowercase hex characters
 * @property {'environment-variable'|'secrets-file'} tokenSource
 * @property {'environment-variable'|'config-file'} accountIdSource
 * @property {?string} recordedAccountId - `accountId` in `cloudflare-config.jsonc`, or null when absent or a placeholder
 */

/**
 * @param {Object} args
 * @param {Object<string, string>} args.env - The process environment
 * @param {Object} args.secrets - The merged `.kixx/secrets.json`
 * @param {Object} args.cloudflareConfig - The parsed `cloudflare-config.jsonc`
 * @returns {CloudflareCredentials}
 * @throws {UsageError} When the token or the account id is missing or malformed
 */
export function resolveCloudflareCredentials(args) {
    const { env, secrets, cloudflareConfig } = args ?? {};

    const { apiToken, tokenSource } = resolveApiToken(env, secrets);
    const recordedAccountId = readRecordedAccountId(cloudflareConfig);
    const { accountId, accountIdSource } = resolveAccountId(env, recordedAccountId);

    return { apiToken, accountId, tokenSource, accountIdSource, recordedAccountId };
}

/**
 * @param {'environment-variable'|'secrets-file'} tokenSource
 * @returns {string} Where the token came from, in words
 */
export function describeTokenSource(tokenSource) {
    return tokenSource === 'environment-variable'
        ? `the ${ API_TOKEN_VARIABLE } environment variable`
        : `${ SECRETS_KEY } in ${ SECRETS_FILE }`;
}

/**
 * @param {'environment-variable'|'config-file'} accountIdSource
 * @returns {string} Where the account id came from, in words
 */
export function describeAccountIdSource(accountIdSource) {
    return accountIdSource === 'environment-variable'
        ? `the ${ ACCOUNT_ID_VARIABLE } environment variable`
        : `"${ CONFIG_KEY }" in ${ CONFIG_FILE }`;
}

function resolveApiToken(env, secrets) {
    const fromVariable = trimmed(env?.[API_TOKEN_VARIABLE]);

    if (fromVariable) {
        return { apiToken: requireTokenShape(fromVariable, 'environment-variable'), tokenSource: 'environment-variable' };
    }

    const cloudflare = readOwn(secrets, 'cloudflare');
    const fromFile = trimmed(readOwn(cloudflare, 'apiToken'));

    if (fromFile) {
        return { apiToken: requireTokenShape(fromFile, 'secrets-file'), tokenSource: 'secrets-file' };
    }

    throw new UsageError(
        `No Cloudflare API token. Set the ${ API_TOKEN_VARIABLE } environment variable, or ${ SECRETS_KEY } in `
        + `${ SECRETS_FILE }. The kixx-dev Cloudflare guide `
        + '(usage-docs/kixx-dev/cloudflare.md in the Kixx repository) lists the permissions the token needs.',
    );
}

// The message names where the token came from, never the token.
function requireTokenShape(token, tokenSource) {
    if (WHITESPACE_PATTERN.test(token)) {
        throw new UsageError(
            `The Cloudflare API token in ${ describeTokenSource(tokenSource) } holds whitespace, so it can't be a `
            + 'token. Copy the token again from the Cloudflare dashboard.',
        );
    }

    return token;
}

function readRecordedAccountId(cloudflareConfig) {
    const value = readOwn(cloudflareConfig, CONFIG_KEY);

    if (value === undefined || value === null) {
        return null;
    }

    if (isString(value) && (value.trim() === '' || value.trim().startsWith(PLACEHOLDER_PREFIX))) {
        return null;
    }

    return isString(value) ? value.trim() : value;
}

function resolveAccountId(env, recordedAccountId) {
    const fromVariable = trimmed(env?.[ACCOUNT_ID_VARIABLE]);

    if (fromVariable) {
        if (!ACCOUNT_ID_PATTERN.test(fromVariable)) {
            throw new UsageError(
                `${ ACCOUNT_ID_VARIABLE } is "${ fromVariable }", which is not a Cloudflare account id. An account id `
                + 'is 32 lowercase hex characters; copy it from the Cloudflare dashboard.',
            );
        }

        return { accountId: fromVariable, accountIdSource: 'environment-variable' };
    }

    if (recordedAccountId === null) {
        throw new UsageError(
            `No Cloudflare account id. Set "${ CONFIG_KEY }" in ${ CONFIG_FILE }, or the ${ ACCOUNT_ID_VARIABLE } `
            + 'environment variable. Copy the id from the Cloudflare dashboard.',
        );
    }

    if (!isString(recordedAccountId) || !ACCOUNT_ID_PATTERN.test(recordedAccountId)) {
        throw new UsageError(
            `"${ CONFIG_KEY }" in ${ CONFIG_FILE } is ${ JSON.stringify(recordedAccountId) }, which is not a Cloudflare `
            + 'account id. An account id is 32 lowercase hex characters; copy it from the Cloudflare dashboard.',
        );
    }

    return { accountId: recordedAccountId, accountIdSource: 'config-file' };
}

function trimmed(value) {
    return isString(value) && value.trim() !== '' ? value.trim() : null;
}

function readOwn(value, key) {
    return isObjectNotNull(value) && !Array.isArray(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}
