import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import runDeploy from '../../../lib/cloudflare/run-deploy.js';
import { DeployIncompleteError } from '../../../lib/cloudflare/errors.js';
import { describeError } from '../../../lib/exit-codes.js';
import PublishingApiError from '../../../lib/publishing/publishing-api-error.js';
import {
    DEPLOY_KEY,
    FINGERPRINT,
    HEAD,
    LIVE,
    NEW_BUILD_ID,
    ORIGIN,
    RUNNING_BUILD_ID,
    TOKEN,
    catchAsyncError,
    makeDeployScenario,
    makePointer,
} from '../../helpers/deploy-scenario.js';


const RELEASE_ID = 'release-of-hash-css-hash-page';

// The deployed app speaks an older Publishing API.
const OLD_PROTOCOL = { [RUNNING_BUILD_ID]: 3 };


describe('cloudflare/run-deploy, code first', ({ describe }) => {

    describe('an environment\'s first deploy', ({ it }) => {
        it('warns, uploads, waits for the new build, then publishes through it', async () => {
            const scenario = makeDeployScenario({ worker: 'placeholder', builds: {} });

            const result = await runDeploy(scenario.args);

            const afterTheReads = scenario.events.slice(scenario.events.indexOf('cf.listDurableObjectNamespaces') + 1);

            assertEqual([
                'cf.uploadScript',
                'cf.getLatestScriptVersionId',
                'cf.listScriptDeployments',
                'site.discover:fresh',
                `site.getBuild:${ NEW_BUILD_ID }:fresh`,
                'wait',
                'site.discover:fresh',
                `site.getBuild:${ NEW_BUILD_ID }:fresh`,
                'wait',
                'site.discover:fresh',
                `site.getBuild:${ NEW_BUILD_ID }:fresh`,
                'site.discover',
                `site.getBuild:${ NEW_BUILD_ID }`,
                'site.getObjectStatus',
                'site.uploadObject:hash-page',
                'site.createRelease',
                `site.assignBuild:${ NEW_BUILD_ID }`,
            ].join('\n'), afterTheReads.join('\n'));

            assertEqual('code-first', result.mode);
            assertEqual('first-deploy', result.window);
            assertEqual(NEW_BUILD_ID, result.buildId);
            assertEqual(null, result.previousBuildId);
            assertEqual(RELEASE_ID, result.publish.releaseId);
            assertEqual(NEW_BUILD_ID, result.publish.buildId);
            assertEqual(true, result.upload.deployed);
            assertEqual('1000,1000', scenario.waits.join(','));
        });

        it('asks nothing of the site before the upload', async () => {
            const scenario = makeDeployScenario({ worker: 'placeholder', builds: {} });

            await runDeploy(scenario.args);

            const firstRequest = scenario.events.findIndex((event) => event.startsWith('site.'));

            assert(scenario.events.indexOf('cf.uploadScript') < firstRequest, 'the upload precedes every request to the site');
        });

        it('gives the warning before the upload', async () => {
            const scenario = makeDeployScenario({ worker: 'placeholder', builds: {} });

            await runDeploy(scenario.args);

            const warning = scenario.progress.findIndex((line) => line.startsWith('This is the environment\'s first deploy.'));
            const uploading = scenario.progress.findIndex((line) => line.startsWith('Uploading 2 modules'));

            assert(warning !== -1 && warning < uploading, 'the warning comes first');
            assertMatches('Pages answer 503 until the code is live and its content is published', scenario.progress[warning]);
            assertMatches(`Waiting for build "${ NEW_BUILD_ID }" to answer at ${ ORIGIN }.`, scenario.progress.join('\n'));
        });

        it('creates the Durable Object namespaces and keeps the secrets', async () => {
            const scenario = makeDeployScenario({ worker: 'placeholder', builds: {} });

            const result = await runDeploy(scenario.args);

            assertEqual(
                'ContentAddressableIndexStore',
                scenario.account.state.durableObjectNamespaces.map((namespace) => namespace.class).join(','),
            );
            assertEqual('created', result.upload.durableObjects[0].status);
            assertEqual('API_KEY,DEPLOY_KEY_HASH', [ ...scenario.account.state.scripts.get('my-site').secrets ].sort().join(','));
        });

        it('pre-stages the build it runs, with the commit\'s code', async () => {
            const scenario = makeDeployScenario({ worker: 'placeholder', builds: {} });

            await runDeploy(scenario.args);

            assertEqual(JSON.stringify({
                intent: 'prestage',
                releaseId: RELEASE_ID,
                expectedAssignmentId: null,
                reason: 'publish',
                sourceRevision: HEAD,
                code: { revision: HEAD, fingerprint: FINGERPRINT },
            }), JSON.stringify(scenario.site.state.assignments[0].assignment));
        });

        it('starts counting again when an answer is not the new build\'s', async () => {
            let asked = 0;

            // The third discovery still comes from a location serving the
            // placeholder. Each discovery of the new build is followed by a
            // read of its record, so that is the fifth request.
            const scenario = makeDeployScenario({
                worker: 'placeholder',
                builds: {},
                readRunningBuildId(served) {
                    asked += 1;
                    return asked === 5 ? undefined : served;
                },
            });

            const result = await runDeploy(scenario.args);

            assertEqual(6, scenario.events.filter((event) => event === 'site.discover:fresh').length);
            assertEqual('code-first', result.mode);
        });

        it('counts an answer only when the new build can read its record', async () => {
            // A first deploy creates the content store's Durable Object
            // class, which may fail for some seconds.
            const scenario = makeDeployScenario({
                worker: 'placeholder',
                builds: {},
                siteFailures: { getBuild: { error: makeApiError(500), once: true } },
            });

            const result = await runDeploy(scenario.args);

            assertEqual('code-first', result.mode);
            assertEqual(NEW_BUILD_ID, result.publish.buildId);
            assertEqual(4, scenario.events.filter((event) => event === 'site.discover:fresh').length);
            assertEqual(4, scenario.events.filter((event) => event === `site.getBuild:${ NEW_BUILD_ID }:fresh`).length);
        });

        it('says the code is live when the new build can never read its record', async () => {
            const scenario = makeDeployScenario({
                worker: 'placeholder',
                builds: {},
                siteFailures: { getBuild: makeApiError(500) },
                args: { buildWaitLimitMs: 5000 },
            });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assert(error instanceof DeployIncompleteError, 'a DeployIncompleteError');
            assertEqual('waiting', error.data.stage);
            assertMatches(
                'within 5 seconds: it answered, but its last read of the build\'s record was HTTP status 500',
                error.message,
            );
            assertEqual(0, scenario.site.writes().length);
        });

        it('stops after the Cloudflare reads on a dry run', async () => {
            const scenario = makeDeployScenario({ worker: 'placeholder', builds: {}, args: { dryRun: true } });

            const result = await runDeploy(scenario.args);

            assertEqual(0, scenario.writes().length);
            assertEqual(0, scenario.site.requests().length);
            assertEqual('cf.listDurableObjectNamespaces', scenario.events.at(-1));
            assertEqual('code-first', result.mode);
            assertEqual('first-deploy', result.window);
            assertEqual(null, result.publish);
            assertEqual(null, result.upload.versionId);
            assertEqual('pending', result.upload.durableObjects[0].status);
        });
    });

    describe('a contract change', ({ it }) => {
        it('warns with the differences, checks the live commit, then uploads and publishes', async () => {
            const scenario = makeDeployScenario({ protocolVersions: OLD_PROTOCOL });

            const result = await runDeploy(scenario.args);

            const afterTheReads = scenario.events.slice(scenario.events.indexOf('cf.listDurableObjectNamespaces') + 1);

            assertEqual([
                'site.discover',
                `site.getBuild:${ RUNNING_BUILD_ID }`,
                'git.containsCommit',
                'cf.uploadScript',
                'cf.getLatestScriptVersionId',
                'cf.listScriptDeployments',
                'site.discover:fresh',
                `site.getBuild:${ NEW_BUILD_ID }:fresh`,
                'wait',
                'site.discover:fresh',
                `site.getBuild:${ NEW_BUILD_ID }:fresh`,
                'wait',
                'site.discover:fresh',
                `site.getBuild:${ NEW_BUILD_ID }:fresh`,
                'site.discover',
                `site.getBuild:${ NEW_BUILD_ID }`,
                'site.getObjectStatus',
                'site.uploadObject:hash-page',
                'site.createRelease',
                `site.assignBuild:${ NEW_BUILD_ID }`,
            ].join('\n'), afterTheReads.join('\n'));

            assertEqual('code-first', result.mode);
            assertEqual('contract-change', result.window);
            assertEqual(RUNNING_BUILD_ID, result.previousBuildId);
            assertEqual(LIVE, scenario.git.calls.containsCommit[0].commit);
            assertEqual(1, scenario.git.calls.containsCommit.length);

            const warning = scenario.progress.find((line) => line.startsWith('The deployed app and this project'));

            assertMatches('- Build assignment protocol: the server reports 3, and this kixx-dev speaks 4.', warning);
            assertMatches('pages answer 503 in between', warning);
        });

        it('writes nothing to the site before the upload', async () => {
            const scenario = makeDeployScenario({ protocolVersions: OLD_PROTOCOL });

            await runDeploy(scenario.args);

            const upload = scenario.events.indexOf('cf.uploadScript');
            const firstWrite = scenario.events.findIndex((event) => scenario.site.writes().includes(event));

            assert(upload < firstWrite, 'the upload precedes every write to the site');
        });

        it('refuses a commit that does not contain the live commit (17), before any write', async () => {
            const scenario = makeDeployScenario({ protocolVersions: OLD_PROTOCOL, contained: false });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('LiveCommitNotContained', error?.code);
            assertEqual(17, describeError(error).exitCode);
            assertEqual(0, scenario.writes().length);
        });

        it('records the override with the publish to the new build', async () => {
            const scenario = makeDeployScenario({
                protocolVersions: OLD_PROTOCOL,
                contained: false,
                args: { force: true, forceReason: 'Replacing a Studio edit.' },
            });

            const result = await runDeploy(scenario.args);

            assertEqual(true, result.forced);
            assertEqual('Replacing a Studio edit.', result.forceReason);
            assertEqual(true, scenario.site.state.assignments[0].assignment.force);
            assertEqual(1, scenario.git.calls.containsCommit.length);
        });

        it('goes on, and says so, when the old build can\'t be read', async () => {
            const unreadable = makeDeployScenario({
                protocolVersions: OLD_PROTOCOL,
                siteFailures: { getBuild: { error: makeApiError(500), once: true } },
            });
            const odd = makeDeployScenario({
                protocolVersions: OLD_PROTOCOL,
                builds: { [RUNNING_BUILD_ID]: makePointer({ liveSourceRevision: '--upload-pack=x' }) },
            });

            const first = await runDeploy(unreadable.args);
            const second = await runDeploy(odd.args);

            for (const [ scenario, result ] of [ [ unreadable, first ], [ odd, second ] ]) {
                assertEqual('contract-change', result.window);
                assertEqual(false, result.forced);
                assertEqual(0, scenario.git.calls.containsCommit.length);
                assertMatches('Could not check whether the commit contains the commit the site is serving', scenario.progress.join('\n'));
            }
        });

        it('checks nothing when the old build records no live commit', async () => {
            const scenario = makeDeployScenario({ protocolVersions: OLD_PROTOCOL, builds: {} });

            const result = await runDeploy(scenario.args);

            assertEqual('contract-change', result.window);
            assertEqual(0, scenario.git.calls.containsCommit.length);
            assertNotMatches('Could not check', scenario.progress.join('\n'));
        });

        it('makes the check and stops on a dry run', async () => {
            const scenario = makeDeployScenario({ protocolVersions: OLD_PROTOCOL, args: { dryRun: true } });

            const result = await runDeploy(scenario.args);

            assertEqual(0, scenario.writes().length);
            assertEqual('git.containsCommit', scenario.events.at(-1));
            assertEqual('contract-change', result.window);
            assertEqual(null, result.publish);
        });
    });

    describe('a deploy left incomplete (24)', ({ it }) => {
        it('says the code is live when the new build never answers, and a second run finishes', async () => {
            let stuck = true;

            const scenario = makeDeployScenario({
                worker: 'placeholder',
                builds: {},
                readRunningBuildId: (served) => (stuck ? undefined : served),
                args: { buildWaitLimitMs: 5000 },
            });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assert(error instanceof DeployIncompleteError, 'a DeployIncompleteError');
            assertEqual('DeployIncomplete', error.code);
            assertEqual(24, describeError(error).exitCode);
            assertEqual('waiting', error.data.stage);
            assertEqual(NEW_BUILD_ID, error.data.buildId);
            assertEqual(scenario.servedVersion().id, error.data.versionId);
            assertMatches(`The code of build "${ NEW_BUILD_ID }" is live on the my-site Worker`, error.message);
            assertMatches('pages answer 503', error.message);
            assertMatches('Run "kixx-dev deploy -e production" again to finish.', error.message);
            assertMatches('within 5 seconds: its last answer was HTTP status 503', error.message);
            assertEqual(5, scenario.events.filter((event) => event === 'site.discover:fresh').length);
            assertEqual(0, scenario.site.writes().length);

            // The build answers now, and has no content: a `code` deploy.
            stuck = false;
            scenario.args.generateUniqueId = () => 'second';

            const result = await runDeploy(scenario.args);

            assertEqual('code', result.mode);
            assertEqual(NEW_BUILD_ID, result.previousBuildId);
            assertEqual('2026-12-09T17-03-11Z-second', result.buildId);
            assertEqual('2026-12-09T17-03-11Z-second', scenario.servedVersion().bindings.find(({ name }) => name === 'BUILD_ID').text);
        });

        it('says so when the publish fails after the upload, and a second run finishes', async () => {
            const scenario = makeDeployScenario({
                worker: 'placeholder',
                builds: {},
                siteFailures: { createRelease: { error: makeApiError(503), once: true } },
            });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assert(error instanceof DeployIncompleteError, 'a DeployIncompleteError');
            assertEqual(24, describeError(error).exitCode);
            assertEqual('publishing', error.data.stage);
            assertEqual('ServerOverloadedError', error.cause.name);
            assertMatches('What failed while publishing:', error.message);
            assertEqual(0, scenario.site.state.assignments.length);

            const said = scenario.everythingSaid(null, error);

            assert(!said.includes(TOKEN) && !said.includes(DEPLOY_KEY), 'a secret in the failure');

            scenario.args.generateUniqueId = () => 'second';

            const result = await runDeploy(scenario.args);

            assertEqual('code', result.mode);
            assertEqual(1, scenario.site.state.assignments.length);
            assertEqual('2026-12-09T17-03-11Z-second', scenario.site.state.assignments[0].buildId);
        });

        it('does not call an upload Cloudflare refused incomplete', async () => {
            const scenario = makeDeployScenario({ worker: 'placeholder', builds: {} });

            scenario.account.failures.uploadScript = makeApiError(500);

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assert(!(error instanceof DeployIncompleteError), 'not a DeployIncompleteError');
            assertEqual(0, scenario.site.requests().length);
        });
    });
});


function makeApiError(status) {
    return new PublishingApiError(`Publishing API returned HTTP ${ status }`, {
        status,
        errors: [],
        method: 'GET',
        url: `${ ORIGIN }/publishing-api/v1/builds/${ RUNNING_BUILD_ID }`,
        attempts: 1,
    });
}
