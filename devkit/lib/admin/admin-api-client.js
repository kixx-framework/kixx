/**
 * Client for the Kixx Admin API. It owns the wire format: nothing above it
 * knows HTTP.
 *
 * The migrations, jobs, and media endpoints are authenticated by the deploy key
 * (`Authorization: Bearer <key>`). Accepting an invite is authenticated by
 * the invite token instead, so a client made without a deploy key can still
 * accept one.
 *
 * It throws `AdminApiError`, or a subclass named after the server's error
 * code, for every answer that is not a success, and decides nothing about
 * what an answer means to the user.
 * @module admin-api-client
 */

import {
    assert,
    assertNonEmptyString,
    isFunction,
    isNonEmptyString,
    isString,
    isUndefined,
} from '../vendor/kixx-assert/mod.js';

import { parseRetryAfter } from '../parse-retry-after.js';
import AdminApiError, { createAdminApiError } from './admin-api-error.js';

const JSON_API_CONTENT_TYPE = 'application/vnd.api+json';
const MAX_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 100;
// Bounds a server's Retry-After so one bad hint cannot stall a command.
const MAX_RETRY_AFTER_MS = 30000;
// Spreads out concurrent requests that all received the same Retry-After.
const RETRY_AFTER_JITTER_MS = 1000;
// The server's answer to too many requests with a wrong deploy key. Sending
// the same key again can't help, and each wrong-key request counts against
// the address, so it is never retried.
const TOO_MANY_FAILED_ATTEMPTS = 'TooManyFailedAttempts';


/**
 * Sends Admin API requests to one application environment.
 *
 * Read requests (`GET`) and media uploads retry on 429 and 5xx answers and on
 * network failures. An upload is a `POST`, but it is idempotent: the server
 * stores a file by its content. The other `POST` requests retry on 429 only: a 5xx answer or a
 * network failure on a write surfaces at once, because
 * `POST /migrations/:id/run` changes the migration ledger and
 * `POST /jobs/:id/retry` queues a job, and the client must not rely on a
 * migration or a job being idempotent to cover its own retries.
 * A 429 honors the server's `Retry-After`.
 */
export default class AdminAPIClient {

    #baseUrl;
    #deployKey;
    #fetch;
    #wait;
    #random;
    #now;

    /**
     * @param {Object} options - Client configuration
     * @param {string} options.origin - The environment's site origin
     * @param {string} [options.deployKey] - The environment's deploy key; required by the migrations, jobs, and media methods. Never printed
     * @param {typeof fetch} [options.fetch] - Fetch implementation
     * @param {(milliseconds: number) => Promise<void>} [options.wait] - Retry wait implementation
     * @param {() => number} [options.random] - Retry jitter source
     * @param {() => number} [options.now] - Current time in epoch milliseconds, for HTTP-date `Retry-After` values
     */
    constructor(options) {
        const {
            origin,
            deployKey,
            fetch: fetchImpl = globalThis.fetch,
            wait = delay,
            random = Math.random,
            now = Date.now,
        } = options ?? {};

        assertNonEmptyString(origin, 'AdminAPIClient() requires an origin');
        assert(isUndefined(deployKey) || isNonEmptyString(deployKey), 'AdminAPIClient() deployKey must be a non-empty string');
        assert(isFunction(fetchImpl), 'AdminAPIClient() requires a fetch function');
        assert(isFunction(wait), 'AdminAPIClient() requires a wait function');
        assert(isFunction(random), 'AdminAPIClient() requires a random function');
        assert(isFunction(now), 'AdminAPIClient() requires a now function');

        this.#baseUrl = new URL('/admin-api/v1/', origin);
        this.#deployKey = deployKey;
        this.#fetch = fetchImpl;
        this.#wait = wait;
        this.#random = random;
        this.#now = now;
    }

    /**
     * Lists every declared migration with its ledger status, in id order.
     * @returns {Promise<Object[]>} One record per migration: `id` and the attributes the server sent
     */
    async listMigrations() {
        const response = await this.#request('migrations', {
            isWrite: false,
            authorization: this.#deployKeyAuthorization('listMigrations()'),
        });

        assert(Array.isArray(response.data), 'listMigrations() expected a list of resources');

        return response.data.map(resourceRecord);
    }

    /**
     * Runs one bounded batch of a migration.
     * @param {string} id - Migration id
     * @param {Object} [options] - Batch options
     * @param {boolean} [options.dryRun] - Preview the batch without writing anything
     * @param {boolean} [options.force] - Restart an applied or failed real run from the beginning
     * @param {?string} [options.cursor] - Dry-run cursor from a prior batch
     * @returns {Promise<Object>} `done`, `cursor`, `stats`, `status`, and `dryRun`
     * @throws {AssertionError} When `dryRun` and `force` are both `true`
     * @throws {MigrationAlreadyAppliedError} When rerunning an applied migration without `force`
     * @throws {MigrationCursorConflictError} When the stored ledger cursor is invalid; restart with `force`
     * @throws {MigrationConcurrencyError} When another run advanced the migration first
     */
    async runMigration(id, options) {
        const { dryRun, force, cursor } = options ?? {};

        assertNonEmptyString(id, 'runMigration() requires a migration id');
        assert(!(dryRun && force), 'runMigration() cannot pass both dryRun and force');

        const authorization = this.#deployKeyAuthorization('runMigration()');
        const attributes = {};

        if (!isUndefined(dryRun)) {
            attributes.dryRun = dryRun;
        }
        if (!isUndefined(force)) {
            attributes.force = force;
        }
        if (!isUndefined(cursor)) {
            attributes.cursor = cursor;
        }

        const response = await this.#request(`migrations/${ encodeURIComponent(id) }/run`, {
            method: 'POST',
            isWrite: true,
            authorization,
            body: JSON.stringify({ data: { type: 'MigrationRun', attributes } }),
            headers: { 'content-type': JSON_API_CONTENT_TYPE },
        });

        return { ...response.data.attributes };
    }

    /**
     * Lists one page of jobs, newest first.
     * @param {Object} [filters] - Sent as given; the server checks them
     * @param {string} [filters.status] - Only jobs with this status
     * @param {string} [filters.name] - Only jobs with this name
     * @param {string} [filters.limit] - The most jobs on the page
     * @param {string} [filters.cursor] - The cursor a prior page returned
     * @returns {Promise<{jobs: Object[], cursor: ?string}>} Each job's `id` and the attributes the server sent; `cursor` is null on the last page
     */
    async listJobs(filters) {
        const query = new URLSearchParams();

        for (const name of [ 'status', 'name', 'limit', 'cursor' ]) {
            const value = filters?.[name];

            if (!isUndefined(value)) {
                query.set(name, value);
            }
        }

        const response = await this.#request(query.size > 0 ? `jobs?${ query }` : 'jobs', {
            isWrite: false,
            authorization: this.#deployKeyAuthorization('listJobs()'),
        });

        assert(Array.isArray(response.data), 'listJobs() expected a list of resources');

        return { jobs: response.data.map(resourceRecord), cursor: response.meta?.cursor ?? null };
    }

    /**
     * Reads one job.
     * @param {string} id - Job id
     * @returns {Promise<Object>} `id` and the attributes the server sent
     * @throws {AdminApiError} When no job has the id (404)
     */
    async getJob(id) {
        assertNonEmptyString(id, 'getJob() requires a job id');

        const response = await this.#request(`jobs/${ encodeURIComponent(id) }`, {
            isWrite: false,
            authorization: this.#deployKeyAuthorization('getJob()'),
        });

        return resourceRecord(response.data);
    }

    /**
     * Queues a failed job again. Sent once: after a 5xx answer or a network
     * failure, the server may have queued it.
     * @param {string} id - Job id
     * @returns {Promise<Object>} The queued job: `id` and the attributes the server sent
     * @throws {AdminApiError} When no job has the id (404) or the job can't be retried (409)
     */
    async retryJob(id) {
        assertNonEmptyString(id, 'retryJob() requires a job id');

        const response = await this.#request(`jobs/${ encodeURIComponent(id) }/retry`, {
            method: 'POST',
            isWrite: true,
            authorization: this.#deployKeyAuthorization('retryJob()'),
        });

        return resourceRecord(response.data);
    }

    /**
     * Lists the declared schedules, by name.
     * @returns {Promise<Object[]>} Each schedule's `id`, its job's name, and the attributes the server sent
     */
    async listJobSchedules() {
        const response = await this.#request('jobs/schedules', {
            isWrite: false,
            authorization: this.#deployKeyAuthorization('listJobSchedules()'),
        });

        assert(Array.isArray(response.data), 'listJobSchedules() expected a list of resources');

        return response.data.map(resourceRecord);
    }

    /**
     * Uploads one image as the site's media.
     * @param {ArrayBuffer|Uint8Array} bytes - The file's bytes
     * @returns {Promise<{id: string, path: string, contentType: string, size: number, created: boolean}>} `created` is false when the site already had the file
     * @throws {AdminApiError} When the site refuses the file (413 or 415) or fails
     */
    async uploadMedia(bytes) {
        assert(bytes, 'uploadMedia() requires the bytes of a file');

        const { data, status } = await this.#request('media', {
            method: 'POST',
            isWrite: false,
            authorization: this.#deployKeyAuthorization('uploadMedia()'),
            body: bytes,
            headers: { 'content-type': 'application/octet-stream' },
        });

        // 201 means stored now, and 200 means it was already there.
        return { id: data.id, ...data.attributes, created: status === 201 };
    }

    /**
     * Redeems a one-time invite token to create the admin account it grants.
     * @param {string} inviteToken - Bearer invite token
     * @param {Object} account - New account attributes
     * @param {string} account.emailAddress - New account email address
     * @param {string} account.password - New account password, 12 to 256 characters
     * @returns {Promise<Object>} Created account id, email address, and creation date
     * @throws {InvalidInviteError} When the token is unknown, expired, revoked, or already used
     * @throws {NewUserConflictError} When an admin already exists for the email; the invite is not consumed
     * @throws {InviteSpentInEmailRaceError} When a concurrent signup claimed the email; the invite is consumed
     */
    async acceptInvite(inviteToken, account) {
        const { emailAddress, password } = account ?? {};

        assertNonEmptyString(inviteToken);
        assertNonEmptyString(emailAddress);
        assertNonEmptyString(password);

        const response = await this.#request('users/invite', {
            method: 'POST',
            isWrite: true,
            authorization: `Bearer ${ inviteToken }`,
            body: JSON.stringify({
                data: {
                    type: 'AdminUser',
                    attributes: { emailAddress, password },
                },
            }),
            headers: { 'content-type': JSON_API_CONTENT_TYPE },
            redact: [ inviteToken, password ],
        });

        return {
            adminUserId: response.data.id,
            ...response.data.attributes,
        };
    }

    #deployKeyAuthorization(caller) {
        assert(isNonEmptyString(this.#deployKey), `${ caller } requires a client made with a deploy key`);
        return `Bearer ${ this.#deployKey }`;
    }

    async #request(endpoint, options) {
        const {
            method = 'GET',
            isWrite,
            authorization,
            headers,
            body,
            redact = [],
        } = options;

        const url = new URL(endpoint, this.#baseUrl);
        const secrets = [ this.#deployKey, ...redact ];
        const requestHeaders = { authorization, ...headers };

        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
            let response;

            try {
                response = await this.#fetch(url, { method, headers: requestHeaders, body });
            } catch {
                if (!isWrite && attempt < MAX_ATTEMPTS) {
                    await this.#waitBeforeRetry(attempt);
                    continue;
                }

                // The failure's own text is left out: it is not ours, and
                // may quote the request.
                throw new AdminApiError(
                    `Admin API network request failed after ${ attempt } `
                    + `${ attempt === 1 ? 'attempt' : 'attempts' }: ${ method } ${ url.href }`,
                    { status: null, method, url: url.href, attempts: attempt },
                );
            }

            // Read before deciding: the error code says whether a 429 is
            // worth sending again.
            const text = await response.text();
            const document = parseJson(text);

            if (attempt < MAX_ATTEMPTS && isRetryable(response.status, document, isWrite)) {
                await this.#waitBeforeRetryingResponse(response, attempt);
                continue;
            }

            return this.#readResponse(response, text, document, { method, url, attempt, secrets });
        }
    }

    async #waitBeforeRetry(attempt) {
        const exponentialDelay = RETRY_BASE_DELAY_MS * (2 ** (attempt - 1));
        const jitteredDelay = exponentialDelay * (0.5 + this.#random());
        await this.#wait(jitteredDelay);
    }

    async #waitBeforeRetryingResponse(response, attempt) {
        const retryAfterMs = this.#readRetryAfter(response);

        if (retryAfterMs !== null) {
            // Never wait less than the (capped) delay the server asked for.
            const delayMs = Math.min(retryAfterMs, MAX_RETRY_AFTER_MS) + (this.#random() * RETRY_AFTER_JITTER_MS);
            await this.#wait(delayMs);
            return;
        }

        await this.#waitBeforeRetry(attempt);
    }

    // Milliseconds, or null when the response names no delay.
    #readRetryAfter(response) {
        // Test fakes and unusual fetch implementations may omit headers.
        return parseRetryAfter(response.headers?.get?.('retry-after'), this.#now());
    }

    #readResponse(response, text, document, request) {
        const { method, url, attempt, secrets } = request;

        if (!response.ok) {
            const errors = redactValue(readErrors(document), secrets);
            const message = redactValue(
                `Admin API returned HTTP ${ response.status } from ${ method } ${ url.href }`
                + formatErrorsSuffix(errors, text),
                secrets,
            );
            const retryAfterMs = this.#readRetryAfter(response);

            throw createAdminApiError(message, {
                status: response.status,
                errors,
                method,
                url: url.href,
                attempts: attempt,
                retryAfterSeconds: retryAfterMs === null ? null : Math.ceil(retryAfterMs / 1000),
            });
        }

        if (!document?.data) {
            throw new AdminApiError(
                `Admin API returned an invalid JSON:API document from ${ method } ${ url.href }`,
                { status: response.status, method, url: url.href, attempts: attempt },
            );
        }

        // A server that echoes the key must not get it printed.
        const [ data, meta ] = redactValue([ document.data, document.meta ], [ this.#deployKey ]);

        return { data, meta, status: response.status };
    }
}

function resourceRecord(resource) {
    return { id: resource.id, ...resource.attributes };
}

function isRetryable(status, document, isWrite) {
    if (status === 429) {
        return readErrors(document)[0]?.code !== TOO_MANY_FAILED_ATTEMPTS;
    }
    return !isWrite && status >= 500;
}

function readErrors(document) {
    return Array.isArray(document?.errors) ? document.errors : [];
}

function formatErrorsSuffix(errors, text) {
    if (errors.length > 0) {
        return `\n${ errors.map(formatJsonApiError).join('\n') }`;
    }
    if (/^\s*</.test(text)) {
        // Not ours: a platform's error page. Its markup helps no one.
        return ': an HTML page, not an Admin API answer.';
    }
    if (text) {
        return `\n${ text }`;
    }
    return '';
}

function formatJsonApiError(error, index) {
    const parts = [ `Error ${ index + 1 }:` ];

    if (error.status) {
        parts.push(`status ${ error.status }`);
    }
    if (error.code) {
        parts.push(`code ${ error.code }`);
    }
    if (error.detail) {
        parts.push(error.detail);
    }
    if (error.source) {
        parts.push(`source ${ JSON.stringify(error.source) }`);
    }

    return parts.join(' ');
}

function parseJson(text) {
    if (!text) {
        return null;
    }

    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

// Replaces each secret in every string of a JSON value. A server that echoes
// a request must not put a secret in an error.
function redactValue(value, secrets) {
    if (isString(value)) {
        return secrets
            .filter(isNonEmptyString)
            .reduce((result, secret) => result.split(secret).join('[redacted]'), value);
    }

    if (Array.isArray(value)) {
        return value.map((item) => redactValue(item, secrets));
    }

    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([ key, item ]) => {
            return [ redactValue(key, secrets), redactValue(item, secrets) ];
        }));
    }

    return value;
}

function delay(milliseconds) {
    return new Promise((resolve) => {
        setTimeout(resolve, milliseconds);
    });
}
