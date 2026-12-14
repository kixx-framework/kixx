import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy } from 'kixx-assert';

import {
    countTrailingAnswers,
    describeFailures,
    startBuildPoller,
    summarizePoll,
} from '../../../../test-app/test/test-helpers/build-poller.js';
import { createFakeClock } from '../../lib/process-fakes.js';


// A sentinel: it may be sent to the discovery URL and nothing else.
const DEPLOY_KEY = `kxdk_${ 'ab'.repeat(32) }`;

const PAGE_URL = 'https://site.example/';
const DISCOVERY_URL = 'https://site.example/publishing-api/v1/';

function discoveryBody(buildId) {
    return JSON.stringify({ data: { attributes: { runningBuildId: buildId } } });
}

// A site that answers each discovery request from a list, in order, and
// repeats the last entry. An entry is a build id, a status, or null for no
// answer.
function createSite(discoveryAnswers, { pageStatus = () => 200 } = {}) {
    const requests = [];

    let asked = 0;

    async function fetch(url, init) {
        requests.push({ url, init });

        if (url === PAGE_URL) {
            return new Response('<p>page</p>', { status: pageStatus(requests.length) });
        }

        const answer = discoveryAnswers[Math.min(asked, discoveryAnswers.length - 1)];

        asked += 1;

        if (answer === null) {
            throw new TypeError(`fetch failed with ${ init.headers.authorization }`);
        }

        if (typeof answer === 'number') {
            return new Response('unavailable', { status: answer });
        }

        return new Response(discoveryBody(answer), { status: 200 });
    }

    return { fetch, requests };
}

function sample(kind, status, buildId, at) {
    return { kind, status, buildId, at };
}


describe('test-app/test/test-helpers/build-poller.js', ({ describe }) => {

    describe('startBuildPoller()', ({ it }) => {
        it('asks for the page and discovery in turn, and records status, build, and time', async () => {
            const clock = createFakeClock(5000);
            const site = createSite([ 'old', 'old', 'new' ]);
            const poller = startBuildPoller({ fetch: site.fetch, clock, pageUrl: PAGE_URL, discoveryUrl: DISCOVERY_URL, deployKey: DEPLOY_KEY });

            assertEqual(true, await poller.waitForBuild('new', 1, 5000));

            const samples = await poller.stop();

            assertEqual(
                'page,discovery,page,discovery,page,discovery',
                samples.slice(0, 6).map(({ kind }) => kind).join(','),
            );
            assertEqual('old,old,new', samples.filter(({ kind }) => kind === 'discovery').slice(0, 3).map(({ buildId }) => buildId).join(','));
            assert(samples.every(({ status }) => status === 200));
            assertEqual(null, samples[0].buildId);

            // 250 ms after each pair.
            assertEqual(5000, samples[1].at);
            assertEqual(5250, samples[3].at);
        });

        it('sends the deploy key to discovery only, and follows no redirect', async () => {
            const clock = createFakeClock();
            const site = createSite([ 'old' ]);
            const poller = startBuildPoller({ fetch: site.fetch, clock, pageUrl: PAGE_URL, discoveryUrl: DISCOVERY_URL, deployKey: DEPLOY_KEY });

            await poller.waitForBuild('old', 2, 5000);
            await poller.stop();

            for (const { url, init } of site.requests) {
                assertEqual('manual', init.redirect);
                assertEqual(url === DISCOVERY_URL ? `Bearer ${ DEPLOY_KEY }` : undefined, init.headers.authorization);
            }
        });

        it('records a request with no answer as a null status, and keeps no error or key', async () => {
            const clock = createFakeClock();
            const site = createSite([ null, 503, 'new' ]);
            const poller = startBuildPoller({ fetch: site.fetch, clock, pageUrl: PAGE_URL, discoveryUrl: DISCOVERY_URL, deployKey: DEPLOY_KEY });

            await poller.waitForBuild('new', 1, 5000);

            const samples = await poller.stop();
            const discovery = samples.filter(({ kind }) => kind === 'discovery');

            assertEqual('null,503,200', discovery.slice(0, 3).map(({ status }) => String(status)).join(','));
            assertEqual(null, discovery[1].buildId);
            assertFalsy(JSON.stringify(samples).includes(DEPLOY_KEY));
            assertEqual('at,buildId,kind,status', Object.keys(samples[0]).sort().join(','));
        });

        it('waitForBuild() needs the answers in a row, and resolves false when the wait ends', async () => {
            const clock = createFakeClock();
            const site = createSite([ 'new', 'old', 'new', 'new', 'old' ]);
            const poller = startBuildPoller({ fetch: site.fetch, clock, pageUrl: PAGE_URL, discoveryUrl: DISCOVERY_URL, deployKey: DEPLOY_KEY });

            assertEqual(true, await poller.waitForBuild('new', 2, 5000));
            assertEqual(4, poller.samples.filter(({ kind }) => kind === 'discovery').length);

            const before = clock.now();

            assertEqual(false, await poller.waitForBuild('new', 3, 2000));
            assert(clock.now() >= before + 2000);

            await poller.stop();
        });

        it('stop() ends the loop: no request follows', async () => {
            const clock = createFakeClock();
            const site = createSite([ 'old' ]);
            const poller = startBuildPoller({ fetch: site.fetch, clock, pageUrl: PAGE_URL, discoveryUrl: DISCOVERY_URL, deployKey: DEPLOY_KEY });

            await poller.waitForBuild('old', 1, 5000);
            await poller.stop();

            const asked = site.requests.length;

            await new Promise((resolve) => {
                clock.setTimeout(resolve, 5000);
            });

            assertEqual(asked, site.requests.length);
            assertEqual(false, await poller.waitForBuild('never', 1, 5000));
        });
    });

    describe('countTrailingAnswers()', ({ it }) => {
        it('counts discovery\'s latest answers for the build, and skips pages', () => {
            const samples = [
                sample('discovery', 200, 'new', 1),
                sample('discovery', 200, 'old', 2),
                sample('discovery', 200, 'new', 3),
                sample('page', 200, null, 4),
                sample('discovery', 200, 'new', 5),
                sample('page', 200, null, 6),
            ];

            assertEqual(2, countTrailingAnswers(samples, 'new'));
            assertEqual(0, countTrailingAnswers(samples, 'old'));
            assertEqual(0, countTrailingAnswers([], 'new'));
        });

        it('a failed discovery answer breaks the run', () => {
            const samples = [ sample('discovery', 200, 'new', 1), sample('discovery', 503, null, 2) ];

            assertEqual(0, countTrailingAnswers(samples, 'new'));
        });
    });

    describe('summarizePoll()', ({ it }) => {
        it('a clean deploy: old, then both for a while, then new', () => {
            const summary = summarizePoll([
                sample('page', 200, null, 1000),
                sample('discovery', 200, 'old', 1100),
                sample('discovery', 200, 'new', 2000),
                sample('page', 200, null, 2100),
                sample('discovery', 200, 'old', 2600),
                sample('discovery', 200, 'new', 3000),
            ], { oldBuildId: 'old', newBuildId: 'new' });

            assertEqual(6, summary.total);
            assertEqual(0, summary.failures.length);
            assertEqual(0, summary.unanswered);
            assertEqual(true, summary.sawOld);
            assertEqual(true, summary.sawNew);
            assertEqual(true, summary.oldBeforeNew);
            assertEqual(0, summary.otherBuilds);
            assertEqual(600, summary.overlapMs);
        });

        it('no overlap when the old build is never seen after the new one', () => {
            const summary = summarizePoll([
                sample('discovery', 200, 'old', 1000),
                sample('discovery', 200, 'new', 2000),
            ], { oldBuildId: 'old', newBuildId: 'new' });

            assertEqual(0, summary.overlapMs);
            assertEqual(true, summary.oldBeforeNew);
        });

        it('lists every 5xx answer with its time from the start given, and counts the unanswered apart', () => {
            const summary = summarizePoll([
                sample('discovery', 200, 'old', 1000),
                sample('page', 503, null, 1500),
                sample('discovery', 500, null, 1600),
                sample('page', null, null, 1700),
                sample('page', 404, null, 1800),
                sample('discovery', 200, 'new', 2000),
            ], { oldBuildId: 'old', newBuildId: 'new', since: 1200 });

            assertEqual(
                JSON.stringify([ { kind: 'page', status: 503, afterMs: 300 }, { kind: 'discovery', status: 500, afterMs: 400 } ]),
                JSON.stringify(summary.failures),
            );
            assertEqual(1, summary.unanswered);
        });

        it('says when a build was never seen, when the new one came first, and when discovery named another', () => {
            const never = summarizePoll([ sample('discovery', 200, 'new', 1) ], { oldBuildId: 'old', newBuildId: 'new' });
            const reversed = summarizePoll([
                sample('discovery', 200, 'new', 1),
                sample('discovery', 200, 'old', 2),
                sample('discovery', 200, 'third', 3),
            ], { oldBuildId: 'old', newBuildId: 'new' });

            assertEqual(false, never.sawOld);
            assertEqual(false, never.oldBeforeNew);
            assertEqual(false, reversed.oldBeforeNew);
            assertEqual(1, reversed.otherBuilds);
            assertEqual(0, summarizePoll([], { oldBuildId: 'old', newBuildId: 'new' }).total);
        });
    });

    describe('describeFailures()', ({ it }) => {
        it('lists the first five and counts the rest', () => {
            const failures = Array.from({ length: 7 }, (_, index) => ({ kind: 'page', status: 503, afterMs: index * 100 }));

            assertEqual(
                'page answered 503 at 0 ms; page answered 503 at 100 ms; page answered 503 at 200 ms; '
                + 'page answered 503 at 300 ms; page answered 503 at 400 ms; and 2 more',
                describeFailures({ failures }),
            );
            assertEqual('', describeFailures({ failures: [] }));
        });
    });
});
