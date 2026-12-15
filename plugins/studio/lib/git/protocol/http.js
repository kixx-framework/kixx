/**
 * Smart HTTP (v1) request helpers: URLs, required headers, and mapping of
 * failed responses to `GitError`.
 * @module git/protocol/http
 */

import { GitError } from '../errors.js';
import { decodeUtf8 } from '../bytes/bytes.js';
import { parseRetryAfter } from './backoff.js';


/**
 * The `User-Agent` sent on every request.
 * @type {string}
 */
export const USER_AGENT = 'git/lean-git-core';

const SERVICES = new Set([ 'git-upload-pack', 'git-receive-pack' ]);
const ERROR_SNIPPET_BYTES = 200;
const RATE_LIMIT_STATUSES = new Set([ 429, 503 ]);


/**
 * Fetches a service's ref advertisement (`GET <url>/info/refs?service=`).
 * @param {Object} options
 * @param {string} options.url - Repository URL; trailing slashes are ignored
 * @param {string} options.service - `'git-upload-pack'` or `'git-receive-pack'`
 * @param {HeadersInit} [options.headers] - Sent unchanged, plus the required headers
 * @param {Function} [options.fetch=globalThis.fetch]
 * @returns {Promise<Response>} A 2xx response with the advertisement
 *   content type; the caller consumes its body
 * @throws {GitError} `HttpError` (`data.status`, `data.url`) for a non-2xx
 *   response or a failed request (`status: null`), with
 *   `data.retryAfterSeconds` (an integer, or `null` without a usable
 *   `Retry-After`) for 429 and 503; `Unsupported` with
 *   `reason: 'dumb-http-or-wrong-service'` for the wrong content type;
 *   `InvalidArgument` for an unknown service
 */
export async function requestInfoRefs(options) {
    const { url, service, headers, fetch: fetchOption } = options ?? {};
    assertService(service);

    const requestUrl = `${ trimUrl(url) }/info/refs?service=${ service }`;
    const response = await sendRequest(fetchOption, requestUrl, {
        method: 'GET',
        headers: buildHeaders(headers, {}),
    });

    return await checkResponse(response, requestUrl, `application/x-${ service }-advertisement`);
}

/**
 * POSTs a request body to a service (`POST <url>/<service>`).
 * @param {Object} options
 * @param {string} options.url - Repository URL; trailing slashes are ignored
 * @param {string} options.service - `'git-upload-pack'` or `'git-receive-pack'`
 * @param {Uint8Array} options.body - The complete request body
 * @param {HeadersInit} [options.headers] - Sent unchanged, plus the required headers
 * @param {Function} [options.fetch=globalThis.fetch]
 * @returns {Promise<Response>} A 2xx response with the result content type;
 *   the caller consumes its body as a stream
 * @throws {GitError} As {@link requestInfoRefs}
 */
export async function postService(options) {
    const { url, service, body, headers, fetch: fetchOption } = options ?? {};
    assertService(service);

    const requestUrl = `${ trimUrl(url) }/${ service }`;
    const response = await sendRequest(fetchOption, requestUrl, {
        method: 'POST',
        headers: buildHeaders(headers, {
            'Content-Type': `application/x-${ service }-request`,
            'Accept': `application/x-${ service }-result`,
        }),
        body,
    });

    return await checkResponse(response, requestUrl, `application/x-${ service }-result`);
}


function assertService(service) {
    if (!SERVICES.has(service)) {
        throw new GitError('InvalidArgument', `Unknown git service: ${ service }`, { data: { service } });
    }
}

function trimUrl(url) {
    if (typeof url !== 'string' || url.length === 0) {
        throw new GitError('InvalidArgument', 'A repository url is required', { data: { url } });
    }
    return url.replace(/\/+$/, '');
}

function buildHeaders(callerHeaders, requiredHeaders) {
    const headers = new Headers(callerHeaders ?? {});
    headers.set('User-Agent', USER_AGENT);
    for (const [ name, value ] of Object.entries(requiredHeaders)) {
        headers.set(name, value);
    }
    return headers;
}

async function sendRequest(fetchOption, requestUrl, init) {
    const fetchFunction = fetchOption ?? globalThis.fetch;

    try {
        return await fetchFunction(requestUrl, init);
    } catch (cause) {
        throw new GitError('HttpError', `Request to ${ requestUrl } failed: ${ cause.message }`, {
            data: { status: null, url: requestUrl },
            cause,
        });
    }
}

async function checkResponse(response, requestUrl, expectedContentType) {
    if (response.status < 200 || response.status > 299) {
        const data = { status: response.status, url: requestUrl };
        if (RATE_LIMIT_STATUSES.has(response.status)) {
            data.retryAfterSeconds = readRetryAfterSeconds(response);
        }

        const snippet = await readSnippet(response);
        throw new GitError('HttpError', `HTTP ${ response.status } from ${ requestUrl }${ snippet ? `: ${ snippet }` : '' }`, { data });
    }

    // A dumb HTTP server serves info/refs as text/plain; refusing it here
    // keeps the parser from misreading a ref list as pkt-lines.
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== expectedContentType) {
        await cancelBody(response);
        throw new GitError('Unsupported', `Expected ${ expectedContentType } from ${ requestUrl }, got ${ contentType || 'none' }`, {
            data: { reason: 'dumb-http-or-wrong-service', contentType, url: requestUrl },
        });
    }

    return response;
}

// Whole seconds from Retry-After, rounded up; null when absent or unparseable.
function readRetryAfterSeconds(response) {
    const delayMs = parseRetryAfter(response.headers.get('retry-after'), Date.now());
    return delayMs === null ? null : Math.ceil(delayMs / 1000);
}

// Reads at most one chunk for the error message, then releases the body.
// Failures here must not mask the HTTP error itself.
async function readSnippet(response) {
    if (!response.body) {
        return '';
    }

    try {
        const reader = response.body.getReader();
        const { value } = await reader.read();
        await reader.cancel();
        return value ? decodeUtf8(value.subarray(0, ERROR_SNIPPET_BYTES)).trim() : '';
    } catch {
        return '';
    }
}

async function cancelBody(response) {
    try {
        await response.body?.cancel();
    } catch {
        // The body is being discarded; a cancel failure changes nothing.
    }
}
