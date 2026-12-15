/**
 * Backoff for rate-limited remotes: a `fetch` wrapper that retries HTTP 429
 * and 503 answers within a fixed budget.
 *
 * The wrapper honors `Retry-After` (delta-seconds or an HTTP-date). Without
 * it, the nth retry waits `1000 × 2^(n−1)` ms plus up to 25% jitter. One
 * wrapper allows {@link MAX_RETRIES} retries and {@link MAX_WAIT_MS} of
 * waiting over its whole life, across every request sent through it. When
 * the budget runs out, or `Retry-After` asks for more than is left, it
 * returns the last 429 or 503 response unchanged, so `checkResponse` in
 * `http.js` throws the `HttpError` with `retryAfterSeconds` as it would
 * without the wrapper.
 * @module git/protocol/backoff
 */


/**
 * Retries one wrapper allows over its whole life.
 * @type {number}
 */
export const MAX_RETRIES = 3;

/**
 * Milliseconds of waiting one wrapper allows over its whole life.
 * @type {number}
 */
export const MAX_WAIT_MS = 60000;

const BASE_DELAY_MS = 1000;
const JITTER_FRACTION = 0.25;
const RETRY_STATUSES = new Set([ 429, 503 ]);
const DELTA_SECONDS_PATTERN = /^\s*\d+\s*$/;
// Every HTTP-date names a month. Requiring a letter keeps Date.parse from
// reading a number such as '-5' as a year.
const DATE_LETTER_PATTERN = /[a-z]/i;


/**
 * Parses a `Retry-After` header value.
 * @param {string|null} value - The header value, or `null` when absent
 * @param {number} nowMs - Milliseconds since the epoch, for an HTTP-date
 * @returns {number|null} The delay in milliseconds (never negative), or
 *   `null` when `value` is absent or neither delta-seconds nor a date
 */
export function parseRetryAfter(value, nowMs) {
    if (typeof value !== 'string') {
        return null;
    }
    if (DELTA_SECONDS_PATTERN.test(value)) {
        return Number.parseInt(value.trim(), 10) * 1000;
    }

    const date = DATE_LETTER_PATTERN.test(value) ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(date)) {
        return Math.max(0, date - nowMs);
    }
    return null;
}

/**
 * Wraps `fetch` so that HTTP 429 and 503 answers are retried within one
 * budget: {@link MAX_RETRIES} retries and {@link MAX_WAIT_MS} of waiting for
 * the wrapper's whole life. Every other status, and a thrown error, passes
 * through unchanged. A retried response's body is cancelled; the response
 * that ends the retries is returned with its body unread.
 *
 * A retry sends the same `url` and `init` again, so the request body must
 * be resendable (the engine only sends `Uint8Array` bodies).
 * @param {Function} [fetch] - The `fetch` to wrap; `globalThis.fetch`,
 *   looked up on each call, when omitted
 * @param {Object} [options]
 * @param {function(number): Promise<void>} [options.wait] - Waits the given
 *   milliseconds; defaults, when called, to `scheduler.wait` where that
 *   exists and to `setTimeout` otherwise
 * @param {function(): number} [options.random=Math.random] - A number in
 *   [0, 1), for jitter
 * @param {function(): number} [options.now] - Milliseconds since the epoch,
 *   for an HTTP-date `Retry-After`; defaults to `Date.now()`
 * @returns {function((string|URL), RequestInit=): Promise<Response>}
 */
export function createBackoffFetch(fetch, options) {
    const {
        wait = defaultWait,
        random = Math.random,
        now = () => Date.now(),
    } = options ?? {};

    let retriesUsed = 0;
    let waitLeftMs = MAX_WAIT_MS;

    return async function backoffFetch(url, init) {
        for (;;) {
            const fetchFunction = fetch ?? globalThis.fetch;
            const response = await fetchFunction(url, init);

            if (!RETRY_STATUSES.has(response.status)) {
                return response;
            }

            const hinted = parseRetryAfter(response.headers.get('retry-after'), now());
            const delay = hinted ?? jitteredDelay(retriesUsed + 1, random);

            if (retriesUsed >= MAX_RETRIES || delay > waitLeftMs) {
                return response;
            }

            await cancelBody(response);
            if (delay > 0) {
                await wait(delay);
            }
            waitLeftMs -= delay;
            retriesUsed += 1;
        }
    };
}


// RC15: the nth retry waits 1000 × 2^(n−1) × (1 + 0.25 × random()) ms.
function jitteredDelay(retryNumber, random) {
    return Math.floor(BASE_DELAY_MS * (2 ** (retryNumber - 1)) * (1 + (JITTER_FRACTION * random())));
}

// Chosen when called, so the module loads where `scheduler` doesn't exist.
function defaultWait(milliseconds) {
    if (typeof globalThis.scheduler?.wait === 'function') {
        return globalThis.scheduler.wait(milliseconds);
    }
    return new Promise((resolve) => {
        setTimeout(resolve, milliseconds);
    });
}

async function cancelBody(response) {
    try {
        await response.body?.cancel();
    } catch {
        // The response is being discarded; a cancel failure changes nothing.
    }
}
