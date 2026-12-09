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
    NEW_BUILD_ID,
    ORIGIN,
    RUNNING_BUILD_ID,
    TOKEN,
    WORKER,
    catchAsyncError,
    makeDeployScenario,
    makePointer,
} from '../../helpers/deploy-scenario.js';


const BROKEN_BUILD_ID = 'build-broken';

// No answer, an overload, and a failure: what a build that can't start gives.
const UNANSWERED = [
    [ null, 'Could not reach' ],
    [ 503, 'is overloaded' ],
    [ 500, 'Publishing API returned HTTP 500' ],
];

const DOWNTIME_WARNING = '--allow-downtime lets this deploy go on. The code is uploaded first';
const SECRETS_WARNING = 'An upload carries the secrets of version v2, not those of the version being served';
const UPLOADED_ANYWAY = 'but the code is uploaded anyway';

// The served build runs the commit's code, as after a revert of the bad commit.
const SAME_CODE = { [RUNNING_BUILD_ID]: makePointer({ code: { revision: HEAD, fingerprint: FINGERPRINT } }) };

function makeApiError(status, code) {
    return new PublishingApiError(`Publishing API returned HTTP ${ status }`, {
        status,
        errors: code ? [ { status: String(status), code, title: code, detail: 'A detail from the server.' } ] : [],
        method: 'GET',
        url: `${ ORIGIN }/publishing-api/v1/`,
        attempts: 1,
    });
}

// The running build fails its first request, and the new build answers.
function failOnce(status) {
    return { discover: { error: makeApiError(status), once: true } };
}

function plainText(buildId) {
    return [
        { type: 'plain_text', name: 'BUILD_ID', text: buildId },
        { type: 'plain_text', name: 'ENVIRONMENT', text: 'production' },
        { type: 'plain_text', name: 'BRANCH', text: 'main' },
    ];
}

// A Worker rolled back in the dashboard: v2 is its newest version, and v1
// serves at 100%. `deployments` replaces what serves.
function makeRolledBack(options) {
    const { deployments, ...rest } = options ?? {};

    return makeDeployScenario({
        ...rest,
        account: {
            scripts: {
                [WORKER]: {
                    versions: [
                        { id: 'v2', bindings: plainText(BROKEN_BUILD_ID) },
                        { id: 'v1', bindings: plainText(RUNNING_BUILD_ID) },
                    ],
                    deployments: deployments ?? [
                        { id: 'd3', versions: [ { version_id: 'v1', percentage: 100 } ] },
                        { id: 'd2', versions: [ { version_id: 'v2', percentage: 100 } ] },
                        { id: 'd1', versions: [ { version_id: 'v1', percentage: 100 } ] },
                    ],
                    secrets: [ 'API_KEY', 'DEPLOY_KEY_HASH' ],
                    workersDev: true,
                },
            },
        },
    });
}

const SPLIT = [ { id: 'd3', versions: [ { version_id: 'v2', percentage: 50 }, { version_id: 'v1', percentage: 50 } ] } ];

// Progress lines and requests in one list, to prove what came first.
function recordProgress(scenario) {
    scenario.args.onProgress = (message) => {
        scenario.progress.push(message);
        scenario.events.push(`progress:${ message }`);
    };

    return scenario;
}

function indexOfProgress(scenario, text) {
    return scenario.events.findIndex((event) => event.startsWith('progress:') && event.includes(text));
}

function firstWrite(scenario) {
    return scenario.events.indexOf(scenario.writes()[0]);
}


describe('cloudflare/run-deploy, --allow-downtime', ({ describe }) => {

    describe('a running build that does not answer', ({ it }) => {
        it('uploads the code first, as a recovery, when the site is unreachable, overloaded, or failing', async () => {
            for (const [ status, said ] of UNANSWERED) {
                const scenario = recordProgress(makeDeployScenario({
                    siteFailures: failOnce(status),
                    args: { allowDowntime: true },
                }));

                // eslint-disable-next-line no-await-in-loop
                const result = await runDeploy(scenario.args);

                assertEqual('code-first', result.mode, said);
                assertEqual('recovery', result.window, said);
                assertEqual(
                    JSON.stringify({ runningBuildUnreachable: true, newestVersionNotServed: false, servedVersionId: 'v1', newestVersionId: 'v1' }),
                    JSON.stringify(result.recovery),
                );
                assertEqual(NEW_BUILD_ID, result.buildId);
                assertEqual(RUNNING_BUILD_ID, result.previousBuildId);
                assertEqual(true, result.upload.deployed);
                assertEqual(NEW_BUILD_ID, result.publish.buildId);
                assertEqual(false, result.forced);

                // The warning, then the upload, then the first write to the site.
                const warning = indexOfProgress(scenario, DOWNTIME_WARNING);
                const upload = scenario.events.indexOf('cf.uploadScript');

                assert(warning !== -1 && warning < upload, `${ said }: the warning comes before the upload`);
                assertEqual('cf.uploadScript', scenario.writes()[0], said);
                assertMatches(`Build "${ RUNNING_BUILD_ID }" did not answer`, scenario.events[warning]);
                assertMatches(said, scenario.events[warning]);
                assertMatches('pages answer 503, or keep failing, until the new build is live', scenario.events[warning]);
                assertMatches('Whether the commit contains the commit the site is serving could not be checked.', scenario.events[warning]);

                // The content went to the new build, through the new build.
                assertEqual(NEW_BUILD_ID, scenario.site.state.assignments[0].buildId);
                assertEqual('prestage', scenario.site.state.assignments[0].assignment.intent);
                assertEqual(FINGERPRINT, scenario.site.state.builds.get(NEW_BUILD_ID).code.fingerprint);
                assertEqual(0, scenario.git.calls.containsCommit.length, 'the check can\'t be made');
            }
        });

        it('records the override when --force is given, since the check can\'t be made', async () => {
            const scenario = makeDeployScenario({
                siteFailures: failOnce(500),
                contained: false,
                args: { allowDowntime: true, force: true, forceReason: 'The live build is broken.' },
            });

            const result = await runDeploy(scenario.args);

            assertEqual('recovery', result.window);
            assertEqual(true, result.forced);
            assertEqual('The live build is broken.', result.forceReason);
            assertEqual(true, scenario.site.state.assignments[0].assignment.force);
            assertMatches('could not be checked, and the override is recorded.', scenario.progress.join('\n'));
        });

        it('is left incomplete (24) when the new build never answers, or the publish fails', async () => {
            const stuck = makeDeployScenario({
                siteFailures: { discover: makeApiError(500) },
                args: { allowDowntime: true, buildWaitLimitMs: 3000 },
            });

            const failing = makeDeployScenario({
                siteFailures: { ...failOnce(500), createRelease: makeApiError(503) },
                args: { allowDowntime: true },
            });

            const stuckError = await catchAsyncError(() => runDeploy(stuck.args));
            const failingError = await catchAsyncError(() => runDeploy(failing.args));

            assert(stuckError instanceof DeployIncompleteError, 'a DeployIncompleteError');
            assertEqual(24, describeError(stuckError).exitCode);
            assertEqual('waiting', stuckError.data.stage);
            assertEqual(1, stuck.account.callsTo('uploadScript').length);
            assertEqual(0, stuck.site.writes().length);

            assertEqual(24, describeError(failingError).exitCode);
            assertEqual('publishing', failingError.data.stage);
            assertEqual(0, failing.site.state.assignments.length);
        });

        it('reports the mode and the field on a dry run, and writes nothing', async () => {
            const scenario = makeDeployScenario({
                siteFailures: failOnce(500),
                args: { allowDowntime: true, dryRun: true },
            });

            const result = await runDeploy(scenario.args);

            assertEqual(true, result.dryRun);
            assertEqual('code-first', result.mode);
            assertEqual('recovery', result.window);
            assertEqual(true, result.recovery.runningBuildUnreachable);
            assertEqual(null, result.publish);
            assertEqual(null, result.upload.versionId);
            assertEqual(0, scenario.writes().length);
            assertEqual('v1', scenario.servedVersion().id);
        });
    });

    describe('what it never overrides in what the site answers', ({ it }) => {
        const cases = [
            [ 'a 401', { siteFailures: { getBuild: makeApiError(401) } } ],
            [ 'a 401 from discovery', { siteFailures: { discover: makeApiError(401) } } ],
            [ 'a 403', { siteFailures: { getBuild: makeApiError(403) } } ],
            [ 'a 404 from discovery', { siteFailures: { discover: makeApiError(404) } } ],
            [ 'a 404', { siteFailures: { getBuild: makeApiError(404) } } ],
            [ 'a 429', { siteFailures: { discover: makeApiError(429, 'TooManyFailedAttempts') } } ],
            [ 'a 400', { siteFailures: { getBuild: makeApiError(400) } } ],
            [ 'another build', { readRunningBuildId: () => 'build-elsewhere' } ],
            [ 'the given build already running', { args: { buildId: RUNNING_BUILD_ID } } ],
        ];

        it('refuses each exactly as without it, before any write', async () => {
            for (const [ label, options ] of cases) {
                const without = makeDeployScenario(options);
                const withIt = makeDeployScenario({ ...options, args: { ...options.args, allowDowntime: true } });

                // eslint-disable-next-line no-await-in-loop
                const expected = await catchAsyncError(() => runDeploy(without.args));
                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => runDeploy(withIt.args));

                assert(expected !== null && error !== null, `${ label }: refused`);
                assertEqual(expected.name, error.name, label);
                assertEqual(expected.message, error.message, label);
                assertEqual(describeError(expected).exitCode, describeError(error).exitCode, label);
                assertNotMatches('--allow-downtime', error.message, label);
                assertEqual(0, withIt.writes().length, label);
                assertEqual(0, withIt.account.callsTo('uploadScript').length, label);
                assertEqual(without.events.join('\n'), withIt.events.join('\n'), label);
                assertNotMatches('--allow-downtime', withIt.progress.join('\n'), label);
            }
        });

        it('refuses a rejected deploy key by name', async () => {
            const scenario = makeDeployScenario({
                siteFailures: { getBuild: makeApiError(401) },
                args: { allowDowntime: true },
            });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('DeployKeyRejectedError', error?.name);
            assert(!scenario.everythingSaid(null, error).includes(DEPLOY_KEY), 'the deploy key');
        });

        it('names the option for a contract change no differently: the code goes first without it', async () => {
            const options = { protocolVersions: { [RUNNING_BUILD_ID]: 3 } };
            const without = await runDeploy(makeDeployScenario(options).args);
            const withIt = await runDeploy(makeDeployScenario({ ...options, args: { allowDowntime: true } }).args);

            assertEqual('contract-change', withIt.window);
            assertEqual(null, withIt.recovery);
            assertEqual(JSON.stringify(without), JSON.stringify(withIt));
        });
    });

    describe('a Worker rolled back to an older version', ({ it }) => {
        it('is refused (22) without the option, and the message names it', async () => {
            const scenario = makeRolledBack();

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual(22, describeError(error).exitCode);
            assertEqual('v2', error.data.latestVersionId);
            assertMatches('Or run this again with --allow-downtime', error.message);
            assertEqual(0, scenario.writes().length);
            assertEqual(0, scenario.site.requests().length);
        });

        it('deploys with the option: the served version\'s build, the newest version\'s secrets', async () => {
            const scenario = recordProgress(makeRolledBack({ args: { allowDowntime: true } }));

            const result = await runDeploy(scenario.args);

            // The rolled-back build is healthy, so it takes the content first.
            assertEqual('code', result.mode);
            assertEqual(null, result.window);
            assertEqual(RUNNING_BUILD_ID, result.previousBuildId);
            assertEqual(
                JSON.stringify({ runningBuildUnreachable: false, newestVersionNotServed: true, servedVersionId: 'v1', newestVersionId: 'v2' }),
                JSON.stringify(result.recovery),
            );

            assertEqual('v1', scenario.account.callsTo('getScriptVersion').map(({ args }) => args[1]).join(','));
            assertEqual(`site.getBuild:${ RUNNING_BUILD_ID }`, scenario.site.requests()[1]);
            assert(!scenario.events.join('\n').includes(BROKEN_BUILD_ID), 'the newest version\'s build was used');

            const warning = indexOfProgress(scenario, SECRETS_WARNING);

            assert(warning !== -1 && warning < firstWrite(scenario), 'the warning comes before any write');
            assertMatches('The my-site Worker serves version v1, which is not its newest version (v2).', scenario.events[warning]);
            assertMatches('a secret changed since the rollback takes effect with this deploy', scenario.events[warning]);

            // The content first, then the code, as any `code` deploy.
            assertEqual(`site.assignBuild:${ NEW_BUILD_ID }`, scenario.writes().at(-2));
            assertEqual('cf.uploadScript', scenario.writes().at(-1));
            assertEqual('API_KEY,DEPLOY_KEY_HASH', result.secrets.inherited.join(','));
            assertEqual('API_KEY,DEPLOY_KEY_HASH', Array.from(scenario.account.state.scripts.get(WORKER).secrets).sort().join(','));
            assertEqual(NEW_BUILD_ID, scenario.servedVersion().bindings.find(({ name }) => name === 'BUILD_ID').text);
            assertEqual(true, result.upload.deployed);
        });

        it('uploads the code when the served build already runs it, so the newest version is served again', async () => {
            const scenario = recordProgress(makeRolledBack({ builds: SAME_CODE, args: { allowDowntime: true } }));

            const result = await runDeploy(scenario.args);

            assertEqual('code', result.mode);
            assertEqual(null, result.window);
            assertEqual(NEW_BUILD_ID, result.buildId);
            assertEqual(RUNNING_BUILD_ID, result.previousBuildId);
            assertEqual(true, result.recovery.newestVersionNotServed);
            assertEqual(true, result.upload.deployed);

            // The content is staged through the rolled-back build, then one upload.
            assertEqual(1, scenario.account.callsTo('uploadScript').length);
            assertEqual(`site.assignBuild:${ NEW_BUILD_ID }`, scenario.writes().at(-2));
            assertEqual('cf.uploadScript', scenario.writes().at(-1));
            assertEqual('prestage', scenario.site.state.assignments[0].assignment.intent);

            const line = indexOfProgress(scenario, UPLOADED_ANYWAY);

            assert(line !== -1 && line < firstWrite(scenario), 'the line comes before any write');
            assertMatches(`This commit's code is the code build "${ RUNNING_BUILD_ID }" runs`, scenario.events[line]);
            assertMatches('so the my-site Worker\'s newest version is the one it serves again', scenario.events[line]);
            assertNotMatches('publishing content only', scenario.progress.join('\n'));

            // The Worker is no longer rolled back.
            const script = scenario.account.state.scripts.get(WORKER);

            assertEqual(script.versions[0], scenario.servedVersion().id);
            assert(![ 'v1', 'v2' ].includes(scenario.servedVersion().id), 'a new version is served');
            assertEqual(NEW_BUILD_ID, scenario.servedVersion().bindings.find(({ name }) => name === 'BUILD_ID').text);
        });

        it('reports that upload on a dry run, and writes nothing', async () => {
            const scenario = makeRolledBack({ builds: SAME_CODE, args: { allowDowntime: true, dryRun: true } });

            const result = await runDeploy(scenario.args);

            assertEqual('code', result.mode);
            assertEqual(NEW_BUILD_ID, result.buildId);
            assertEqual(null, result.upload.versionId);
            assertMatches(UPLOADED_ANYWAY, scenario.progress.join('\n'));
            assertEqual(0, scenario.writes().length);
            assertEqual('v1', scenario.servedVersion().id);
        });

        it('is still refused (22) without the option when the served build runs the commit\'s code', async () => {
            const scenario = makeRolledBack({ builds: SAME_CODE });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual(22, describeError(error).exitCode);
            assertEqual(0, scenario.writes().length);
            assertEqual(0, scenario.site.requests().length);
        });

        it('is refused (22) when it is split across two versions, with and without the option', async () => {
            for (const allowDowntime of [ false, true ]) {
                const scenario = makeRolledBack({ deployments: SPLIT, args: { allowDowntime } });

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => runDeploy(scenario.args));

                assertEqual('WorkerVersionNotDeployed', error?.code);
                assertEqual(22, describeError(error).exitCode);
                assertEqual('v2,v1', error.data.servedVersionIds.join(','));
                assertNotMatches('--allow-downtime', error.message);
                assertEqual(0, scenario.writes().length);
                assertEqual(0, scenario.site.requests().length);
                assert(!scenario.events.includes('cf.listScriptSecretNames'), 'read the secret names');
            }
        });

        it('still refuses a required secret the newest version lacks', async () => {
            const scenario = makeRolledBack({ args: { allowDowntime: true } });

            scenario.account.state.scripts.get(WORKER).secrets.delete('DEPLOY_KEY_HASH');

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('UsageError', error?.name);
            assertMatches('lacks a secret the app requires: DEPLOY_KEY_HASH', error.message);
            assertEqual(0, scenario.writes().length);
        });

        it('reports the mode and the field on a dry run, and writes nothing', async () => {
            const scenario = makeRolledBack({ args: { allowDowntime: true, dryRun: true } });

            const result = await runDeploy(scenario.args);

            assertEqual('code', result.mode);
            assertEqual(true, result.recovery.newestVersionNotServed);
            assertEqual('v2', result.recovery.newestVersionId);
            assertMatches(SECRETS_WARNING, scenario.progress.join('\n'));
            assertEqual(0, scenario.writes().length);
            assertEqual('v1', scenario.servedVersion().id);
        });
    });

    describe('both at once', ({ it }) => {
        it('reads the rolled-back Worker, then uploads the code first', async () => {
            const scenario = recordProgress(makeRolledBack({ siteFailures: failOnce(null), args: { allowDowntime: true } }));

            const result = await runDeploy(scenario.args);

            assertEqual('code-first', result.mode);
            assertEqual('recovery', result.window);
            assertEqual(
                JSON.stringify({ runningBuildUnreachable: true, newestVersionNotServed: true, servedVersionId: 'v1', newestVersionId: 'v2' }),
                JSON.stringify(result.recovery),
            );

            const secrets = indexOfProgress(scenario, SECRETS_WARNING);
            const downtime = indexOfProgress(scenario, DOWNTIME_WARNING);

            assert(secrets !== -1 && secrets < downtime && downtime < firstWrite(scenario), 'both warnings come before any write');
            assertEqual('cf.uploadScript', scenario.writes()[0]);
            assertEqual(NEW_BUILD_ID, scenario.site.state.assignments[0].buildId);
        });
    });

    describe('when neither applies', ({ it }) => {
        it('publishes content only, with no upload, when the Worker serves its newest version', async () => {
            const scenario = makeDeployScenario({ builds: SAME_CODE, args: { allowDowntime: true } });

            const result = await runDeploy(scenario.args);

            assertEqual('content', result.mode);
            assertEqual(null, result.recovery);
            assertEqual(null, result.upload);
            assertEqual(0, scenario.account.callsTo('uploadScript').length);
            assertNotMatches(UPLOADED_ANYWAY, scenario.progress.join('\n'));
        });

        it('changes no result, no request, and no progress line', async () => {
            const cases = [
                {},
                { builds: SAME_CODE },
                { worker: 'placeholder', builds: {} },
                { args: { dryRun: true } },
            ];

            for (const options of cases) {
                const without = makeDeployScenario(options);
                const withIt = makeDeployScenario({ ...options, args: { ...options.args, allowDowntime: true } });

                // eslint-disable-next-line no-await-in-loop
                const expected = await runDeploy(without.args);
                // eslint-disable-next-line no-await-in-loop
                const result = await runDeploy(withIt.args);

                assertEqual(null, result.recovery, expected.mode);
                assertEqual(JSON.stringify(expected), JSON.stringify(result), expected.mode);
                assertEqual(without.events.join('\n'), withIt.events.join('\n'), expected.mode);
                assertEqual(without.progress.join('\n'), withIt.progress.join('\n'), expected.mode);
            }
        });
    });

    describe('secrets', ({ it }) => {
        it('puts no token, deploy key, or binding text that is not plain text in anything it says', async () => {
            const sentinel = `sentinel-secret-text-${ Math.random().toString(16).slice(2) }`;
            const scenario = makeRolledBack({ siteFailures: failOnce(500), args: { allowDowntime: true } });
            const getScriptVersion = scenario.account.getScriptVersion;

            // What Cloudflare's schema allows: a text on a secret.
            scenario.account.getScriptVersion = async (...args) => {
                const version = await getScriptVersion(...args);

                version.resources.bindings.push({ type: 'secret_text', name: 'DEPLOY_KEY_HASH', text: sentinel });

                return version;
            };

            const result = await runDeploy(scenario.args);
            const said = scenario.everythingSaid(result);

            assert(!said.includes(sentinel), 'a secret\'s text');
            assert(!said.includes(TOKEN) && !said.includes(DEPLOY_KEY), 'a credential');
            assert(!JSON.stringify(scenario.account.callsTo('uploadScript')).includes(sentinel), 'the upload');
        });

        it('puts none in a refusal either', async () => {
            const scenario = makeRolledBack({ deployments: SPLIT, args: { allowDowntime: true } });
            const error = await catchAsyncError(() => runDeploy(scenario.args));
            const said = scenario.everythingSaid(null, error);

            assert(!said.includes(TOKEN) && !said.includes(DEPLOY_KEY), 'a credential');
        });
    });
});
