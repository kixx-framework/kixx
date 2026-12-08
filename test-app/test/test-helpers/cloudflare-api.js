// A small client of the Cloudflare REST API, for the Cloudflare provisioning
// test: it reads what the test checks and deletes what the test made. It is
// not a test file: the runner collects only `*.test.js`.
//
// It is apart from kixx-dev's own client on purpose: the test checks that
// client's work, so it doesn't use it.
//
// The API token is a secret. It is sent only in the Authorization header,
// and nothing here prints it or puts it in an error. The account id isn't a
// secret, but the suite's output never shows it either: an error names the
// method, the path with `{account_id}` in place of the id, and the HTTP
// status, and nothing else.
//
// Endpoints, as Cloudflare's API reference gives them
// (https://developers.cloudflare.com/api/resources/):
//
//     GET    /accounts/{account_id}/workers/scripts/{script_name}/versions
//     GET    /accounts/{account_id}/workers/scripts/{script_name}/secrets
//     GET    /accounts/{account_id}/workers/scripts/{script_name}/subdomain
//     DELETE /accounts/{account_id}/workers/scripts/{script_name}?force=true
//     GET    /accounts/{account_id}/storage/kv/namespaces
//     GET    /accounts/{account_id}/storage/kv/namespaces/{namespace_id}
//     DELETE /accounts/{account_id}/storage/kv/namespaces/{namespace_id}
//     GET    /accounts/{account_id}/workers/domains?hostname=<hostname>
//     DELETE /accounts/{account_id}/workers/domains/{domain_id}

import { assert, isNonEmptyString } from 'kixx-assert';


const API_BASE_URL = 'https://api.cloudflare.com/client/v4';

// Cloudflare's page size limit for listing KV namespaces, and a cap on the
// pages followed.
const KV_PAGE_SIZE = 1000;
const MAX_PAGES = 100;

const ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/;


/**
 * @param {Object} options
 * @param {string} options.apiToken - A secret. Never printed.
 * @param {string} options.accountId - 32 lowercase hex characters
 * @param {Function} [options.fetch] - Defaults to the global fetch
 * @returns {Object} The client: see the methods below.
 * @throws {AssertionError} When an option is missing or malformed. The message shows no value.
 */
export function createCloudflareApi(options) {
    const { apiToken, accountId, fetch: sendRequest = globalThis.fetch } = options ?? {};

    // The messages must not show a value.
    assert(isNonEmptyString(apiToken) && !/\s/.test(apiToken), 'createCloudflareApi: apiToken must be a non-empty string with no whitespace');
    assert(isNonEmptyString(accountId) && ACCOUNT_ID_PATTERN.test(accountId), 'createCloudflareApi: accountId must be 32 lowercase hex characters');
    assert(typeof sendRequest === 'function', 'createCloudflareApi: fetch must be a function');

    // Sends one request to a path under the account, and resolves the
    // envelope, or null for a 404 when the caller allows one.
    async function request(method, pathname, { query = {}, allowNotFound = false } = {}) {
        const url = new URL(`${ API_BASE_URL }/accounts/${ accountId }${ pathname }`);

        for (const [ name, value ] of Object.entries(query)) {
            url.searchParams.set(name, String(value));
        }

        // The path as an error shows it.
        const shown = `${ method } /accounts/{account_id}${ pathname }`;

        let response;

        try {
            response = await sendRequest(url.href, {
                method,
                headers: { authorization: `Bearer ${ apiToken }`, accept: 'application/json' },
                redirect: 'manual',
            });
        } catch {
            throw new Error(`The Cloudflare API request failed: ${ shown }`);
        }

        let envelope = null;

        try {
            envelope = await response.json();
        } catch {
            // Not JSON: the status says what went wrong.
        }

        if (response.status === 404 && allowNotFound) {
            return null;
        }

        // A DELETE may answer 204 with no body: done, with nothing to say.
        if (response.status === 204) {
            return { success: true, errors: [], messages: [], result: null };
        }

        if (!response.ok || envelope?.success !== true) {
            throw new Error(`The Cloudflare API refused the request: ${ shown }: HTTP ${ response.status }${ describeCodes(envelope) }`);
        }

        return envelope;
    }

    return {
        /**
         * @param {string} scriptName
         * @returns {Promise<string|null>} The Worker's newest version id, or null when it has none or doesn't exist
         */
        async getLatestVersionId(scriptName) {
            const envelope = await request('GET', scriptPath(scriptName, '/versions'), {
                query: { page: 1, per_page: 1 },
                allowNotFound: true,
            });

            const [ newest ] = envelope?.result?.items ?? [];

            return isNonEmptyString(newest?.id) ? newest.id : null;
        },

        /**
         * @param {string} scriptName
         * @returns {Promise<string[]>} The names of the Worker's secrets, sorted. Never a value.
         */
        async listSecretNames(scriptName) {
            const envelope = await request('GET', scriptPath(scriptName, '/secrets'));

            return (envelope.result ?? []).map(({ name }) => name).sort();
        },

        /**
         * @param {string} scriptName
         * @returns {Promise<boolean>} Whether the Worker is served on workers.dev
         */
        async isOnWorkersDev(scriptName) {
            const envelope = await request('GET', scriptPath(scriptName, '/subdomain'));

            return envelope.result?.enabled === true;
        },

        /**
         * @param {string} namespaceId
         * @returns {Promise<{ id: string, title: string }|null>} Null when the account has no such namespace
         */
        async getKvNamespace(namespaceId) {
            const envelope = await request('GET', `/storage/kv/namespaces/${ encodeSegment(namespaceId) }`, { allowNotFound: true });

            return envelope ? { id: envelope.result?.id, title: envelope.result?.title } : null;
        },

        /**
         * Lists the account's KV namespaces and keeps those with one of the
         * titles given. Nothing else is returned.
         * @param {string[]} titles
         * @returns {Promise<Array<{ id: string, title: string }>>}
         */
        async findKvNamespacesByTitle(titles) {
            const found = [];

            for (let page = 1; page <= MAX_PAGES; page += 1) {
                const envelope = await request('GET', '/storage/kv/namespaces', { query: { page, per_page: KV_PAGE_SIZE } });
                const namespaces = envelope.result ?? [];

                for (const { id, title } of namespaces) {
                    if (titles.includes(title)) {
                        found.push({ id, title });
                    }
                }

                if (namespaces.length < KV_PAGE_SIZE) {
                    break;
                }
            }

            return found;
        },

        /**
         * @param {string} hostname
         * @returns {Promise<Array<{ id: string, hostname: string, service: string, zoneId: string }>>} The custom domains on the hostname
         */
        async listWorkerDomains(hostname) {
            const envelope = await request('GET', '/workers/domains', { query: { hostname } });

            return (envelope.result ?? [])
                .filter((domain) => domain.hostname === hostname)
                .map(({ id, service, zone_id: zoneId }) => ({ id, hostname, service, zoneId }));
        },

        /**
         * Deletes the Worker, and with `force` whatever binds to it.
         * @param {string} scriptName
         * @returns {Promise<boolean>} False when there was no such Worker
         */
        async deleteWorker(scriptName) {
            return (await request('DELETE', scriptPath(scriptName, ''), { query: { force: true }, allowNotFound: true })) !== null;
        },

        /**
         * @param {string} namespaceId
         * @returns {Promise<boolean>} False when there was no such namespace
         */
        async deleteKvNamespace(namespaceId) {
            return (await request('DELETE', `/storage/kv/namespaces/${ encodeSegment(namespaceId) }`, { allowNotFound: true })) !== null;
        },

        /**
         * @param {string} domainId
         * @returns {Promise<boolean>} False when there was no such custom domain
         */
        async deleteWorkerDomain(domainId) {
            return (await request('DELETE', `/workers/domains/${ encodeSegment(domainId) }`, { allowNotFound: true })) !== null;
        },
    };
}


function scriptPath(scriptName, subpath) {
    return `/workers/scripts/${ encodeSegment(scriptName) }${ subpath }`;
}

function encodeSegment(value) {
    assert(isNonEmptyString(value), 'cloudflare-api: a path segment must be a non-empty string');

    return encodeURIComponent(value);
}

// Cloudflare's error codes, which are numbers. Never its messages, which
// could quote what was sent.
function describeCodes(envelope) {
    const codes = (Array.isArray(envelope?.errors) ? envelope.errors : [])
        .map((error) => error?.code)
        .filter((code) => Number.isInteger(code));

    return codes.length > 0 ? ` (Cloudflare error codes ${ codes.join(', ') })` : '';
}
