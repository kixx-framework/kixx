import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import {
    MAX_RETRIES,
    MAX_WAIT_MS,
    createBackoffFetch,
    parseRetryAfter,
} from '../../../../../../plugins/studio/lib/git/protocol/backoff.js';


const REQUEST_URL = 'https://example.com/r.git/info/refs?service=git-upload-pack';
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);

// A fixed random of 0.5 gives RC15's waits 1125, 2250, then 4500 ms.
const FIXED_RANDOM = () => 0.5;

function makeWait() {
    const waits = [];
    const wait = async (milliseconds) => {
        waits.push(milliseconds);
    };
    return { wait, waits };
}

// A body whose cancel is recorded, so a test can tell a discarded response.
function makeResponse(status, { headers = {}, label = String(status) } = {}) {
    const record = { isCancelled: false };
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(label));
            controller.close();
        },
        cancel() {
            record.isCancelled = true;
        },
    });
    const response = new Response(body, { status, headers });
    return { response, record };
}

// Answers each call with the next scripted response, and records the calls.
function makeScriptedFetch(responses) {
    const calls = [];
    const fakeFetch = async (url, init) => {
        calls.push({ url, init });
        if (calls.length > responses.length) {
            throw new Error(`unexpected request ${ calls.length }`);
        }
        return responses[calls.length - 1].response;
    };
    return { fakeFetch, calls };
}


describe('git/protocol/backoff', ({ describe }) => {

    describe('parseRetryAfter', ({ it }) => {
        it('reads delta-seconds as milliseconds', () => {
            assertEqual(2000, parseRetryAfter('2', NOW));
            assertEqual(0, parseRetryAfter('0', NOW));
            assertEqual(120000, parseRetryAfter(' 120 ', NOW));
        });

        it('measures an HTTP-date from now, never negative', () => {
            const future = new Date(NOW + 30000).toUTCString();
            const past = new Date(NOW - 30000).toUTCString();

            assertEqual(30000, parseRetryAfter(future, NOW));
            assertEqual(0, parseRetryAfter(past, NOW));
        });

        it('gives null for garbage, a negative number, or no header', () => {
            assertEqual(null, parseRetryAfter('soon', NOW));
            assertEqual(null, parseRetryAfter('-5', NOW));
            assertEqual(null, parseRetryAfter('', NOW));
            assertEqual(null, parseRetryAfter(null, NOW));
        });
    });

    describe('createBackoffFetch', ({ it }) => {
        it('has a budget of 3 retries and 60 seconds', () => {
            assertEqual(3, MAX_RETRIES);
            assertEqual(60000, MAX_WAIT_MS);
        });

        it('waits as Retry-After says, then returns the next answer', async () => {
            const { wait, waits } = makeWait();
            const ok = makeResponse(200);
            const { fakeFetch, calls } = makeScriptedFetch([
                makeResponse(429, { headers: { 'Retry-After': '2' } }),
                ok,
            ]);
            const backoffFetch = createBackoffFetch(fakeFetch, { wait, random: FIXED_RANDOM, now: () => NOW });

            const response = await backoffFetch(REQUEST_URL, { method: 'GET' });

            assertEqual(ok.response, response);
            assertEqual(2, calls.length);
            assertEqual(JSON.stringify([ 2000 ]), JSON.stringify(waits));
        });

        it('backs off 1, 2, then 4 seconds with jitter without Retry-After', async () => {
            const { wait, waits } = makeWait();
            const ok = makeResponse(200);
            const { fakeFetch } = makeScriptedFetch([ makeResponse(503), makeResponse(503), makeResponse(503), ok ]);
            const backoffFetch = createBackoffFetch(fakeFetch, { wait, random: FIXED_RANDOM, now: () => NOW });

            const response = await backoffFetch(REQUEST_URL, {});

            assertEqual(ok.response, response);
            assertEqual(JSON.stringify([ 1125, 2250, 4500 ]), JSON.stringify(waits));
        });

        it('uses the full jitter range for random values at its ends', async () => {
            const { wait, waits } = makeWait();
            const randoms = [ 0, 0.999 ];
            const { fakeFetch } = makeScriptedFetch([ makeResponse(503), makeResponse(503), makeResponse(200) ]);
            const backoffFetch = createBackoffFetch(fakeFetch, { wait, random: () => randoms.shift(), now: () => NOW });

            await backoffFetch(REQUEST_URL, {});

            assertEqual(JSON.stringify([ 1000, 2499 ]), JSON.stringify(waits));
        });

        it('returns the fourth 429 unchanged, body unread, after three waits', async () => {
            const { wait, waits } = makeWait();
            const last = makeResponse(429, { headers: { 'Retry-After': '1' }, label: 'slow down' });
            const { fakeFetch, calls } = makeScriptedFetch([
                makeResponse(429, { headers: { 'Retry-After': '1' } }),
                makeResponse(429, { headers: { 'Retry-After': '1' } }),
                makeResponse(429, { headers: { 'Retry-After': '1' } }),
                last,
            ]);
            const backoffFetch = createBackoffFetch(fakeFetch, { wait, random: FIXED_RANDOM, now: () => NOW });

            const response = await backoffFetch(REQUEST_URL, {});

            assertEqual(last.response, response);
            assertEqual(4, calls.length);
            assertEqual(JSON.stringify([ 1000, 1000, 1000 ]), JSON.stringify(waits));
            assertEqual(false, response.bodyUsed);
            assertEqual(false, last.record.isCancelled);
            assertEqual('slow down', await response.text());
        });

        it('gives up at once when Retry-After asks for more than the budget', async () => {
            const { wait, waits } = makeWait();
            const answer = makeResponse(503, { headers: { 'Retry-After': '120' } });
            const { fakeFetch, calls } = makeScriptedFetch([ answer ]);
            const backoffFetch = createBackoffFetch(fakeFetch, { wait, random: FIXED_RANDOM, now: () => NOW });

            const response = await backoffFetch(REQUEST_URL, {});

            assertEqual(answer.response, response);
            assertEqual(1, calls.length);
            assertEqual(0, waits.length);
        });

        it('gives up when the waits left in the budget are too few', async () => {
            const { wait, waits } = makeWait();
            const last = makeResponse(429, { headers: { 'Retry-After': '30' } });
            const { fakeFetch } = makeScriptedFetch([
                makeResponse(429, { headers: { 'Retry-After': '40' } }),
                last,
            ]);
            const backoffFetch = createBackoffFetch(fakeFetch, { wait, random: FIXED_RANDOM, now: () => NOW });

            const response = await backoffFetch(REQUEST_URL, {});

            assertEqual(last.response, response);
            assertEqual(JSON.stringify([ 40000 ]), JSON.stringify(waits));
        });

        it('shares one budget across calls, and a new wrapper starts fresh', async () => {
            const { wait, waits } = makeWait();
            const hint = { headers: { 'Retry-After': '1' } };
            const { fakeFetch, calls } = makeScriptedFetch([
                makeResponse(429, hint), makeResponse(200),
                makeResponse(429, hint), makeResponse(429, hint), makeResponse(200),
                makeResponse(429, hint),
            ]);
            const backoffFetch = createBackoffFetch(fakeFetch, { wait, random: FIXED_RANDOM, now: () => NOW });

            assertEqual(200, (await backoffFetch(REQUEST_URL, {})).status);
            assertEqual(200, (await backoffFetch(REQUEST_URL, {})).status);
            // Three retries are spent, so this 429 is returned as it is.
            assertEqual(429, (await backoffFetch(REQUEST_URL, {})).status);
            assertEqual(6, calls.length);
            assertEqual(3, waits.length);

            const second = makeScriptedFetch([ makeResponse(429, hint), makeResponse(200) ]);
            const freshFetch = createBackoffFetch(second.fakeFetch, { wait, random: FIXED_RANDOM, now: () => NOW });
            assertEqual(200, (await freshFetch(REQUEST_URL, {})).status);
            assertEqual(4, waits.length);
        });

        it('measures an HTTP-date Retry-After with the injected now', async () => {
            const { wait, waits } = makeWait();
            const date = new Date(NOW + 5000).toUTCString();
            const { fakeFetch } = makeScriptedFetch([
                makeResponse(503, { headers: { 'Retry-After': date } }),
                makeResponse(200),
            ]);
            const backoffFetch = createBackoffFetch(fakeFetch, { wait, random: FIXED_RANDOM, now: () => NOW });

            await backoffFetch(REQUEST_URL, {});

            assertEqual(JSON.stringify([ 5000 ]), JSON.stringify(waits));
        });

        it('sends the same url and init on every attempt', async () => {
            const { wait } = makeWait();
            const { fakeFetch, calls } = makeScriptedFetch([ makeResponse(429), makeResponse(503), makeResponse(200) ]);
            const backoffFetch = createBackoffFetch(fakeFetch, { wait, random: FIXED_RANDOM, now: () => NOW });
            const init = { method: 'POST', body: new Uint8Array([ 1, 2, 3 ]) };

            await backoffFetch(REQUEST_URL, init);

            assertEqual(3, calls.length);
            for (const call of calls) {
                assertEqual(REQUEST_URL, call.url);
                assertEqual(init, call.init);
                assertEqual(init.body, call.init.body);
            }
        });

        it('returns other statuses untouched, with no wait', async () => {
            for (const status of [ 500, 404, 200 ]) {
                const { wait, waits } = makeWait();
                const answer = makeResponse(status);
                const { fakeFetch, calls } = makeScriptedFetch([ answer ]);
                const backoffFetch = createBackoffFetch(fakeFetch, { wait, random: FIXED_RANDOM, now: () => NOW });

                assertEqual(answer.response, await backoffFetch(REQUEST_URL, {}));
                assertEqual(1, calls.length);
                assertEqual(0, waits.length);
                assertEqual(false, answer.record.isCancelled);
            }
        });

        it('lets a thrown error through unchanged', async () => {
            const failure = new TypeError('network down');
            const backoffFetch = createBackoffFetch(async () => {
                throw failure;
            }, { wait: makeWait().wait });

            let caught = null;
            try {
                await backoffFetch(REQUEST_URL, {});
            } catch (error) {
                caught = error;
            }
            assertEqual(failure, caught);
        });

        it('cancels the body of each retried response', async () => {
            const { wait } = makeWait();
            const first = makeResponse(429);
            const second = makeResponse(503);
            const { fakeFetch } = makeScriptedFetch([ first, second, makeResponse(200) ]);
            const backoffFetch = createBackoffFetch(fakeFetch, { wait, random: FIXED_RANDOM, now: () => NOW });

            await backoffFetch(REQUEST_URL, {});

            assert(first.record.isCancelled, 'first body cancelled');
            assert(second.record.isCancelled, 'second body cancelled');
        });

        it('skips the wait for a zero delay', async () => {
            const { wait, waits } = makeWait();
            const { fakeFetch, calls } = makeScriptedFetch([
                makeResponse(429, { headers: { 'Retry-After': '0' } }),
                makeResponse(200),
            ]);
            const backoffFetch = createBackoffFetch(fakeFetch, { wait, random: FIXED_RANDOM, now: () => NOW });

            assertEqual(200, (await backoffFetch(REQUEST_URL, {})).status);
            assertEqual(2, calls.length);
            assertEqual(0, waits.length);
        });

        it('looks up globalThis.fetch on each call when no fetch is given', async () => {
            const originalFetch = globalThis.fetch;
            const { fakeFetch, calls } = makeScriptedFetch([ makeResponse(200) ]);
            const backoffFetch = createBackoffFetch(undefined, { wait: makeWait().wait });

            try {
                globalThis.fetch = fakeFetch;
                assertEqual(200, (await backoffFetch(REQUEST_URL, {})).status);
            } finally {
                globalThis.fetch = originalFetch;
            }
            assertEqual(1, calls.length);
        });

        it('chooses the default wait when called: scheduler.wait, else setTimeout', async () => {
            const hasScheduler = Object.hasOwn(globalThis, 'scheduler');
            const originalScheduler = globalThis.scheduler;
            const originalSetTimeout = globalThis.setTimeout;
            const schedulerWaits = [];
            const timeoutDelays = [];

            const hint = { headers: { 'Retry-After': '3' } };
            const { fakeFetch } = makeScriptedFetch([
                makeResponse(429, hint), makeResponse(200),
                makeResponse(429, hint), makeResponse(200),
            ]);
            // Made before either global is replaced, so the choice is made per wait.
            const backoffFetch = createBackoffFetch(fakeFetch, { random: FIXED_RANDOM, now: () => NOW });

            try {
                globalThis.scheduler = {
                    async wait(milliseconds) {
                        schedulerWaits.push(milliseconds);
                    },
                };
                assertEqual(200, (await backoffFetch(REQUEST_URL, {})).status);

                delete globalThis.scheduler;
                // Resolves at once instead of sleeping, so no test waits.
                globalThis.setTimeout = (callback, milliseconds) => {
                    timeoutDelays.push(milliseconds);
                    callback();
                    return 0;
                };
                assertEqual(200, (await backoffFetch(REQUEST_URL, {})).status);
            } finally {
                globalThis.setTimeout = originalSetTimeout;
                if (hasScheduler) {
                    globalThis.scheduler = originalScheduler;
                } else {
                    delete globalThis.scheduler;
                }
            }

            assertEqual(JSON.stringify([ 3000 ]), JSON.stringify(schedulerWaits));
            assertEqual(JSON.stringify([ 3000 ]), JSON.stringify(timeoutDelays));
        });
    });
});
