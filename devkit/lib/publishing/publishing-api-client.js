/**
 * Authenticated client for the Kixx Publishing API, build assignment
 * protocol 4. It owns the wire format: nothing above it knows HTTP.
 *
 * It throws `PublishingApiError` for every answer that is not a success,
 * and decides nothing about what an answer means to the user:
 * `translateApiError()` does.
 * @module publishing-api-client
 */

import {
    assert,
    assertArray,
    assertNonEmptyString,
    isBoolean,
    isFunction,
    isNonEmptyString,
    isString,
    isUndefined,
} from '../vendor/kixx-assert/mod.js';

import { parseRetryAfter } from '../parse-retry-after.js';
import PublishingApiError from './publishing-api-error.js';

const JSON_API_CONTENT_TYPE = 'application/vnd.api+json';
const MAX_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 100;
// A 503 means the server is overloaded; a fast retry only adds to the load.
const OVERLOADED_RETRY_BASE_DELAY_MS = 1000;
// A 404 that isn't JSON never reached the app: a new workers.dev address
// routes to its Worker only after some seconds.
const UNROUTED_RETRY_BASE_DELAY_MS = 1000;
// Bounds a server's Retry-After so one bad hint cannot stall a publish.
const MAX_RETRY_AFTER_MS = 30000;
// Spreads out concurrent uploads that all received the same Retry-After.
const RETRY_AFTER_JITTER_MS = 1000;
// The server's answer to too many requests with a wrong deploy key. Waiting
// and sending the same key again can't help, and each wrong-key request
// counts against the address, so it is never retried.
const TOO_MANY_FAILED_ATTEMPTS = 'TooManyFailedAttempts';

const BUILD_NOT_FOUND = 'BuildNotFound';

const INTENTS = Object.freeze([ 'prestage', 'publish' ]);

/**
 * @typedef {Object} BuildRecord
 * @property {string} buildId
 * @property {string} releaseId - The Release the build serves
 * @property {string} assignedAt
 * @property {string} assignmentId - What the next write must quote as `expectedAssignmentId`
 * @property {{revision: string, fingerprint: string}|null} code - The code the build was staged for
 * @property {string|null} liveSourceRevision - The commit the content was published from
 */

/**
 * @typedef {Object} BuildAssignment
 * @property {'prestage'|'publish'} intent
 * @property {string} releaseId - The Release to assign
 * @property {string|null} expectedAssignmentId - The build's current `assignmentId`, or null for a build never assigned
 * @property {string} [reason=publish] - `publish`, `rollback`, `carry-forward`, or `restore`
 * @property {string} sourceRevision - The commit the content comes from
 * @property {{revision: string, fingerprint: string}} [code] - A prestage's code; never with `codeFingerprint`
 * @property {string} [codeFingerprint] - A publish's code fingerprint; never with `code`
 * @property {boolean} [force] - Records that a check was overridden
 * @property {string} [forceReason] - Why; required with `force`, refused without it
 */

/**
 * Sends Publishing API requests to one application environment.
 */
export default class PublishingAPIClient {

    #baseUrl;
    #deployKey;
    #fetch;
    #wait;
    #random;
    #now;
    #discovery;
    #serverOverloaded = false;

    /**
     * @param {Object} options - Client configuration
     * @param {string} options.origin - The environment's site origin
     * @param {string} options.deployKey - The environment's deploy key, sent only as the bearer credential
     * @param {typeof fetch} [options.fetch] - Fetch implementation
     * @param {(milliseconds: number) => Promise<void>} [options.wait] - Retry wait implementation
     * @param {() => number} [options.random] - Retry jitter source
     * @param {() => number} [options.now] - Current time in epoch milliseconds, for HTTP-date `Retry-After` values
     */
    constructor(options) {
        const {
            origin,
            deployKey,
            fetch: fetchImpl = fetch,
            wait = delay,
            random = Math.random,
            now = Date.now,
        } = options ?? {};

        assertNonEmptyString(origin, 'PublishingAPIClient() requires an origin');
        // Not assertNonEmptyString(): its message shows the value it was given.
        assert(isNonEmptyString(deployKey), 'PublishingAPIClient() requires a deploy key');
        assert(isFunction(fetchImpl), 'PublishingAPIClient() requires a fetch function');
        assert(isFunction(wait), 'PublishingAPIClient() requires a wait function');
        assert(isFunction(random), 'PublishingAPIClient() requires a random function');
        assert(isFunction(now), 'PublishingAPIClient() requires a now function');

        this.#baseUrl = new URL('/publishing-api/v1/', origin);
        this.#deployKey = deployKey;
        this.#fetch = fetchImpl;
        this.#wait = wait;
        this.#random = random;
        this.#now = now;
    }

    /**
     * True once any response through this client had status 503, whether or
     * not the request was then retried or failed. Sticky for the life of the
     * client, so callers can reduce load for the rest of a run.
     * @type {boolean}
     */
    get serverOverloaded() {
        return this.#serverOverloaded;
    }

    /**
     * Retrieves the server's publishing capabilities without making a write.
     *
     * Memoized for the life of the client. Discovery reports immutable
     * properties of one running deploy, and every write path negotiates them,
     * so repeated calls must not cost repeated round trips.
     *
     * With `fresh`, it asks once, with no retry, and neither reads nor
     * writes the memo: for a caller that waits for another deploy to answer.
     * @param {Object} [options]
     * @param {boolean} [options.fresh=false]
     * @returns {Promise<Object>} Discovery attributes and enforced limits
     */
    async discover(options) {
        if (options?.fresh === true) {
            return await this.#requestDiscovery({ retry: false });
        }

        if (!this.#discovery) {
            // Cache the promise, not the result, so concurrent callers share
            // one in-flight request instead of racing two.
            this.#discovery = this.#requestDiscovery();

            // A failure must not poison the client for the rest of the
            // process. Clearing here also marks the rejection handled.
            this.#discovery.catch(() => {
                this.#discovery = null;
            });
        }

        return await this.#discovery;
    }

    /**
     * Reports stored objects in a deduplicated set of requested ids.
     * @param {string[]} objectIds - Object ids to check
     * @param {Object} options - Server-discovered limits
     * @param {number} options.maxObjectStatusIds - Maximum ids per request
     * @returns {Promise<Array<{objectId: string, size: number}>>} Stored objects in server order
     */
    async getObjectStatus(objectIds, options) {
        const { maxObjectStatusIds } = options ?? {};

        assertArray(objectIds);
        assert(
            Number.isInteger(maxObjectStatusIds) && maxObjectStatusIds > 0,
            'getObjectStatus() requires a positive maxObjectStatusIds limit',
        );

        const uniqueIds = [ ...new Set(objectIds) ];
        const storedObjects = [];

        for (let index = 0; index < uniqueIds.length; index += maxObjectStatusIds) {
            const batch = uniqueIds.slice(index, index + maxObjectStatusIds);
            const response = await this.#postJsonApi('objects/status', 'ObjectStatus', {
                objectIds: batch,
            });

            assertArray(response.data, 'Publishing API ObjectStatus response data');
            storedObjects.push(...response.data.map((resource) => ({
                objectId: resource.id,
                size: resource.attributes.size,
            })));
        }

        return storedObjects;
    }

    /**
     * Uploads one content-addressed object as raw bytes.
     * @param {string} objectId - Expected content address
     * @param {string|ArrayBuffer} body - Object bytes
     * @param {Object} options - Server-discovered limits
     * @param {number} options.maxObjectBytes - Maximum object size
     * @returns {Promise<{objectId: string, size: number, created: boolean}>} Stored object result
     */
    async uploadObject(objectId, body, options) {
        const { maxObjectBytes } = options ?? {};

        assertNonEmptyString(objectId);
        assert(
            Number.isInteger(maxObjectBytes) && maxObjectBytes > 0,
            'uploadObject() requires a positive maxObjectBytes limit',
        );

        const size = getByteLength(body);
        assert(size > 0, 'uploadObject() body must not be empty');
        assert(
            size <= maxObjectBytes,
            `uploadObject() body is ${ size } bytes; server limit is ${ maxObjectBytes } bytes`,
        );

        // A byte buffer, never a stream, so fetch sends Content-Length. The
        // server answers 411 without it.
        const response = await this.#request(`objects/${ encodeURIComponent(objectId) }`, {
            method: 'PUT',
            body: toBytes(body),
        });

        return {
            objectId: response.data.id,
            size: response.data.attributes.size,
            created: response.status === 201,
        };
    }

    /**
     * Creates and fully verifies an immutable Release.
     * @param {Object} manifest - Complete Release manifest
     * @param {Object} [provenance] - Non-binding source metadata
     * @returns {Promise<Object>} Created or existing Release record
     */
    async createRelease(manifest, provenance) {
        const attributes = { manifest };
        if (!isUndefined(provenance)) {
            attributes.provenance = provenance;
        }
        const response = await this.#postJsonApi('releases', 'Release', attributes);
        return releaseRecord(response.data);
    }

    /**
     * Lists one page of Releases, newest first.
     * @param {Object} [options]
     * @param {number} [options.limit] - Page size; the server's default when left out
     * @param {string} [options.cursor] - The `cursor` of the page before
     * @returns {Promise<{items: Object[], cursor: string|null}>} The Release records, and the next page's cursor or null on the last page
     */
    async listReleases(options) {
        return await this.#requestPage('releases', 'listReleases()', options, releaseRecord);
    }

    /**
     * Gets one build.
     *
     * With `fresh`, it asks once, with no retry: for a caller that waits for
     * a new deploy's storage to answer.
     * @param {string} buildId - Build id
     * @param {Object} [options]
     * @param {boolean} [options.fresh=false]
     * @returns {Promise<BuildRecord|null>} Null for a build that has never been assigned a Release
     */
    async getBuild(buildId, options) {
        assertNonEmptyString(buildId, 'getBuild() requires a build id');

        let response;

        try {
            response = await this.#request(`builds/${ encodeURIComponent(buildId) }`, { retry: options?.fresh !== true });
        } catch (error) {
            if (error.status === 404 && error.apiCode === BUILD_NOT_FOUND) {
                return null;
            }
            throw error;
        }

        return buildRecord(response.data);
    }

    /**
     * Lists one page of a build's Activations, newest first. An Activation
     * records each time the build changed to another Release.
     * @param {string} buildId - Build id
     * @param {Object} [options]
     * @param {number} [options.limit] - Page size; the server's default when left out
     * @param {string} [options.cursor] - The `cursor` of the page before
     * @returns {Promise<{items: Object[], cursor: string|null}>} The Activations, and the next page's cursor or null on the last page
     */
    async listBuildActivations(buildId, options) {
        assertNonEmptyString(buildId, 'listBuildActivations() requires a build id');

        return await this.#requestPage(
            `builds/${ encodeURIComponent(buildId) }/activations`,
            'listBuildActivations()',
            options,
            (resource) => ({ ...resource.attributes }),
        );
    }

    /**
     * Assigns a Release to a build.
     *
     * It infers nothing: the caller says what the write is. A wrong shape is
     * the caller's bug and fails here, before any request, because the
     * server's 422 for it would say less.
     *
     * The request is attempted exactly once. A write that was applied but
     * whose answer was lost fails its precondition when sent again.
     * @param {string} buildId - Build id
     * @param {BuildAssignment} assignment - The write, as it is sent
     * @returns {Promise<BuildRecord>} The build after the write, with the identity the next write must quote
     */
    async assignBuild(buildId, assignment) {
        assertNonEmptyString(buildId, 'assignBuild() requires a build id');

        const attributes = toAssignmentAttributes(assignment);

        const response = await this.#request(`builds/${ encodeURIComponent(buildId) }`, {
            method: 'PUT',
            retry: false,
            headers: {
                'content-type': JSON_API_CONTENT_TYPE,
            },
            body: JSON.stringify({
                data: {
                    type: 'Build',
                    id: buildId,
                    attributes,
                },
            }),
        });

        return buildRecord(response.data);
    }

    async #requestDiscovery(options) {
        const response = await this.#request('', options);
        return response.data.attributes;
    }

    async #requestPage(endpoint, caller, options, toItem) {
        const { limit, cursor } = options ?? {};
        const query = new URLSearchParams();

        if (!isUndefined(limit)) {
            assert(Number.isInteger(limit) && limit > 0, `${ caller } limit must be a positive integer`);
            query.set('limit', String(limit));
        }

        // The last page's cursor is null, so null means the first page too.
        if (!isUndefined(cursor) && cursor !== null) {
            assertNonEmptyString(cursor, `${ caller } cursor`);
            query.set('cursor', cursor);
        }

        const search = query.toString();
        const response = await this.#request(search ? `${ endpoint }?${ search }` : endpoint);

        assertArray(response.data, 'Publishing API collection response data');

        return {
            items: response.data.map(toItem),
            cursor: response.meta?.cursor ?? null,
        };
    }

    async #postJsonApi(endpoint, type, attributes) {
        return await this.#request(endpoint, {
            method: 'POST',
            body: JSON.stringify({
                data: {
                    type,
                    attributes,
                },
            }),
            headers: {
                'content-type': JSON_API_CONTENT_TYPE,
            },
        });
    }

    async #request(endpoint, options) {
        const {
            method = 'GET',
            headers: requestHeaders,
            body,
            // Retrying is safe only where the endpoint is idempotent. A write
            // that is not must opt out here, at the call site that knows it.
            retry = true,
        } = options ?? {};
        const url = new URL(endpoint, this.#baseUrl);
        const headers = {
            authorization: `Bearer ${ this.#deployKey }`,
            ...requestHeaders,
        };
        const maxAttempts = retry ? MAX_ATTEMPTS : 1;

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            let response;

            try {
                response = await this.#fetch(url, { method, headers, body });
            } catch {
                if (attempt < maxAttempts) {
                    await this.#waitBeforeRetry(attempt);
                    continue;
                }

                // The failure's own text is left out: it is not ours, and
                // may quote the request.
                throw new PublishingApiError(
                    `Publishing API network request failed after ${ attempt } `
                    + `${ attempt === 1 ? 'attempt' : 'attempts' }: ${ method } ${ url.href }`,
                    { status: null, method, url: url.href, attempts: attempt },
                );
            }

            if (response.status === 503) {
                this.#serverOverloaded = true;
            }

            // Read before deciding: the error code says whether a 429 is
            // worth sending again.
            const text = await response.text();
            const document = parseJson(text);

            if (attempt < maxAttempts && isRetryable(response.status, document)) {
                await this.#waitBeforeRetryingResponse(response, attempt);
                continue;
            }

            return this.#readResponse(response, text, document, { method, url, attempt });
        }
    }

    async #waitBeforeRetry(attempt, baseDelay = RETRY_BASE_DELAY_MS) {
        const exponentialDelay = baseDelay * (2 ** (attempt - 1));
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

        if (response.status === 503) {
            await this.#waitBeforeRetry(attempt, OVERLOADED_RETRY_BASE_DELAY_MS);
            return;
        }

        if (response.status === 404) {
            await this.#waitBeforeRetry(attempt, UNROUTED_RETRY_BASE_DELAY_MS);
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
        const { method, url, attempt } = request;

        if (!response.ok) {
            const errors = redactValue(readErrors(document), this.#deployKey);
            const message = this.#formatFailure(response.status, method, url, errors, text, document);
            const retryAfterMs = this.#readRetryAfter(response);

            throw new PublishingApiError(message, {
                status: response.status,
                errors,
                method,
                url: url.href,
                attempts: attempt,
                retryAfterSeconds: retryAfterMs === null ? null : Math.ceil(retryAfterMs / 1000),
            });
        }

        if (!document?.data) {
            throw new PublishingApiError(
                `Publishing API returned an invalid JSON:API document from ${ method } ${ url.href }`,
                { status: response.status, method, url: url.href, attempts: attempt },
            );
        }

        return {
            data: document.data,
            meta: document.meta,
            status: response.status,
        };
    }

    #formatFailure(status, method, url, errors, text, document) {
        let message = `Publishing API returned HTTP ${ status } from ${ method } ${ url.href }`;

        if (errors.length > 0) {
            message += `\n${ errors.map(formatJsonApiError).join('\n') }`;
        } else if (document === null && isHtml(text)) {
            // Not ours: a platform's error page. Its markup helps no one.
            message += status === 404
                ? ': an HTML page, not a Publishing API answer. The request did not reach the app.'
                : ': an HTML page, not a Publishing API answer.';
        } else if (text) {
            message += `\n${ text }`;
        }

        return redactValue(message, this.#deployKey);
    }
}

// Copies the write by name, so nothing the caller didn't mean to send can
// reach the wire: the server refuses an attribute it doesn't know, and
// derives the actor itself.
function toAssignmentAttributes(assignment) {
    const {
        intent,
        releaseId,
        expectedAssignmentId,
        reason = 'publish',
        sourceRevision,
        code,
        codeFingerprint,
        force,
        forceReason,
    } = assignment ?? {};

    assert(INTENTS.includes(intent), 'assignBuild() requires an intent of "prestage" or "publish"');
    assertNonEmptyString(releaseId, 'assignBuild() requires a releaseId');

    // Leaving it out is a 428, so null is sent as null.
    assert(
        expectedAssignmentId === null || isNonEmptyString(expectedAssignmentId),
        'assignBuild() requires expectedAssignmentId: the build\'s assignmentId, or null '
        + 'for a build that has never been assigned',
    );

    assertNonEmptyString(reason, 'assignBuild() requires a reason');
    assertNonEmptyString(sourceRevision, 'assignBuild() requires a sourceRevision');
    assert(isUndefined(force) || isBoolean(force), 'assignBuild() force must be a boolean');

    const attributes = { intent, releaseId, expectedAssignmentId, reason, sourceRevision };

    if (intent === 'prestage') {
        assert(
            isNonEmptyString(code?.revision) && isNonEmptyString(code?.fingerprint),
            'assignBuild() requires code: { revision, fingerprint } for a prestage',
        );
        assert(isUndefined(codeFingerprint), 'assignBuild() takes no codeFingerprint for a prestage');

        attributes.code = { revision: code.revision, fingerprint: code.fingerprint };
    } else {
        assertNonEmptyString(codeFingerprint, 'assignBuild() requires a codeFingerprint for a publish');
        assert(isUndefined(code), 'assignBuild() takes no code for a publish');

        attributes.codeFingerprint = codeFingerprint;
    }

    if (force === true) {
        assertNonEmptyString(forceReason, 'assignBuild() requires a forceReason with force');

        attributes.force = true;
        attributes.forceReason = forceReason;
    } else {
        assert(isUndefined(forceReason), 'assignBuild() takes a forceReason only with force');
    }

    return attributes;
}

// The size the server will count: UTF-8 bytes for text.
function getByteLength(body) {
    if (isString(body)) {
        return new TextEncoder().encode(body).byteLength;
    }
    if (body instanceof ArrayBuffer) {
        return body.byteLength;
    }
    throw new TypeError('uploadObject() body must be a string or an ArrayBuffer');
}

function toBytes(body) {
    if (isString(body)) {
        return new TextEncoder().encode(body);
    }
    return new Uint8Array(body);
}

function releaseRecord(resource) {
    return {
        releaseId: resource.id,
        ...resource.attributes,
    };
}

function buildRecord(resource) {
    return {
        buildId: resource.id,
        ...resource.attributes,
    };
}

function isRetryable(status, document) {
    if (status === 429) {
        return readErrors(document)[0]?.code !== TOO_MANY_FAILED_ATTEMPTS;
    }

    // Every Publishing API answer is JSON. A 404 that isn't is likely the
    // platform's, from before the request reached the app.
    if (status === 404) {
        return document === null;
    }

    return status >= 500;
}

function readErrors(document) {
    return Array.isArray(document?.errors) ? document.errors : [];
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

function isHtml(text) {
    return /^\s*</.test(text);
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

// Replaces the secret in every string of a JSON value. A server that
// echoes a request must not put the deploy key in an error.
function redactValue(value, secret) {
    if (isString(value)) {
        return value.split(secret).join('[redacted]');
    }

    if (Array.isArray(value)) {
        return value.map((item) => redactValue(item, secret));
    }

    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([ key, item ]) => {
            return [ redactValue(key, secret), redactValue(item, secret) ];
        }));
    }

    return value;
}

function delay(milliseconds) {
    return new Promise((resolve) => {
        setTimeout(resolve, milliseconds);
    });
}
