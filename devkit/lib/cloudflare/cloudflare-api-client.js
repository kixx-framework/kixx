/**
 * Cloudflare account API client used by the `cloudflare` commands.
 * @module cloudflare-api-client
 */

import {
    assert,
    assertNonEmptyString,
    isBoolean,
    isFunction,
    isNonEmptyString,
    isObjectNotNull,
    isPlainObject,
    isString,
    isUndefined,
} from '../vendor/kixx-assert/mod.js';
import CloudflareApiError from './cloudflare-api-error.js';
import { CloudflareRateLimitedError, CloudflareUnreachableError } from './errors.js';
import { parseRetryAfter } from '../parse-retry-after.js';

const BASE_URL = 'https://api.cloudflare.com/client/v4';

// Cloudflare account ids are 32 lowercase hex characters. Every request path
// holds one, so its shape is checked once, here.
const ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/;

// A read is tried three times in all; these are the waits between tries.
// Writes are never retried: the command is safe to run again instead.
const READ_RETRY_DELAYS_MS = Object.freeze([ 250, 1000 ]);

// List calls follow pages up to this cap. A real account is far below it
// (KV allows 1,000 namespaces by default), so reaching it is a defect.
const MAX_PAGES = 100;

const KV_PAGE_SIZE = 1000;
const DURABLE_OBJECT_PAGE_SIZE = 1000;
const DNS_PAGE_SIZE = 100;
const ZONE_PAGE_SIZE = 50;

// Cloudflare's limit on a KV namespace title.
const MAX_KV_TITLE_LENGTH = 512;

const REDACTED = '[redacted]';

// Cloudflare answers a rejected token and a token lacking a permission with
// the same generic error code (10000), so the status is the only signal a
// failed request gives us that the token is worth verifying.
const AUTH_STATUSES = [ 401, 403 ];

// The only token status Cloudflare reports for a token that still works.
// A token may also verify as "disabled" or "expired".
const ACTIVE_TOKEN_STATUS = 'active';

/**
 * @typedef {Object} TokenVerification
 * @property {string} status - `valid` when Cloudflare accepts the token,
 *     `invalid` when it rejects it, and `unknown` when Cloudflare could not
 *     be asked or gave an answer unrelated to the token.
 * @property {?string} detail - Cloudflare's own token status, such as
 *     `active`, `disabled`, or `expired`, when it reports one.
 * @property {Array<Object>} errors - Cloudflare error array from the
 *     verification response, empty when there was none.
 */

/**
 * Sends authenticated requests to the Cloudflare Workers, KV, D1, R2, zone,
 * and DNS APIs. Besides reads and Worker writes, it creates KV namespaces,
 * uploads a Worker script, sets Worker secrets, enables workers.dev, and
 * attaches custom domains, for `cloudflare provision` and `secrets`.
 *
 * Transport rules: a GET is retried on a 5xx or a network failure, three
 * tries in all; a write never is. A 429 throws `CloudflareRateLimitedError`
 * at once, because Cloudflare blocks the token for five minutes. A network
 * failure that remains throws `CloudflareUnreachableError`. The token and
 * every secret text a request sends are redacted from every error.
 */
export default class CloudflareAPIClient {

    #accountId;
    #apiToken;
    #fetch;
    #wait;
    #now;

    /**
     * @param {Object} options - Client configuration
     * @param {string} options.accountId - Cloudflare account identifier, 32 lowercase hex characters
     * @param {string} options.apiToken - Cloudflare API token sent as a Bearer token
     * @param {typeof fetch} [options.fetch] - Fetch implementation, defaulting to the global
     * @param {(milliseconds: number) => Promise<void>} [options.wait] - Retry wait implementation
     * @param {() => number} [options.now] - Current time in epoch milliseconds, for HTTP-date `Retry-After` values
     */
    constructor(options) {
        const {
            accountId,
            apiToken,
            fetch: fetchImpl = globalThis.fetch,
            wait = delay,
            now = Date.now,
        } = options ?? {};

        assertNonEmptyString(accountId, 'CloudflareAPIClient() requires an accountId');
        assert(ACCOUNT_ID_PATTERN.test(accountId), 'CloudflareAPIClient() accountId must be 32 lowercase hex characters');
        // Not assertNonEmptyString(): its message shows the value it was given.
        assert(isString(apiToken) && apiToken.length > 0, 'CloudflareAPIClient() requires an apiToken');
        assert(isFunction(fetchImpl), 'CloudflareAPIClient() requires a fetch function');
        assert(isFunction(wait), 'CloudflareAPIClient() requires a wait function');
        assert(isFunction(now), 'CloudflareAPIClient() requires a now function');

        this.#accountId = accountId;
        this.#apiToken = apiToken;
        this.#fetch = fetchImpl;
        this.#wait = wait;
        this.#now = now;
    }

    /**
     * Asks Cloudflare whether the configured API token is usable at all.
     *
     * This is the only way to separate "the token is dead" from "the token
     * works but is not allowed to do this". Reports a verdict instead of
     * throwing, because it explains a failure that has already happened; an
     * unreachable Cloudflare yields `unknown` rather than masking that failure.
     *
     * @returns {Promise<TokenVerification>} What Cloudflare says about the token
     */
    async verifyToken() {
        const userVerification = await this.#verifyTokenAt(new URL(`${ BASE_URL }/user/tokens/verify`));

        if (userVerification.status !== 'invalid') {
            return userVerification;
        }

        // An account-owned token is refused by the user endpoint, so ask the
        // account endpoint before calling the token invalid.
        const accountVerification = await this.#verifyTokenAt(this.#accountUrl('tokens/verify'));

        return accountVerification.status === 'valid' ? accountVerification : userVerification;
    }

    async #verifyTokenAt(url) {
        let res;

        try {
            res = await this.#fetch(url, {
                method: 'GET',
                headers: { authorization: `Bearer ${ this.#apiToken }` },
            });
        } catch {
            return { status: 'unknown', detail: null, errors: [] };
        }

        const body = await readJsonBody(res);

        if (res.ok && body?.success) {
            const detail = body.result?.status ?? null;
            const isUsable = detail === null || detail === ACTIVE_TOKEN_STATUS;

            return {
                status: isUsable ? 'valid' : 'invalid',
                detail,
                errors: [],
            };
        }

        const errors = this.#redact(Array.isArray(body?.errors) ? body.errors : [], []);

        // Only an auth status means Cloudflare looked at the token and
        // refused it. A 5xx or a proxy error page says nothing about it.
        if (AUTH_STATUSES.includes(res.status)) {
            return { status: 'invalid', detail: null, errors };
        }

        return { status: 'unknown', detail: null, errors };
    }

    /**
     * Creates a Worker from the supplied configuration.
     * @param {Object} payload - Worker configuration accepted by Cloudflare
     * @param {string} payload.name - Worker name
     * @returns {Promise<Object>} Created Worker result
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async createWorker(payload) {
        assert(isPlainObject(payload), 'CloudflareAPIClient#createWorker() requires a payload');
        assertNonEmptyString(payload.name, 'CloudflareAPIClient#createWorker() requires a payload.name');

        const url = this.#accountUrl('workers/workers');

        return await this.#fetchResult(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
        });
    }

    /**
     * Retrieves Worker metadata, including its Durable Object references.
     * @param {string} workerId - Worker ID or name
     * @returns {Promise<Object>} Unwrapped Cloudflare Worker result
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async getWorker(workerId) {
        assertNonEmptyString(workerId, 'CloudflareAPIClient#getWorker() requires a workerId');

        return await this.#fetchResult(this.#accountUrl(`workers/workers/${ workerId }`), { method: 'GET' });
    }

    /**
     * Replaces a Worker's configuration.
     * @param {string} workerId - Worker ID or name
     * @param {Object} payload - Replacement Worker configuration accepted by Cloudflare
     * @returns {Promise<Object>} Updated Worker result
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async updateWorker(workerId, payload) {
        assertNonEmptyString(workerId, 'CloudflareAPIClient#updateWorker() requires a workerId');
        assert(isPlainObject(payload), 'CloudflareAPIClient#updateWorker() requires a payload');

        return await this.#fetchResult(this.#accountUrl(`workers/workers/${ workerId }`), {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
        });
    }

    /**
     * Lists a page of versions for a Worker, newest first.
     * @param {string} workerId - Worker ID or name
     * @param {Object} [options] - Pagination options
     * @param {number} [options.page=1] - Page number to fetch
     * @param {number} [options.per_page=3] - Number of versions per page
     * @returns {Promise<Array<Object>>} Unwrapped Worker version results
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async listWorkerVersions(workerId, options) {
        assertNonEmptyString(workerId, 'CloudflareAPIClient#listWorkerVersions() requires a workerId');
        assert(
            isUndefined(options) || isPlainObject(options),
            'CloudflareAPIClient#listWorkerVersions() options must be an object',
        );

        const { page = 1, per_page = 3 } = options ?? {};

        assert(
            Number.isInteger(page) && page > 0,
            'CloudflareAPIClient#listWorkerVersions() options.page must be a positive integer',
        );
        assert(
            Number.isInteger(per_page) && per_page > 0,
            'CloudflareAPIClient#listWorkerVersions() options.per_page must be a positive integer',
        );

        const url = this.#accountUrl(`workers/workers/${ workerId }/versions`);
        url.searchParams.set('page', String(page));
        url.searchParams.set('per_page', String(per_page));

        return await this.#fetchResult(url, { method: 'GET' });
    }

    /**
     * Retrieves one version of a Worker.
     * @see https://developers.cloudflare.com/api/resources/workers/subresources/beta/subresources/workers/subresources/versions/methods/get
     * @param {string} workerId - Worker ID or name
     * @param {string} versionId - Version identifier
     * @returns {Promise<Object>} Unwrapped Worker version result
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async getWorkerVersion(workerId, versionId) {
        assertNonEmptyString(workerId, 'CloudflareAPIClient#getWorkerVersion() requires a workerId');
        assertNonEmptyString(versionId, 'CloudflareAPIClient#getWorkerVersion() requires a versionId');

        const url = this.#accountUrl(`workers/workers/${ workerId }/versions/${ versionId }`);

        return await this.#fetchResult(url, { method: 'GET' });
    }

    /**
     * Creates a Worker version from modules, bindings, and runtime metadata.
     * @see https://developers.cloudflare.com/api/resources/workers/subresources/beta/subresources/workers/subresources/versions/methods/create
     * @param {string} workerName - Worker name
     * @param {Object} version - Version payload accepted by Cloudflare
     * @param {Object} [options] - Request options
     * @param {boolean} [options.deploy] - Whether to route all traffic to the new version
     * @param {boolean} [options.strictBindingsInheritance] - Reject unresolved inherited bindings
     * @returns {Promise<Object>} Created Worker version result
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async createWorkerVersion(workerName, version, options) {
        assertNonEmptyString(workerName, 'CloudflareAPIClient#createWorkerVersion() requires a workerName');
        assert(isPlainObject(version), 'CloudflareAPIClient#createWorkerVersion() requires a version');
        assert(
            isUndefined(options) || isPlainObject(options),
            'CloudflareAPIClient#createWorkerVersion() options must be an object',
        );
        assert(
            isUndefined(options?.deploy) || isBoolean(options.deploy),
            'CloudflareAPIClient#createWorkerVersion() options.deploy must be a boolean',
        );
        assert(
            isUndefined(options?.strictBindingsInheritance) || isBoolean(options.strictBindingsInheritance),
            'CloudflareAPIClient#createWorkerVersion() options.strictBindingsInheritance must be a boolean',
        );

        const url = this.#accountUrl(`workers/workers/${ workerName }/versions`);

        if (!isUndefined(options?.deploy)) {
            url.searchParams.set('deploy', String(options.deploy));
        }
        if (options?.strictBindingsInheritance) {
            url.searchParams.set('bindings_inherit', 'strict');
        }

        return await this.#fetchResult(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(version),
        });
    }

    /**
     * Creates a deployment for existing Worker versions. Never sends
     * Cloudflare's `force` parameter: a refused deployment is surfaced to the
     * operator rather than overridden.
     * @see https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/deployments/methods/create
     * @param {string} workerName - Worker name
     * @param {Object} deployment - Deployment strategy and versions accepted by Cloudflare
     * @returns {Promise<Object>} Created deployment result
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async createDeployment(workerName, deployment) {
        assertNonEmptyString(workerName, 'CloudflareAPIClient#createDeployment() requires a workerName');
        assert(isPlainObject(deployment), 'CloudflareAPIClient#createDeployment() requires a deployment');

        return await this.#fetchResult(this.#accountUrl(`workers/scripts/${ workerName }/deployments`), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(deployment),
        });
    }

    /**
     * Retrieves a Workers KV namespace.
     * @param {string} namespaceId - Workers KV namespace identifier
     * @returns {Promise<Object>} Unwrapped Workers KV namespace result
     * @throws {CloudflareApiError} When Cloudflare rejects the request; status 404 when it does not exist
     */
    async getKVNamespace(namespaceId) {
        assertNonEmptyString(namespaceId, 'CloudflareAPIClient#getKVNamespace() requires a namespaceId');

        return await this.#fetchResult(this.#accountUrl(`storage/kv/namespaces/${ namespaceId }`), { method: 'GET' });
    }

    /**
     * Retrieves a D1 database.
     * @param {string} databaseId - D1 database identifier
     * @returns {Promise<Object>} Unwrapped D1 database result
     * @throws {CloudflareApiError} When Cloudflare rejects the request; status 404 when it does not exist
     */
    async getD1Database(databaseId) {
        assertNonEmptyString(databaseId, 'CloudflareAPIClient#getD1Database() requires a databaseId');

        return await this.#fetchResult(this.#accountUrl(`d1/database/${ databaseId }`), { method: 'GET' });
    }

    /**
     * Retrieves an R2 bucket. Bucket names are unique only within a
     * jurisdiction, so a bucket in `eu` is not found without naming it.
     * @param {string} bucketName - R2 bucket name
     * @param {Object} [options] - Lookup options
     * @param {string} [options.jurisdiction] - Jurisdiction to look in, such as `eu`
     * @returns {Promise<Object>} Unwrapped R2 bucket result
     * @throws {CloudflareApiError} When Cloudflare rejects the request; status 404 when it does not exist
     */
    async getR2Bucket(bucketName, options) {
        assertNonEmptyString(bucketName, 'CloudflareAPIClient#getR2Bucket() requires a bucketName');
        assert(
            isUndefined(options) || isPlainObject(options),
            'CloudflareAPIClient#getR2Bucket() options must be an object',
        );

        const jurisdiction = options?.jurisdiction;
        const headers = {};

        // R2 selects a jurisdiction by request header rather than by path.
        if (!isUndefined(jurisdiction)) {
            assertNonEmptyString(jurisdiction, 'CloudflareAPIClient#getR2Bucket() jurisdiction must be a non-empty string');
            headers['cf-r2-jurisdiction'] = jurisdiction;
        }

        return await this.#fetchResult(this.#accountUrl(`r2/buckets/${ bucketName }`), { method: 'GET', headers });
    }

    /**
     * Lists every Workers KV namespace of the account, following every page.
     * @see https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/methods/list
     * @returns {Promise<Array<{ id: string, title: string }>>}
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async listKVNamespaces() {
        // KV's result_info has no total_pages: a short page is the last one.
        const namespaces = await this.#listPages('storage/kv/namespaces', {
            perPage: KV_PAGE_SIZE,
            isLastPage: (items) => items.length < KV_PAGE_SIZE,
        });

        return namespaces.map(({ id, title }) => ({ id, title }));
    }

    /**
     * Creates a Workers KV namespace.
     * @see https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/methods/create
     * @param {string} title - Namespace title, at most 512 characters
     * @returns {Promise<{ id: string, title: string }>}
     * @throws {CloudflareApiError} When Cloudflare rejects the request; status 400 for a title already in use
     */
    async createKVNamespace(title) {
        assertNonEmptyString(title, 'CloudflareAPIClient#createKVNamespace() requires a title');
        assert(
            title.length <= MAX_KV_TITLE_LENGTH,
            `CloudflareAPIClient#createKVNamespace() title must be at most ${ MAX_KV_TITLE_LENGTH } characters`,
        );

        const result = await this.#fetchResult(this.#accountUrl('storage/kv/namespaces'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title }),
        });

        return { id: result?.id, title: result?.title };
    }

    /**
     * Reads the account's workers.dev subdomain.
     * @see https://developers.cloudflare.com/api/resources/workers/subresources/subdomains/methods/get
     * @returns {Promise<?string>} The subdomain, or null when the account has none
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async getAccountSubdomain() {
        let result;

        try {
            result = await this.#fetchResult(this.#accountUrl('workers/subdomain'), { method: 'GET' });
        } catch (error) {
            // Cloudflare doesn't document the answer for an account with no
            // subdomain, so a 404 counts as none, like a null or empty one.
            if (error?.name === 'CloudflareApiError' && error.status === 404) {
                return null;
            }
            throw error;
        }

        return isString(result?.subdomain) && result.subdomain !== '' ? result.subdomain : null;
    }

    /**
     * Reads the id of a Worker script's newest version. Null is what lets
     * provisioning upload the placeholder, so only a 404 or an empty list
     * reads as null: any other answer throws.
     * @see https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/versions/methods/list
     * @param {string} scriptName - Worker name
     * @returns {Promise<?string>} The newest version's id, or null when the
     *     Worker doesn't exist or has no version (a 404 or an empty list)
     * @throws {CloudflareApiError} When Cloudflare rejects the request, or
     *     answers with a list this client can't read
     */
    async getLatestScriptVersionId(scriptName) {
        const url = this.#scriptUrl(scriptName, 'versions', 'getLatestScriptVersionId');
        url.searchParams.set('page', '1');
        url.searchParams.set('per_page', '1');

        let result;

        try {
            result = await this.#fetchResult(url, { method: 'GET' });
        } catch (error) {
            if (error?.name === 'CloudflareApiError' && error.status === 404) {
                return null;
            }
            throw error;
        }

        const items = result?.items;

        if (Array.isArray(items) && items.length === 0) {
            return null;
        }

        // "The first version in the list is the latest version."
        const id = Array.isArray(items) ? items[0]?.id : null;

        if (!isNonEmptyString(id)) {
            const redactedUrl = this.#redact(url.href, []);

            throw new CloudflareApiError(
                `Cloudflare answered GET ${ redactedUrl } with a list of versions kixx-dev can't read, `
                + 'so it can\'t tell whether the Worker has code',
                { status: 200, method: 'GET', url: redactedUrl },
            );
        }

        return id;
    }

    /**
     * Lists a Worker script's deployments, newest first. The first is the one
     * serving traffic.
     * @see https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/deployments/methods/list
     * @param {string} scriptName - Worker name
     * @returns {Promise<Array<{ id: string, versions: Array<{ version_id: string, percentage: number }> }>>}
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async listScriptDeployments(scriptName) {
        const url = this.#scriptUrl(scriptName, 'deployments', 'listScriptDeployments');
        const result = await this.#fetchResult(url, { method: 'GET' });

        return Array.isArray(result?.deployments) ? result.deployments : [];
    }

    /**
     * Lists the names of a Worker script's secrets. Never reads a value.
     * @see https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/secrets/methods/list
     * @param {string} scriptName - Worker name
     * @returns {Promise<string[]>} Secret names, sorted
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async listScriptSecretNames(scriptName) {
        const url = this.#scriptUrl(scriptName, 'secrets', 'listScriptSecretNames');
        const result = await this.#fetchResult(url, { method: 'GET' });

        if (!Array.isArray(result)) {
            return [];
        }

        return result.map((entry) => entry?.name).filter(isNonEmptyString).sort();
    }

    /**
     * Sets one or more secrets on a Worker script in one write, which makes
     * one version. Secrets left out are unchanged; nothing is deleted. This
     * is the client's only secret write.
     * @see https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/secrets/
     * @param {string} scriptName - Worker name
     * @param {Object<string, string>} secrets - Secret name to its text; never empty
     * @returns {Promise<string[]>} The secret names Cloudflare reports, sorted
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async patchScriptSecrets(scriptName, secrets) {
        const url = this.#scriptUrl(scriptName, 'secrets-bulk', 'patchScriptSecrets');

        assert(isRecord(secrets), 'CloudflareAPIClient#patchScriptSecrets() requires a secrets object');

        const names = Object.keys(secrets);
        assert(names.length > 0, 'CloudflareAPIClient#patchScriptSecrets() requires at least one secret');

        // No prototype: a secret named "__proto__" is a key like any other.
        const body = Object.create(null);
        const texts = [];

        for (const name of names) {
            assertNonEmptyString(name, 'CloudflareAPIClient#patchScriptSecrets() requires secret names');
            // Never send null: in a merge patch it deletes the secret. The
            // message names no value.
            assert(
                isString(secrets[name]) && secrets[name] !== '',
                'CloudflareAPIClient#patchScriptSecrets() requires a non-empty text for each secret',
            );

            body[name] = { name, text: secrets[name], type: 'secret_text' };
            texts.push(secrets[name]);
        }

        const result = await this.#fetchResult(url, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ secrets: body }),
        }, texts);

        return isRecord(result) ? Object.keys(result).sort() : [];
    }

    /**
     * Uploads a Worker script as ES modules, which creates the Worker when it
     * is missing, and creates a version deployed to 100% of traffic.
     * @see https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update
     * @param {string} scriptName - Worker name
     * @param {Object} upload
     * @param {Object} upload.metadata - Upload metadata (`main_module`, `compatibility_date`, `bindings`)
     * @param {Array<{ name: string, content: string, contentType: string }>} upload.modules - The module parts
     * @returns {Promise<Object>} Cloudflare's script result
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async uploadScript(scriptName, upload) {
        const url = this.#scriptUrl(scriptName, null, 'uploadScript');
        const { metadata, modules } = upload ?? {};

        assert(isPlainObject(metadata), 'CloudflareAPIClient#uploadScript() requires metadata');
        assert(Array.isArray(modules) && modules.length > 0, 'CloudflareAPIClient#uploadScript() requires modules');

        const form = new FormData();
        form.append('metadata', new Blob([ JSON.stringify(metadata) ], { type: 'application/json' }), 'metadata.json');

        for (const module of modules) {
            assertNonEmptyString(module?.name, 'CloudflareAPIClient#uploadScript() requires a module name');
            assert(isString(module.content), 'CloudflareAPIClient#uploadScript() requires module content');
            assertNonEmptyString(module.contentType, 'CloudflareAPIClient#uploadScript() requires a module contentType');

            form.append(module.name, new Blob([ module.content ], { type: module.contentType }), module.name);
        }

        // Secret bindings carry values: keep them out of any error.
        const texts = (Array.isArray(metadata.bindings) ? metadata.bindings : [])
            .filter((binding) => binding?.type === 'secret_text' && isString(binding.text))
            .map((binding) => binding.text);

        // No content-type header: fetch sets it with the multipart boundary.
        return await this.#fetchResult(url, { method: 'PUT', body: form }, texts);
    }

    /**
     * Reads whether a Worker script is served on workers.dev.
     * @see https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/subdomain/methods/get
     * @param {string} scriptName - Worker name
     * @returns {Promise<{ enabled: boolean, previews_enabled: boolean }>}
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async getScriptSubdomain(scriptName) {
        const url = this.#scriptUrl(scriptName, 'subdomain', 'getScriptSubdomain');
        const result = await this.#fetchResult(url, { method: 'GET' });

        return { enabled: result?.enabled === true, previews_enabled: result?.previews_enabled === true };
    }

    /**
     * Serves a Worker script on workers.dev.
     * @see https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/subdomain/methods/create
     * @param {string} scriptName - Worker name
     * @returns {Promise<{ enabled: boolean, previews_enabled: boolean }>}
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async enableScriptSubdomain(scriptName) {
        const url = this.#scriptUrl(scriptName, 'subdomain', 'enableScriptSubdomain');
        const result = await this.#fetchResult(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: true }),
        });

        return { enabled: result?.enabled === true, previews_enabled: result?.previews_enabled === true };
    }

    /**
     * Lists every Durable Object namespace of the account, following every page.
     * @see https://developers.cloudflare.com/api/resources/durable_objects/subresources/namespaces/methods/list
     * @returns {Promise<Array<{ id: string, class: string, name: string, script: string, use_sqlite: boolean }>>}
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async listDurableObjectNamespaces() {
        return await this.#listPages('workers/durable_objects/namespaces', {
            perPage: DURABLE_OBJECT_PAGE_SIZE,
            isLastPage: isLastPageByTotal,
        });
    }

    /**
     * Finds the account's zones with an exact name.
     * @see https://developers.cloudflare.com/api/resources/zones/methods/list
     * @param {string} name - Zone name, such as `example.com`
     * @returns {Promise<Array<{ id: string, name: string, status: string, account: { id: string } }>>}
     *     Only zones of this client's account
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async findZones(name) {
        assertNonEmptyString(name, 'CloudflareAPIClient#findZones() requires a name');

        const url = new URL(`${ BASE_URL }/zones`);
        url.searchParams.set('name', name);
        url.searchParams.set('account.id', this.#accountId);
        url.searchParams.set('per_page', String(ZONE_PAGE_SIZE));

        const result = await this.#fetchResult(url, { method: 'GET' });
        const zones = Array.isArray(result) ? result : [];

        // The account.id query form isn't in the reference, so filter here too.
        return zones.filter((zone) => zone?.account?.id === this.#accountId);
    }

    /**
     * Lists the DNS records of any type at exactly one hostname.
     * @see https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/list
     * @param {string} zoneId - Zone identifier
     * @param {string} hostname - Full hostname
     * @returns {Promise<Array<{ id: string, name: string, type: string }>>}
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async listDnsRecords(zoneId, hostname) {
        assertNonEmptyString(zoneId, 'CloudflareAPIClient#listDnsRecords() requires a zoneId');
        assertNonEmptyString(hostname, 'CloudflareAPIClient#listDnsRecords() requires a hostname');

        const records = await this.#listPages(null, {
            baseUrl: `${ BASE_URL }/zones/${ encodeURIComponent(zoneId) }/dns_records`,
            query: { 'name.exact': hostname },
            perPage: DNS_PAGE_SIZE,
            isLastPage: isLastPageByTotal,
        });

        return records.map(({ id, name, type }) => ({ id, name, type }));
    }

    /**
     * Lists the account's Worker custom domains for one hostname.
     * @see https://developers.cloudflare.com/api/resources/workers/subresources/domains/methods/list
     * @param {Object} filter
     * @param {string} filter.hostname - Full hostname
     * @returns {Promise<Array<{ id: string, hostname: string, service: string, zone_id: string, zone_name: string }>>}
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async listWorkerDomains(filter) {
        const { hostname } = filter ?? {};

        assertNonEmptyString(hostname, 'CloudflareAPIClient#listWorkerDomains() requires a hostname');

        const url = this.#accountUrl('workers/domains');
        url.searchParams.set('hostname', hostname);

        const result = await this.#fetchResult(url, { method: 'GET' });

        return Array.isArray(result) ? result : [];
    }

    /**
     * Attaches a hostname to a Worker as a custom domain. Cloudflare creates
     * the DNS record.
     * @see https://developers.cloudflare.com/api/resources/workers/subresources/domains/methods/update
     * @param {Object} domain
     * @param {string} domain.hostname - Full hostname
     * @param {string} domain.service - Worker name
     * @param {string} domain.zoneId - The hostname's zone
     * @returns {Promise<Object>} Cloudflare's domain result
     * @throws {CloudflareApiError} When Cloudflare rejects the request
     */
    async attachWorkerDomain(domain) {
        const { hostname, service, zoneId } = domain ?? {};

        assertNonEmptyString(hostname, 'CloudflareAPIClient#attachWorkerDomain() requires a hostname');
        assertNonEmptyString(service, 'CloudflareAPIClient#attachWorkerDomain() requires a service');
        assertNonEmptyString(zoneId, 'CloudflareAPIClient#attachWorkerDomain() requires a zoneId');

        return await this.#fetchResult(this.#accountUrl('workers/domains'), {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ hostname, service, zone_id: zoneId }),
        });
    }

    #accountUrl(pathname) {
        return new URL(`${ BASE_URL }/accounts/${ this.#accountId }/${ pathname }`);
    }

    #scriptUrl(scriptName, subpath, methodName) {
        assertNonEmptyString(scriptName, `CloudflareAPIClient#${ methodName }() requires a scriptName`);

        const pathname = `workers/scripts/${ encodeURIComponent(scriptName) }`;

        return this.#accountUrl(subpath ? `${ pathname }/${ subpath }` : pathname);
    }

    // Follows pages until `isLastPage` says so, and refuses to read more
    // than MAX_PAGES.
    async #listPages(pathname, options) {
        const { baseUrl, query = {}, perPage, isLastPage } = options;
        const items = [];

        for (let page = 1; page <= MAX_PAGES; page += 1) {
            const url = baseUrl ? new URL(baseUrl) : this.#accountUrl(pathname);

            for (const [ key, value ] of Object.entries(query)) {
                url.searchParams.set(key, value);
            }
            url.searchParams.set('page', String(page));
            url.searchParams.set('per_page', String(perPage));

            // eslint-disable-next-line no-await-in-loop
            const { result, result_info: resultInfo } = await this.#fetchEnvelope(url, { method: 'GET' }, []);
            const pageItems = Array.isArray(result) ? result : [];

            items.push(...pageItems);

            if (isLastPage(pageItems, resultInfo, page)) {
                return items;
            }
        }

        throw new Error(`Cloudflare listed more than ${ MAX_PAGES } pages of ${ pathname ?? baseUrl }; kixx-dev stopped reading`);
    }

    async #fetchResult(url, init, sensitiveValues = []) {
        const { result } = await this.#fetchEnvelope(url, init, sensitiveValues);
        return result;
    }

    // Sends one request by the transport rules in the class comment, and
    // resolves the successful envelope.
    async #fetchEnvelope(url, init, sensitiveValues) {
        const { method } = init;
        const headers = {
            authorization: `Bearer ${ this.#apiToken }`,
            ...init.headers,
        };
        const maxAttempts = method === 'GET' ? READ_RETRY_DELAYS_MS.length + 1 : 1;
        const redactedUrl = this.#redact(url.href, sensitiveValues);

        let res;

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            const isLastAttempt = attempt === maxAttempts;

            try {
                // eslint-disable-next-line no-await-in-loop
                res = await this.#fetch(url, { ...init, headers });
            } catch {
                if (!isLastAttempt) {
                    // eslint-disable-next-line no-await-in-loop
                    await this.#wait(READ_RETRY_DELAYS_MS[attempt - 1]);
                    continue;
                }

                // The cause is left off: a fetch implementation's error may
                // describe the request it was given.
                throw new CloudflareUnreachableError(
                    `Could not reach Cloudflare (${ method } ${ this.#redact(url.pathname, sensitiveValues) }`
                    + `, ${ attempt } ${ attempt === 1 ? 'try' : 'tries' }). Check your connection; `
                    + 'running the command again is safe.',
                );
            }

            if (res.status === 429) {
                const retryAfterMs = parseRetryAfter(res.headers?.get?.('retry-after'), this.#now());
                const retryAfterSeconds = retryAfterMs === null ? null : Math.ceil(retryAfterMs / 1000);
                const wait = retryAfterSeconds === null ? 'about five minutes' : `${ retryAfterSeconds } seconds`;

                throw new CloudflareRateLimitedError(
                    `Cloudflare's API rate limit was reached, so it refuses this token's requests for a while. `
                    + `Wait ${ wait }, then run this again.`,
                    { data: { retryAfterSeconds } },
                );
            }

            if (res.status >= 500 && !isLastAttempt) {
                // eslint-disable-next-line no-await-in-loop
                await discardBody(res);
                // eslint-disable-next-line no-await-in-loop
                await this.#wait(READ_RETRY_DELAYS_MS[attempt - 1]);
                continue;
            }

            break;
        }

        if (!res.ok) {
            const text = this.#redact(await res.text(), sensitiveValues);
            const details = text ? `: ${ text }` : '';

            // Spend one extra request, on the failure path only, to learn
            // whether the operator must replace the token or widen it.
            let tokenStatus = null;
            if (AUTH_STATUSES.includes(res.status)) {
                const verification = await this.verifyToken();
                tokenStatus = verification.status;
            }

            throw new CloudflareApiError(
                `Unexpected HTTP status ${ res.status } from ${ method } ${ redactedUrl }${ details }`,
                {
                    status: res.status,
                    errors: parseErrorEnvelope(text),
                    method,
                    url: redactedUrl,
                    tokenStatus,
                },
            );
        }

        const body = await readJsonBody(res);

        if (!isPlainObject(body)) {
            throw new CloudflareApiError(
                `Cloudflare answered ${ method } ${ redactedUrl } with a body that is not a JSON envelope`,
                { status: res.status, method, url: redactedUrl },
            );
        }

        const { success, errors, messages } = body;

        if (success) {
            return body;
        }

        let message = 'No error message provided';
        if (Array.isArray(errors) && errors.length > 0 && errors[0].message) {
            message = errors[0].message;
        } else if (Array.isArray(messages) && messages.length > 0 && messages[0].message) {
            message = messages[0].message;
        }

        throw new CloudflareApiError(
            `API error "${ this.#redact(message, sensitiveValues) }" from ${ method } ${ redactedUrl }`,
            {
                status: res.status,
                errors: this.#redact(Array.isArray(errors) ? errors : [], sensitiveValues),
                method,
                url: redactedUrl,
            },
        );
    }

    // Cloudflare does not echo the token or a secret today, but an error
    // message is printed and may be pasted into a bug report, so never trust
    // that. The longest value goes first, so one that holds another is
    // removed whole.
    #redact(value, sensitiveValues) {
        const secrets = [ this.#apiToken, ...sensitiveValues ]
            .filter((secret) => isString(secret) && secret !== '')
            .sort((a, b) => b.length - a.length);

        return redactValue(value, secrets);
    }
}

function redactValue(value, secrets) {
    if (isString(value)) {
        let redacted = value;

        for (const secret of secrets) {
            redacted = redacted.split(secret).join(REDACTED);
        }

        return redacted;
    }

    if (Array.isArray(value)) {
        return value.map((entry) => redactValue(entry, secrets));
    }

    if (isPlainObject(value)) {
        const redacted = {};
        for (const [ key, entry ] of Object.entries(value)) {
            redacted[key] = redactValue(entry, secrets);
        }
        return redacted;
    }

    return value;
}

// Not kixx-assert's isPlainObject(): it is false for an object with an own
// "constructor" key, and "constructor" may name a secret.
function isRecord(value) {
    if (!isObjectNotNull(value) || Array.isArray(value)) {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

// Most of Cloudflare's lists report total_pages. A list without it has one page.
function isLastPageByTotal(_items, resultInfo, page) {
    const totalPages = resultInfo?.total_pages;

    return !Number.isInteger(totalPages) || page >= totalPages;
}

// A response retried is read to its end, so the connection can be reused.
async function discardBody(res) {
    try {
        await res.arrayBuffer();
    } catch {
        // Nothing to do: the body was unreadable.
    }
}

function delay(milliseconds) {
    return new Promise((resolve) => {
        setTimeout(resolve, milliseconds);
    });
}

// Reads a body expected to be a Cloudflare envelope that may be anything,
// including an HTML error page from a proxy. Returns null rather than throwing.
async function readJsonBody(res) {
    let text;

    try {
        text = await res.text();
    } catch {
        return null;
    }

    if (!text) {
        return null;
    }

    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

// Cloudflare sends its envelope with non-2xx responses too. Lifting the errors
// array out lets a caller branch on a Cloudflare error code.
function parseErrorEnvelope(text) {
    if (!text) {
        return [];
    }

    let body;

    try {
        body = JSON.parse(text);
    } catch {
        return [];
    }

    return Array.isArray(body?.errors) ? body.errors : [];
}
