// Polls a site while a deploy runs, for the test that proves a code deploy
// never answers 503: it asks for a page and for the Publishing API's
// discovery document in turn, and records each answer's status, the build
// discovery reports, and the time. It is not a test file: the runner
// collects only `*.test.js`.
//
// The deploy key is a secret. It goes to the discovery URL only, as a bearer
// token, with no redirect followed. A sample holds a status, a build id, and
// a time: never a header, a body, or an error.

import { assert, isNonEmptyString } from 'kixx-assert';
import { SYSTEM_CLOCK } from '../../lib/server-process.js';


const DEFAULT_INTERVAL_MS = 250;
const REQUEST_TIMEOUT_MS = 5000;

// How often waitForBuild() looks at the samples.
const WAIT_STEP_MS = 100;

// How many failing answers a failure message lists.
const MAX_LISTED = 5;


/**
 * @typedef {Object} PollSample
 * @property {'page'|'discovery'} kind
 * @property {number|null} status - The HTTP status, or null when no answer came.
 * @property {string|null} buildId - What discovery reported as the running build; null for a page.
 * @property {number} at - The clock's time when the answer came, in milliseconds.
 */

/**
 * Starts polling and returns at once. Call stop() in an `after`.
 *
 * @param {Object} options
 * @param {Function} options.fetch
 * @param {import('../../lib/server-process.js').Clock} [options.clock]
 * @param {string} options.pageUrl - A page that answers 200 without a key.
 * @param {string} options.discoveryUrl - The Publishing API's discovery document.
 * @param {string} options.deployKey - A secret. Sent to the discovery URL only.
 * @param {number} [options.intervalMs=250] - The pause after each pair of requests.
 * @returns {{ samples: PollSample[], stop: function(): Promise<PollSample[]>, waitForBuild: function(string, number, number): Promise<boolean> }}
 * @throws {AssertionError} When an option is of the wrong type. The message shows no value.
 */
export function startBuildPoller(options) {
    const {
        fetch: sendRequest,
        clock = SYSTEM_CLOCK,
        pageUrl,
        discoveryUrl,
        deployKey,
        intervalMs = DEFAULT_INTERVAL_MS,
    } = options ?? {};

    assert(typeof sendRequest === 'function', 'startBuildPoller: fetch must be a function');
    assert(isNonEmptyString(pageUrl), 'startBuildPoller: pageUrl must be a non-empty string');
    assert(isNonEmptyString(discoveryUrl), 'startBuildPoller: discoveryUrl must be a non-empty string');
    // The message must not show the value.
    assert(isNonEmptyString(deployKey), 'startBuildPoller: deployKey must be a non-empty string');
    assert(Number.isInteger(intervalMs) && intervalMs >= 0, 'startBuildPoller: intervalMs must be a non-negative integer');

    const samples = [];

    // An object, so the loop's condition is seen to change.
    const state = { stopping: false };

    async function ask(kind) {
        const controller = new AbortController();
        const timer = clock.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

        let status = null;
        let buildId = null;

        try {
            const response = await sendRequest(kind === 'page' ? pageUrl : discoveryUrl, {
                headers: kind === 'page' ? {} : { authorization: `Bearer ${ deployKey }`, accept: 'application/json' },
                redirect: 'manual',
                signal: controller.signal,
            });

            status = response.status;

            const text = await response.text();

            if (kind === 'discovery' && status === 200) {
                buildId = readRunningBuildId(text);
            }
        } catch {
            // No answer. The sample says so with a null status.
        } finally {
            clock.clearTimeout(timer);
        }

        samples.push(Object.freeze({ kind, status, buildId, at: clock.now() }));
    }

    function sleep(milliseconds) {
        return new Promise((resolve) => {
            clock.setTimeout(resolve, milliseconds);
        });
    }

    async function loop() {
        while (!state.stopping) {
            // eslint-disable-next-line no-await-in-loop
            await ask('page');

            if (state.stopping) {
                break;
            }

            // eslint-disable-next-line no-await-in-loop
            await ask('discovery');
            // eslint-disable-next-line no-await-in-loop
            await sleep(intervalMs);
        }

        return samples;
    }

    const finished = loop();

    return {
        samples,

        /** Ends the loop after the request in flight, and resolves every sample. */
        stop() {
            state.stopping = true;
            return finished;
        },

        /**
         * Waits until discovery's last `count` answers all reported the build.
         * @param {string} buildId
         * @param {number} count
         * @param {number} timeoutMs
         * @returns {Promise<boolean>} False when the wait ended first.
         */
        async waitForBuild(buildId, count, timeoutMs) {
            const deadline = clock.now() + timeoutMs;

            for (;;) {
                if (countTrailingAnswers(samples, buildId) >= count) {
                    return true;
                }

                if (state.stopping || clock.now() >= deadline) {
                    return false;
                }

                // eslint-disable-next-line no-await-in-loop
                await sleep(WAIT_STEP_MS);
            }
        },
    };
}

/**
 * How many of discovery's latest answers, counted back from the last one,
 * reported the build.
 *
 * @param {PollSample[]} samples
 * @param {string} buildId
 * @returns {number}
 */
export function countTrailingAnswers(samples, buildId) {
    let count = 0;

    for (let index = samples.length - 1; index >= 0; index -= 1) {
        const sample = samples[index];

        if (sample.kind === 'discovery') {
            if (sample.buildId !== buildId) {
                break;
            }

            count += 1;
        }
    }

    return count;
}

/**
 * What a poll across a code deploy saw.
 *
 * @param {PollSample[]} samples
 * @param {Object} builds
 * @param {string} builds.oldBuildId - The build the site ran before the deploy.
 * @param {string} builds.newBuildId - The build the deploy made.
 * @param {number} [builds.since] - A time to count from in `failures[].afterMs`. Defaults to the first sample's.
 * @returns {{ total: number, failures: Array<{ kind: string, status: number, afterMs: number }>, unanswered: number, sawOld: boolean, sawNew: boolean, oldBeforeNew: boolean, otherBuilds: number, overlapMs: number }}
 *     `failures` are the answers with a 5xx status. `unanswered` counts
 *     requests no answer came for. `otherBuilds` counts discovery answers
 *     that named neither build. `overlapMs` is the time from the first
 *     answer of the new build to the last answer of the old one: how long
 *     both were being served. 0 when the old one was never seen after the
 *     new one.
 */
export function summarizePoll(samples, { oldBuildId, newBuildId, since }) {
    const origin = since ?? samples[0]?.at ?? 0;
    const discovery = samples.filter(({ kind }) => kind === 'discovery');

    const firstOld = discovery.find(({ buildId }) => buildId === oldBuildId);
    const firstNew = discovery.find(({ buildId }) => buildId === newBuildId);
    const lastOld = discovery.findLast(({ buildId }) => buildId === oldBuildId);

    return {
        total: samples.length,
        failures: samples
            .filter(({ status }) => status !== null && status >= 500)
            .map(({ kind, status, at }) => ({ kind, status, afterMs: at - origin })),
        unanswered: samples.filter(({ status }) => status === null).length,
        sawOld: Boolean(firstOld),
        sawNew: Boolean(firstNew),
        oldBeforeNew: Boolean(firstOld && firstNew && firstOld.at <= firstNew.at && discovery.indexOf(firstOld) < discovery.indexOf(firstNew)),
        otherBuilds: discovery.filter(({ status, buildId }) => status === 200 && buildId !== oldBuildId && buildId !== newBuildId).length,
        overlapMs: firstNew && lastOld && lastOld.at > firstNew.at ? lastOld.at - firstNew.at : 0,
    };
}

/**
 * The failing answers of a summary, as lines for an assertion message: the
 * first few, each with its status and its time. Never a header or a body.
 *
 * @param {{ failures: Array<{ kind: string, status: number, afterMs: number }> }} summary
 * @returns {string}
 */
export function describeFailures(summary) {
    const lines = summary.failures.slice(0, MAX_LISTED).map(({ kind, status, afterMs }) => {
        return `${ kind } answered ${ status } at ${ afterMs } ms`;
    });

    if (summary.failures.length > MAX_LISTED) {
        lines.push(`and ${ summary.failures.length - MAX_LISTED } more`);
    }

    return lines.join('; ');
}


function readRunningBuildId(text) {
    try {
        const buildId = JSON.parse(text)?.data?.attributes?.runningBuildId;

        return isNonEmptyString(buildId) ? buildId : null;
    } catch {
        return null;
    }
}
