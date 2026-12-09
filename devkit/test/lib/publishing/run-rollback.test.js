import fsp from 'node:fs/promises';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import runRollback, {
    ROLLBACK_SEARCH_PAGES,
    ROLLBACK_SEARCH_PAGE_SIZE,
    ROLLBACK_WARNING,
    findLastActivationOf,
    renderRollbackResult,
} from '../../../lib/publishing/run-rollback.js';
import { describeError } from '../../../lib/exit-codes.js';
import PublishingApiError from '../../../lib/publishing/publishing-api-error.js';


const ORIGIN = 'https://www.example.com';
const SITE = `the "production" environment at ${ ORIGIN }`;

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const COMMIT_C = 'c'.repeat(40);
const FINGERPRINT = `kxfp1:${ '1'.repeat(64) }`;

const RELEASE_1 = 'releaseone'.padEnd(26, 'a');
const RELEASE_2 = 'releasetwo'.padEnd(26, 'b');
const RELEASE_3 = 'releasethree'.padEnd(26, 'c');

// Held by the test's client only, as the real client holds the real one.
const DEPLOY_KEY = 'not-a-real-deploy-key';

const RESULT_KEYS = [
    'environment',
    'origin',
    'buildId',
    'releaseId',
    'previousReleaseId',
    'assignmentId',
    'sourceRevision',
    'codeFingerprint',
    'unchanged',
];

// An Activation, as `listBuildActivations()` resolves one.
function makeActivation(toReleaseId, sourceRevision, overrides) {
    return {
        buildId: 'build-1',
        assignmentId: `assignment-of-${ toReleaseId.slice(0, 10) }`,
        fromReleaseId: null,
        toReleaseId,
        activatedAt: '2026-12-01T10:00:00.000Z',
        reason: 'publish',
        actor: { type: 'deploy-key', id: '0123456789ab', name: 'Deploy key' },
        sourceRevision,
        summary: null,
        forceReason: null,
        ...overrides,
    };
}

// A build record, as `getBuild()` resolves one.
function makeBuild(overrides) {
    return {
        buildId: 'build-1',
        releaseId: RELEASE_2,
        assignedAt: '2026-12-02T09:00:00.000Z',
        assignmentId: 'assignment-2',
        code: { revision: COMMIT_A, fingerprint: FINGERPRINT },
        liveSourceRevision: COMMIT_C,
        ...overrides,
    };
}

// What the real client throws: `status` is null for a request that got no
// answer.
function makeApiError(status, apiCode, method = 'PUT') {
    const url = `${ ORIGIN }/publishing-api/v1/builds/build-1`;

    return new PublishingApiError(`Publishing API returned HTTP ${ status } from ${ method } ${ url }`, {
        status,
        errors: apiCode ? [ { status: String(status), code: apiCode, title: apiCode } ] : [],
        method,
        url,
        attempts: 1,
    });
}

// A client whose `listBuildActivations()` serves the given pages in order,
// each but the last with a cursor, and records what it was asked.
function makePagedClient(pages) {
    const requests = [];

    return {
        requests,

        async listBuildActivations(buildId, options) {
            requests.push({ buildId, ...options });

            const index = options.cursor === null ? 0 : Number(options.cursor.slice('page-'.length));

            return { items: pages[index], cursor: index + 1 < pages.length ? `page-${ index + 1 }` : null };
        },
    };
}

// One rollback with everything it talks to. The client has canned answers
// and records what it was asked in `events`, in order. With no options the
// server runs "build-1", which serves RELEASE_2 and served RELEASE_1 before
// it, and the rollback to RELEASE_1 succeeds.
//
// The tooling holds the two contract constants and nothing else, and there
// is no git: a rollback that fingerprinted a commit or ran git would throw.
function makeScenario(options) {
    const {
        releaseId = RELEASE_1,
        runningBuildId = 'build-1',
        build = makeBuild(),
        pages = [ [ makeActivation(RELEASE_2, COMMIT_C, { fromReleaseId: RELEASE_1 }), makeActivation(RELEASE_1, COMMIT_B) ] ],
        contract = { CONTENT_CONTRACT_VERSION: 2, ADDRESSING_FORMAT: 4 },
        capabilities,
        deployKeySource,
        failures = {},
    } = options ?? {};

    const events = [];
    const paged = makePagedClient(pages);

    const call = (name, detail) => {
        events.push(detail === undefined ? name : `${ name }:${ detail }`);

        if (failures[name]) {
            throw failures[name];
        }
    };

    const client = {
        // Never read by the rollback: the real client keeps its key private.
        deployKey: DEPLOY_KEY,
        assignments: [],
        activationRequests: paged.requests,

        async discover() {
            call('discover');

            return {
                runningBuildId,
                buildAssignmentProtocolVersion: 4,
                contentContractVersion: 2,
                addressingFormat: 4,
                limits: {},
                ...capabilities,
            };
        },

        async getBuild(buildId) {
            call('getBuild', buildId);
            return build;
        },

        async listBuildActivations(buildId, pageOptions) {
            call('listBuildActivations', buildId);
            return await paged.listBuildActivations(buildId, pageOptions);
        },

        async assignBuild(buildId, assignment) {
            call('assignBuild', buildId);
            this.assignments.push({ buildId, assignment });

            return makeBuild({
                releaseId: assignment.releaseId,
                assignmentId: 'assignment-3',
                liveSourceRevision: assignment.sourceRevision,
            });
        },
    };

    const args = {
        tooling: Object.freeze({ tooling: { ...contract } }),
        environment: { name: 'production', branch: 'main', origin: ORIGIN },
        client,
        releaseId,
    };

    if (deployKeySource !== undefined) {
        args.deployKeySource = deployKeySource;
    }

    return { args, events, client };
}

function makeResult(overrides) {
    return {
        environment: 'production',
        origin: ORIGIN,
        buildId: 'build-1',
        releaseId: RELEASE_1,
        previousReleaseId: RELEASE_2,
        assignmentId: 'assignment-3',
        sourceRevision: COMMIT_B,
        codeFingerprint: FINGERPRINT,
        unchanged: false,
        ...overrides,
    };
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('publishing/run-rollback', ({ describe }) => {

    describe('a rollback', ({ it }) => {
        it('reads the running build and its history, then makes the one write', async () => {
            const scenario = makeScenario();

            const result = await runRollback(scenario.args);

            assertEqual(
                'discover\ngetBuild:build-1\nlistBuildActivations:build-1\nassignBuild:build-1',
                scenario.events.join('\n'),
            );

            assertEqual(RESULT_KEYS.join(','), Object.keys(result).join(','));
            assertEqual(
                JSON.stringify({
                    environment: 'production',
                    origin: ORIGIN,
                    buildId: 'build-1',
                    releaseId: RELEASE_1,
                    previousReleaseId: RELEASE_2,
                    assignmentId: 'assignment-3',
                    sourceRevision: COMMIT_B,
                    codeFingerprint: FINGERPRINT,
                    unchanged: false,
                }),
                JSON.stringify(result),
            );
        });

        it('sends exactly a content-only publish with the reason "rollback"', async () => {
            const scenario = makeScenario();

            await runRollback(scenario.args);

            assertEqual(1, scenario.client.assignments.length);

            const [ { buildId, assignment } ] = scenario.client.assignments;

            assertEqual('build-1', buildId);

            // The Activation's commit, the build's own fingerprint, and the
            // assignment the build was read with. No override, and no actor:
            // the server derives who is asking.
            assertEqual(
                JSON.stringify({
                    intent: 'publish',
                    reason: 'rollback',
                    releaseId: RELEASE_1,
                    expectedAssignmentId: 'assignment-2',
                    sourceRevision: COMMIT_B,
                    codeFingerprint: FINGERPRINT,
                }),
                JSON.stringify(assignment),
            );
            assertEqual(false, Object.hasOwn(assignment, 'force'));
            assertEqual(false, Object.hasOwn(assignment, 'forceReason'));
            assertEqual(false, Object.hasOwn(assignment, 'actor'));
            assertEqual(false, Object.hasOwn(assignment, 'code'));
        });

        // The operator's case. R1 was first published from commit A. A
        // pre-stage from commit B then carried R1 onto this build, so the
        // build's history says R1 went live here with B. Later R2 went live
        // with C. Going back to R1 must send B: A is older than the code
        // this build runs.
        it('sends the commit the Release was last live with on this build, not the one it was first published from', async () => {
            const scenario = makeScenario({
                build: makeBuild({ releaseId: RELEASE_2, liveSourceRevision: COMMIT_C }),
                pages: [ [
                    makeActivation(RELEASE_2, COMMIT_C, { fromReleaseId: RELEASE_1 }),
                    makeActivation(RELEASE_1, COMMIT_B, { reason: 'carry-forward' }),
                ] ],
            });

            const result = await runRollback(scenario.args);
            const [ { assignment } ] = scenario.client.assignments;

            assertEqual(COMMIT_B, assignment.sourceRevision);
            assertEqual(FINGERPRINT, assignment.codeFingerprint);
            assertEqual(COMMIT_B, result.sourceRevision);
            assertEqual(FINGERPRINT, result.codeFingerprint);
            assertNotMatches(COMMIT_A, JSON.stringify(scenario.client.assignments));
        });

        it('takes the newest of two times the Release went live on the build', async () => {
            const scenario = makeScenario({
                pages: [ [
                    makeActivation(RELEASE_2, COMMIT_C),
                    makeActivation(RELEASE_1, COMMIT_B),
                    makeActivation(RELEASE_3, COMMIT_A),
                    makeActivation(RELEASE_1, COMMIT_A),
                ] ],
            });

            await runRollback(scenario.args);

            assertEqual(COMMIT_B, scenario.client.assignments[0].assignment.sourceRevision);
        });

        it('searches the history a page of one hundred at a time', async () => {
            const scenario = makeScenario({
                pages: [ [ makeActivation(RELEASE_2, COMMIT_C) ], [ makeActivation(RELEASE_1, COMMIT_B) ] ],
            });

            await runRollback(scenario.args);

            assertEqual(
                JSON.stringify([
                    { buildId: 'build-1', limit: 100, cursor: null },
                    { buildId: 'build-1', limit: 100, cursor: 'page-1' },
                ]),
                JSON.stringify(scenario.client.activationRequests),
            );
        });

        it('negotiates with the contract the project\'s Kixx writes', async () => {
            const scenario = makeScenario({ capabilities: { contentContractVersion: 3 } });

            const error = await catchAsyncError(() => runRollback(scenario.args));

            assertEqual('UnsupportedServerError', error?.code);
            assertEqual('discover', scenario.events.join('\n'));
        });
    });

    describe('a Release that is already live', ({ it }) => {
        it('changes nothing: no history is read and nothing is written', async () => {
            const scenario = makeScenario({ releaseId: RELEASE_2 });

            const result = await runRollback(scenario.args);

            assertEqual('discover\ngetBuild:build-1', scenario.events.join('\n'));
            assertEqual(0, scenario.client.assignments.length);

            assertEqual(RESULT_KEYS.join(','), Object.keys(result).join(','));
            assertEqual(
                JSON.stringify({
                    environment: 'production',
                    origin: ORIGIN,
                    buildId: 'build-1',
                    releaseId: RELEASE_2,
                    previousReleaseId: RELEASE_2,
                    assignmentId: 'assignment-2',
                    sourceRevision: null,
                    codeFingerprint: null,
                    unchanged: true,
                }),
                JSON.stringify(result),
            );
        });
    });

    describe('a refusal', ({ it }) => {
        it('refuses a blank Release id before any request', async () => {
            for (const releaseId of [ '', '   ' ]) {
                const scenario = makeScenario({ releaseId });

                const error = await catchAsyncError(() => runRollback(scenario.args));

                assertEqual('UsageError', error?.code);
                assertEqual(2, describeError(error).exitCode);
                assertMatches('"kixx-dev release list -e production" shows each Release with its id.', error.message);
                assertEqual(0, scenario.events.length);
            }
        });

        it('refuses a project whose Kixx lacks a contract constant (3) before any request', async () => {
            const scenario = makeScenario({ contract: { ADDRESSING_FORMAT: 4 } });

            const error = await catchAsyncError(() => runRollback(scenario.args));

            assertEqual(3, describeError(error).exitCode);
            assertEqual(0, scenario.events.length);
        });

        it('refuses when the server runs no build', async () => {
            const scenario = makeScenario({ runningBuildId: null });

            const error = await catchAsyncError(() => runRollback(scenario.args));

            assertEqual('UsageError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches(`The "production" environment at ${ ORIGIN } reports no running build`, error.message);
            assertMatches('the server was started without BUILD_ID, so there is no build to roll back', error.message);
            assertMatches('"kixx-dev publish -e production --build-id <id>"', error.message);
            assertEqual('discover', scenario.events.join('\n'));
        });

        it('refuses a running build with no Release (21)', async () => {
            const scenario = makeScenario({ build: null });

            const error = await catchAsyncError(() => runRollback(scenario.args));

            assertEqual('BuildNotFound', error?.code);
            assertEqual(21, describeError(error).exitCode);
            assertMatches(`Build "build-1" has no Release assigned yet in ${ SITE }, so there is nothing to roll back.`, error.message);
            assertEqual(JSON.stringify({ buildId: 'build-1' }), JSON.stringify(error.data));
            assertEqual('discover\ngetBuild:build-1', scenario.events.join('\n'));
        });

        it('refuses a running build with no code recorded (19), even when it serves the Release', async () => {
            for (const releaseId of [ RELEASE_1, RELEASE_2 ]) {
                const scenario = makeScenario({ releaseId, build: makeBuild({ code: null }) });

                const error = await catchAsyncError(() => runRollback(scenario.args));

                assertEqual('BuildCodeUnknown', error?.code);
                assertEqual(19, describeError(error).exitCode);
                assertMatches(`Build "build-1" has no code recorded in ${ SITE }`, error.message);
                assertMatches('takes no rollback', error.message);
                assertEqual(JSON.stringify({ buildId: 'build-1' }), JSON.stringify(error.data));
                assertEqual('discover\ngetBuild:build-1', scenario.events.join('\n'));
            }
        });

        it('refuses a Release the running build never served, and writes nothing', async () => {
            const scenario = makeScenario({ releaseId: RELEASE_3 });

            const error = await catchAsyncError(() => runRollback(scenario.args));

            assertEqual('UsageError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertEqual(
                `Build "build-1" in ${ SITE } has never served a Release with the id "${ RELEASE_3 }", so "release `
                + 'assign" can\'t go back to it. "kixx-dev release list -e production" shows what the build has '
                + 'served. A rollback can\'t go back past a code deploy: to bring back other content, restore it in '
                + 'git, push, and publish it with "kixx-dev publish -e production", or on Cloudflare, when the '
                + 'commit changes code too, with "kixx-dev deploy -e production".',
                error.message,
            );
            assertEqual('discover\ngetBuild:build-1\nlistBuildActivations:build-1', scenario.events.join('\n'));
            assertEqual(0, scenario.client.assignments.length);
        });

        it('refuses an id that names no Release the same way, with no request for the Release', async () => {
            const scenario = makeScenario({ releaseId: 'not-a-release-id' });

            const error = await catchAsyncError(() => runRollback(scenario.args));

            assertEqual('UsageError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches('has never served a Release with the id "not-a-release-id"', error.message);
            assertEqual('discover\ngetBuild:build-1\nlistBuildActivations:build-1', scenario.events.join('\n'));
        });

        it('refuses a Release a development server last made live, which recorded no commit', async () => {
            const scenario = makeScenario({
                pages: [ [
                    makeActivation(RELEASE_2, COMMIT_C),
                    makeActivation(RELEASE_1, null),
                    // An older Activation of the same Release has a commit.
                    // It is not the last time the Release went live.
                    makeActivation(RELEASE_1, COMMIT_A),
                ] ],
            });

            const error = await catchAsyncError(() => runRollback(scenario.args));

            assertEqual('UsageError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches(`A development server made the publish that last put Release ${ RELEASE_1 } live on build "build-1"`, error.message);
            assertMatches('so it can\'t be rolled back to', error.message);
            assertMatches('restore it in git, push, and publish it with "kixx-dev publish -e production"', error.message);
            assertEqual(0, scenario.client.assignments.length);
        });

        it('says where a refused deploy key was read from, and never the key', async () => {
            const scenario = makeScenario({
                deployKeySource: 'environment-variable',
                failures: { getBuild: makeApiError(401, 'DeployKeyRequired', 'GET') },
            });

            const error = await catchAsyncError(() => runRollback(scenario.args));

            assertEqual('DeployKeyRejectedError', error?.code);
            assertMatches('The key was read from the KIXX_DEPLOY_KEY environment variable.', error.message);
            assertNotMatches(DEPLOY_KEY, `${ error.message }${ String(error.stack) }`);
        });

        it('translates a failed read of the history', async () => {
            const scenario = makeScenario({ failures: { listBuildActivations: makeApiError(null, null, 'GET') } });

            const error = await catchAsyncError(() => runRollback(scenario.args));

            assertEqual('ServerUnreachableError', error?.code);
            assertEqual(0, scenario.client.assignments.length);
        });
    });

    describe('a failure of the build write', ({ it }) => {
        it('reports a 412 as a pointer conflict, and says to read the history and decide again', async () => {
            const scenario = makeScenario({ failures: { assignBuild: makeApiError(412, 'BuildPointerConflict') } });

            const error = await catchAsyncError(() => runRollback(scenario.args));

            assertEqual('BuildPointerConflictError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertEqual(
                `Someone else published to build "build-1" in ${ SITE } while this command ran, so nothing was `
                + 'assigned. Run "kixx-dev release list -e production" to see what is live now, and decide again.',
                error.message,
            );
            assertEqual(JSON.stringify({ releaseId: RELEASE_1, buildId: 'build-1' }), JSON.stringify(error.data));
            assertEqual('PublishingApiError', error.cause?.name);
        });

        it('does not find out whether a write with no answer landed, and says a second run is safe', async () => {
            const scenario = makeScenario({ failures: { assignBuild: makeApiError(null) } });

            const error = await catchAsyncError(() => runRollback(scenario.args));

            assertEqual('ServerUnreachableError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches(`The request that assigns Release ${ RELEASE_1 } to build "build-1" got no answer`, error.message);
            assertMatches('the assignment may or may not have been applied', error.message);
            assertMatches('Running the same command again is safe, and reports what is live.', error.message);
            assertEqual(JSON.stringify({ releaseId: RELEASE_1, buildId: 'build-1' }), JSON.stringify(error.data));

            // The write is the last request: nothing reads the build after it.
            assertEqual('assignBuild:build-1', scenario.events.at(-1));
            assertEqual(1, scenario.events.filter((event) => event.startsWith('getBuild')).length);
        });

        it('throws the refusal of the check when the build changed after it was read', async () => {
            const races = [
                [ 404, 'BuildNotFound', 21, 'so there is nothing to roll back' ],
                [ 409, 'BuildCodeUnknown', 19, 'takes no rollback' ],
            ];

            for (const [ status, apiCode, exitCode, text ] of races) {
                const scenario = makeScenario({ failures: { assignBuild: makeApiError(status, apiCode) } });

                const error = await catchAsyncError(() => runRollback(scenario.args));

                assertEqual(apiCode, error?.code);
                assertEqual(exitCode, describeError(error).exitCode);
                assertMatches(text, error.message);
                assertEqual(JSON.stringify({ buildId: 'build-1', releaseId: RELEASE_1 }), JSON.stringify(error.data));
            }
        });

        it('says nothing was assigned when the server refuses the key or is overloaded', async () => {
            const failures = [
                [ 401, 'DeployKeyRequired', 'DeployKeyRejectedError' ],
                [ 503, 'ContentStoreOverloaded', 'ServerOverloadedError' ],
                [ 429, 'TooManyFailedAttempts', 'UsageError' ],
            ];

            for (const [ status, apiCode, code ] of failures) {
                const scenario = makeScenario({ failures: { assignBuild: makeApiError(status, apiCode) } });

                const error = await catchAsyncError(() => runRollback(scenario.args));

                assertEqual(code, error?.code);
                assertEqual(2, describeError(error).exitCode);
                assert(error.message.endsWith('Nothing was assigned to build "build-1".'), apiCode);
            }
        });

        it('leaves an answer no check accounts for as a defect', async () => {
            const failure = makeApiError(404, 'ReleaseNotFound');
            const scenario = makeScenario({ failures: { assignBuild: failure } });

            const error = await catchAsyncError(() => runRollback(scenario.args));

            assert(error === failure, 'the transport error itself');
            assertEqual(1, describeError(error).exitCode);
        });
    });

    describe('what it never does', ({ it }) => {
        it('imports nothing that runs git or fingerprints a commit', async () => {
            const source = await fsp.readFile(new URL('../../../lib/publishing/run-rollback.js', import.meta.url), 'utf8');
            const imports = source.match(/^import .*$/gm).join('\n');

            assertNotMatches('/git/', imports);
            assertNotMatches('commit-fingerprint', imports);
            assertNotMatches('run-process', imports);
            assertNotMatches('node:', imports);
        });

        it('puts the deploy key in no result and no error', async () => {
            const scenario = makeScenario({ deployKeySource: 'secrets-file' });

            const result = await runRollback(scenario.args);

            assertNotMatches(DEPLOY_KEY, JSON.stringify(result));

            const failing = makeScenario({ releaseId: RELEASE_3, deployKeySource: 'secrets-file' });
            const error = await catchAsyncError(() => runRollback(failing.args));

            assertNotMatches(DEPLOY_KEY, `${ error.message }${ String(error.stack) }`);
        });

        it('takes a wrong argument as a caller\'s bug, before any request', async () => {
            const wrong = [
                { tooling: undefined },
                { tooling: {} },
                { environment: undefined },
                { environment: { name: 'production' } },
                { client: undefined },
                { releaseId: undefined },
                { releaseId: 42 },
            ];

            for (const overrides of wrong) {
                const scenario = makeScenario();

                const error = await catchAsyncError(() => runRollback({ ...scenario.args, ...overrides }));

                assertEqual('AssertionError', error?.name, JSON.stringify(overrides));
                assertEqual(0, scenario.events.length);
            }
        });
    });

    describe('findLastActivationOf()', ({ it }) => {
        const find = (client, releaseId = RELEASE_1) => findLastActivationOf({ client, buildId: 'build-1', releaseId });

        it('finds a match on the first page with one request', async () => {
            const match = makeActivation(RELEASE_1, COMMIT_B);
            const client = makePagedClient([ [ makeActivation(RELEASE_2, COMMIT_C), match ], [ makeActivation(RELEASE_1, COMMIT_A) ] ]);

            const found = await find(client);

            assert(found === match, 'the Activation as the client resolved it');
            assertEqual(JSON.stringify([ { buildId: 'build-1', limit: 100, cursor: null } ]), JSON.stringify(client.requests));
        });

        it('follows the cursor to a match on the third page', async () => {
            const match = makeActivation(RELEASE_1, COMMIT_B);
            const client = makePagedClient([
                [ makeActivation(RELEASE_2, COMMIT_C) ],
                [ makeActivation(RELEASE_3, COMMIT_C) ],
                [ match ],
                [ makeActivation(RELEASE_1, COMMIT_A) ],
            ]);

            const found = await find(client);

            assert(found === match, 'the match of the third page');
            assertEqual('null,page-1,page-2', client.requests.map(({ cursor }) => String(cursor)).join(','));
        });

        it('takes the newest of two matches', async () => {
            const newest = makeActivation(RELEASE_1, COMMIT_B);
            const client = makePagedClient([ [ makeActivation(RELEASE_2, COMMIT_C), newest, makeActivation(RELEASE_1, COMMIT_A) ] ]);

            assert(await find(client) === newest, 'the first match, newest first');
        });

        it('resolves null when the last page holds no match', async () => {
            const client = makePagedClient([ [ makeActivation(RELEASE_2, COMMIT_C) ], [ makeActivation(RELEASE_3, COMMIT_A) ] ]);

            assertEqual(null, await find(client));
            assertEqual(2, client.requests.length);
        });

        it('resolves null for a build with one empty page', async () => {
            const client = makePagedClient([ [] ]);

            assertEqual(null, await find(client));
            assertEqual(1, client.requests.length);
        });

        it('matches the Release a build changed to, never the one it changed from', async () => {
            const client = makePagedClient([ [ makeActivation(RELEASE_2, COMMIT_C, { fromReleaseId: RELEASE_1 }) ] ]);

            assertEqual(null, await find(client));
        });

        it('stops after ten pages, and never asks for an eleventh', async () => {
            const requests = [];

            // Every page has a cursor, and none has a match.
            const client = {
                async listBuildActivations(_buildId, options) {
                    requests.push(options);
                    return { items: [ makeActivation(RELEASE_2, COMMIT_C) ], cursor: `after-${ requests.length }` };
                },
            };

            assertEqual(null, await find(client));
            assertEqual(10, ROLLBACK_SEARCH_PAGES);
            assertEqual(100, ROLLBACK_SEARCH_PAGE_SIZE);
            assertEqual(10, requests.length);
            assertEqual('after-9', requests.at(-1).cursor);
        });
    });

    describe('renderRollbackResult()', ({ it }) => {
        it('prints what is live now, what was live before, the commit it recorded, and the warning', () => {
            assertEqual(
                [
                    'Rolled back build "build-1".',
                    '',
                    'Environment:  production',
                    `Site origin:  ${ ORIGIN }`,
                    `Live now:     ${ RELEASE_1 }`,
                    `Live before:  ${ RELEASE_2 }`,
                    `Commit:       bbbbbbbbbbbb (${ COMMIT_B })`,
                    '',
                    'The commit is the one this Release was last live with on build "build-1". The',
                    'site now records it as the commit its content comes from.',
                    '',
                    'Warning: The site now serves an older Release than the branch holds, so git is',
                    'ahead of the site. The next publish from the branch puts the newer content back.',
                    'To make the rollback last, revert the change in git, push, and publish.',
                    '',
                ].join('\n'),
                renderRollbackResult(makeResult()),
            );
        });

        it('prints the warning it returns for the command\'s data', () => {
            const text = renderRollbackResult(makeResult()).replace(/\s+/g, ' ');

            assertMatches(`Warning: ${ ROLLBACK_WARNING }`, text);
            assertMatches('git is ahead of the site', ROLLBACK_WARNING);
            assertMatches('The next publish from the branch puts the newer content back.', ROLLBACK_WARNING);
            assertMatches('revert the change in git, push, and publish', ROLLBACK_WARNING);
        });

        it('says nothing was changed for a Release that was already live, and claims no rollback', () => {
            const text = renderRollbackResult(makeResult({
                releaseId: RELEASE_2,
                previousReleaseId: RELEASE_2,
                assignmentId: 'assignment-2',
                sourceRevision: null,
                codeFingerprint: null,
                unchanged: true,
            }));

            assertEqual(
                [
                    `Build "build-1" already serves Release ${ RELEASE_2 }. Nothing was`,
                    'changed.',
                    '',
                    'If an earlier rollback put that Release there, git is ahead of the site: the',
                    'next publish from the branch puts the newer content back. To make the rollback',
                    'last, revert the change in git, push, and publish.',
                    '',
                ].join('\n'),
                text,
            );
            assertNotMatches('Rolled back', text);
            assertNotMatches('Warning:', text);
        });
    });
});
