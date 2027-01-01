// A small client of the Cloudflare REST API, for the tests that run kixx-dev
// against Cloudflare and for clear-cloudflare.js: it reads what a test
// checks, deletes what a test made, and empties the test app's KV namespaces.
// It deletes a D1 database only by the id a caller found by name, and the
// callers look only for names a run made. It deletes an R2 bucket by its name:
// call deleteR2Bucket() only through deleteRunResources() (kixx-dev-session.js),
// which refuses every name but a run's own. It never lists or deletes a
// bucket's objects.
// It is not a test file: the runner collects only `*.test.js`.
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
//     GET    /accounts/{account_id}/workers/durable_objects/namespaces?page=<n>&per_page=1000
//     GET    /accounts/{account_id}/storage/kv/namespaces
//     GET    /accounts/{account_id}/storage/kv/namespaces/{namespace_id}
//     DELETE /accounts/{account_id}/storage/kv/namespaces/{namespace_id}
//     GET    /accounts/{account_id}/storage/kv/namespaces/{namespace_id}/keys?limit=1000&cursor=<cursor>
//     POST   /accounts/{account_id}/storage/kv/namespaces/{namespace_id}/bulk/delete
//     GET    /accounts/{account_id}/workers/domains?hostname=<hostname>
//     DELETE /accounts/{account_id}/workers/domains/{domain_id}
//     GET    /accounts/{account_id}/d1/database?name=<name>&page=<n>&per_page=1000
//     GET    /accounts/{account_id}/d1/database/{database_id}
//     DELETE /accounts/{account_id}/d1/database/{database_id}
//     GET    /accounts/{account_id}/r2/buckets/{bucket_name}
//     DELETE /accounts/{account_id}/r2/buckets/{bucket_name}

import { assert, isNonEmptyString } from 'kixx-assert';


const API_BASE_URL = 'https://api.cloudflare.com/client/v4';

// Cloudflare's page size limit for listing KV namespaces, and a cap on the
// pages followed.
const KV_PAGE_SIZE = 1000;
const MAX_PAGES = 100;

// Listing a namespace's keys: 1,000 a page at most, and the next page is
// asked for with the cursor of `result_info`. The reference doesn't say how
// the last page is marked, so a page with no cursor, or with no key, ends
// the list. The cap stops a cursor that never ends.
const KV_KEYS_PAGE_SIZE = 1000;
const MAX_KEY_PAGES = 10000;

// "Deletes up to 10,000 key-value pairs", in one JSON array of key names.
const KV_BULK_DELETE_LIMIT = 10000;

// Listing D1 databases: `per_page` is 10 to 10,000, and `result_info`
// carries `total_count`. The `name` parameter is "a database name to search
// for", not documented as an exact match, so the names are compared here.
const D1_PAGE_SIZE = 1000;

// Listing the account's Durable Object namespaces.
const DURABLE_OBJECT_PAGE_SIZE = 1000;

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
    async function request(method, pathname, { query = {}, allowNotFound = false, body } = {}) {
        const url = new URL(`${ API_BASE_URL }/accounts/${ accountId }${ pathname }`);

        for (const [ name, value ] of Object.entries(query)) {
            url.searchParams.set(name, String(value));
        }

        // The path as an error shows it.
        const shown = `${ method } /accounts/{account_id}${ pathname }`;

        const headers = { authorization: `Bearer ${ apiToken }`, accept: 'application/json' };
        const init = { method, headers, redirect: 'manual' };

        if (body !== undefined) {
            headers['content-type'] = 'application/json';
            init.body = JSON.stringify(body);
        }

        let response;

        try {
            response = await sendRequest(url.href, init);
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
         * Lists the account's Durable Object namespaces and keeps those the
         * Worker implements. Nothing else is returned.
         * @param {string} scriptName
         * @returns {Promise<string[]>} Their class names, sorted
         */
        async listDurableObjectClasses(scriptName) {
            const classNames = [];

            for (let page = 1; page <= MAX_PAGES; page += 1) {
                // eslint-disable-next-line no-await-in-loop
                const envelope = await request('GET', '/workers/durable_objects/namespaces', { query: { page, per_page: DURABLE_OBJECT_PAGE_SIZE } });
                const namespaces = Array.isArray(envelope.result) ? envelope.result : [];

                for (const { class: className, script } of namespaces) {
                    if (script === scriptName) {
                        classNames.push(className);
                    }
                }

                const totalPages = envelope.result_info?.total_pages;

                if (!Number.isInteger(totalPages) || page >= totalPages) {
                    break;
                }
            }

            return classNames.sort();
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
         * @param {string} databaseId
         * @returns {Promise<{ id: string, name: string }|null>} Null when the account has no such database
         */
        async getD1Database(databaseId) {
            const envelope = await request('GET', `/d1/database/${ encodeSegment(databaseId) }`, { allowNotFound: true });

            return envelope ? { id: envelope.result?.uuid, name: envelope.result?.name } : null;
        },

        /**
         * Lists the account's D1 databases with each name given, and keeps
         * those whose name is exactly one of them. Nothing else is returned.
         * @param {string[]} names
         * @returns {Promise<Array<{ id: string, name: string }>>}
         */
        async findD1DatabasesByName(names) {
            assert(Array.isArray(names) && names.every(isNonEmptyString), 'findD1DatabasesByName: names must be an array of non-empty strings');

            const found = [];

            for (const name of names) {
                for (let page = 1; page <= MAX_PAGES; page += 1) {
                    // eslint-disable-next-line no-await-in-loop
                    const envelope = await request('GET', '/d1/database', { query: { name, page, per_page: D1_PAGE_SIZE } });
                    const databases = Array.isArray(envelope.result) ? envelope.result : [];

                    for (const database of databases) {
                        if (database?.name === name && !found.some(({ id }) => id === database.uuid)) {
                            found.push({ id: database.uuid, name });
                        }
                    }

                    const total = envelope.result_info?.total_count;

                    if (databases.length < D1_PAGE_SIZE || (Number.isInteger(total) && page * D1_PAGE_SIZE >= total)) {
                        break;
                    }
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
         * Deletes the Worker. `force` deletes it even when other Workers
         * still reference it, and the Durable Object namespaces it
         * implements go with it.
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
         * Lists every key of a namespace, following the cursor.
         * @param {string} namespaceId
         * @returns {Promise<string[]>} The key names, in the order Cloudflare lists them
         * @throws {Error} When the list doesn't end within the page cap
         */
        async listKvKeys(namespaceId) {
            const pathname = `/storage/kv/namespaces/${ encodeSegment(namespaceId) }/keys`;
            const names = [];

            let cursor = null;

            for (let page = 1; page <= MAX_KEY_PAGES; page += 1) {
                const query = { limit: KV_KEYS_PAGE_SIZE };

                if (cursor) {
                    query.cursor = cursor;
                }

                const envelope = await request('GET', pathname, { query });
                const keys = Array.isArray(envelope.result) ? envelope.result : [];

                for (const { name } of keys) {
                    names.push(name);
                }

                cursor = envelope.result_info?.cursor;

                if (!isNonEmptyString(cursor) || keys.length === 0) {
                    return names;
                }
            }

            throw new Error(`The Cloudflare API listed more than ${ MAX_KEY_PAGES } pages of keys: GET /accounts/{account_id}${ pathname }`);
        },

        /**
         * Deletes keys from a namespace, 10,000 a request. The namespace
         * stays.
         * @param {string} namespaceId
         * @param {string[]} names
         * @returns {Promise<number>} How many keys the requests covered
         * @throws {Error} When Cloudflare reports keys it could not delete. The message gives their number, never a name.
         */
        async deleteKvKeys(namespaceId, names) {
            assert(Array.isArray(names) && names.every(isNonEmptyString), 'deleteKvKeys: names must be an array of non-empty strings');

            const pathname = `/storage/kv/namespaces/${ encodeSegment(namespaceId) }/bulk/delete`;

            let deleted = 0;

            for (let start = 0; start < names.length; start += KV_BULK_DELETE_LIMIT) {
                const batch = names.slice(start, start + KV_BULK_DELETE_LIMIT);
                const envelope = await request('POST', pathname, { body: batch });
                const failed = envelope.result?.unsuccessful_keys;

                if (Array.isArray(failed) && failed.length > 0) {
                    throw new Error(`The Cloudflare API could not delete ${ failed.length } of ${ batch.length } keys: POST /accounts/{account_id}${ pathname }`);
                }

                deleted += batch.length;
            }

            return deleted;
        },

        /**
         * Deletes a D1 database and all its data.
         * @param {string} databaseId
         * @returns {Promise<boolean>} False when there was no such database
         */
        async deleteD1Database(databaseId) {
            return (await request('DELETE', `/d1/database/${ encodeSegment(databaseId) }`, { allowNotFound: true })) !== null;
        },

        /**
         * @param {string} bucketName
         * @returns {Promise<{ name: string }|null>} Null when the account has no such bucket
         */
        async getR2Bucket(bucketName) {
            const envelope = await request('GET', `/r2/buckets/${ encodeSegment(bucketName) }`, { allowNotFound: true });

            return envelope ? { name: envelope.result?.name } : null;
        },

        /**
         * Deletes an R2 bucket. Cloudflare refuses one that holds an object.
         * Call it only through deleteRunResources().
         * @param {string} bucketName
         * @returns {Promise<boolean>} False when there was no such bucket
         */
        async deleteR2Bucket(bucketName) {
            return (await request('DELETE', `/r2/buckets/${ encodeSegment(bucketName) }`, { allowNotFound: true })) !== null;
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
