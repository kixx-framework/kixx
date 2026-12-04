import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import listHistory, { HISTORY_PAGE_SIZE, renderHistory } from '../../../lib/publishing/list-history.js';
import { describeError } from '../../../lib/exit-codes.js';
import PublishingApiError from '../../../lib/publishing/publishing-api-error.js';


const ORIGIN = 'https://www.example.com';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

const RELEASE_1 = 'releaseone'.padEnd(26, 'a');
const RELEASE_2 = 'releasetwo'.padEnd(26, 'b');
const RELEASE_3 = 'releasethree'.padEnd(26, 'c');

const DEPLOY_KEY_ACTOR = Object.freeze({ type: 'deploy-key', id: '0123456789ab', name: 'Deploy key' });

const HISTORY_KEYS = [
    'runningBuildId',
    'liveReleaseId',
    'liveSourceRevision',
    'releases',
    'releasesHasMore',
    'activations',
    'activationsHasMore',
];

// A Release record, as `listReleases()` resolves one.
function makeRelease(releaseId, overrides) {
    return {
        releaseId,
        createdAt: '2026-12-01T10:00:00.000Z',
        createdBy: DEPLOY_KEY_ACTOR,
        objectCount: 41,
        totalBytes: 1_234_567,
        contractVersion: 2,
        provenance: { sourceRevision: COMMIT_A, client: 'kixx-dev', intendedForBuildId: 'build-1' },
        ...overrides,
    };
}

// An Activation, as `listBuildActivations()` resolves one.
function makeActivation(toReleaseId, overrides) {
    return {
        buildId: 'build-1',
        assignmentId: 'assignment-1',
        fromReleaseId: null,
        toReleaseId,
        activatedAt: '2026-12-01T10:00:05.000Z',
        reason: 'publish',
        actor: DEPLOY_KEY_ACTOR,
        sourceRevision: COMMIT_A,
        summary: null,
        forceReason: null,
        ...overrides,
    };
}

function makeBuild(overrides) {
    return {
        buildId: 'build-1',
        releaseId: RELEASE_2,
        assignedAt: '2026-12-02T09:00:00.000Z',
        assignmentId: 'assignment-2',
        code: { revision: COMMIT_A, fingerprint: `kxfp1:${ '1'.repeat(64) }` },
        liveSourceRevision: COMMIT_B,
        ...overrides,
    };
}

// What the real client throws: `status` is null for a request that got no
// answer.
function makeApiError(status, apiCode, pathname = '/publishing-api/v1/') {
    const url = `${ ORIGIN }${ pathname }`;

    return new PublishingApiError(`Publishing API returned HTTP ${ status } from GET ${ url }`, {
        status,
        errors: apiCode ? [ { status: String(status), code: apiCode, title: apiCode } ] : [],
        method: 'GET',
        url,
        attempts: 1,
    });
}

// One read of the history, with a client of canned answers that records
// what it was asked in `events`. With no options the server runs "build-1",
// which serves the newer of two Releases after two Activations.
function makeScenario(options) {
    const {
        runningBuildId = 'build-1',
        build = makeBuild(),
        releases = { items: [ makeRelease(RELEASE_2, { provenance: { sourceRevision: COMMIT_B } }), makeRelease(RELEASE_1) ], cursor: null },
        activations = {
            items: [
                makeActivation(RELEASE_2, { assignmentId: 'assignment-2', fromReleaseId: RELEASE_1, sourceRevision: COMMIT_B }),
                makeActivation(RELEASE_1),
            ],
            cursor: null,
        },
        contract = { CONTENT_CONTRACT_VERSION: 2, ADDRESSING_FORMAT: 4 },
        capabilities,
        failures = {},
    } = options ?? {};

    const events = [];

    const call = (name, detail) => {
        events.push(detail === undefined ? name : `${ name }:${ detail }`);

        if (failures[name]) {
            throw failures[name];
        }
    };

    // Only the reads: a write would be a TypeError.
    const client = {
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

        async listReleases(pageOptions) {
            call('listReleases', JSON.stringify(pageOptions));
            return releases;
        },

        async getBuild(buildId) {
            call('getBuild', buildId);
            return build;
        },

        async listBuildActivations(buildId, pageOptions) {
            call('listBuildActivations', `${ buildId }:${ JSON.stringify(pageOptions) }`);
            return activations;
        },
    };

    return {
        events,
        args: {
            client,
            tooling: Object.freeze({ tooling: { ...contract } }),
            environment: { name: 'production', branch: 'main', origin: ORIGIN },
            deployKeySource: 'secrets-file',
        },
    };
}

// What the command hands renderHistory().
function makeHistory(overrides) {
    return {
        environment: 'production',
        origin: ORIGIN,
        runningBuildId: 'build-1',
        liveReleaseId: RELEASE_2,
        liveSourceRevision: COMMIT_B,
        releases: [
            { releaseId: RELEASE_2, createdAt: '2026-12-02T09:00:00.000Z', createdBy: DEPLOY_KEY_ACTOR, objectCount: 41, totalBytes: 1_234_567, sourceRevision: COMMIT_B, live: true },
            { releaseId: RELEASE_1, createdAt: '2026-12-01T10:00:00.000Z', createdBy: DEPLOY_KEY_ACTOR, objectCount: 1, totalBytes: 980, sourceRevision: COMMIT_A, live: false },
        ],
        releasesHasMore: false,
        activations: [
            makeActivation(RELEASE_2, { fromReleaseId: RELEASE_1, activatedAt: '2026-12-02T09:00:05.000Z', sourceRevision: COMMIT_B }),
            makeActivation(RELEASE_1),
        ],
        activationsHasMore: false,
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


describe('publishing/list-history', ({ describe }) => {

    describe('listHistory()', ({ it }) => {
        it('negotiates, then reads the Releases, the running build, and its Activations', async () => {
            const scenario = makeScenario();

            const history = await listHistory(scenario.args);

            assertEqual(
                [
                    'discover',
                    'listReleases:{"limit":20}',
                    'getBuild:build-1',
                    'listBuildActivations:build-1:{"limit":20}',
                ].join('\n'),
                scenario.events.join('\n'),
            );

            assertEqual(HISTORY_KEYS.join(','), Object.keys(history).join(','));
            assertEqual('build-1', history.runningBuildId);
            assertEqual(RELEASE_2, history.liveReleaseId);
            assertEqual(COMMIT_B, history.liveSourceRevision);
            assertEqual(false, history.releasesHasMore);
            assertEqual(false, history.activationsHasMore);
        });

        it('shows twenty of each list, and takes no option for it', () => {
            assertEqual(20, HISTORY_PAGE_SIZE);
        });

        it('lists each Release with its commit, and marks the one the running build serves', async () => {
            const scenario = makeScenario();

            const { releases } = await listHistory(scenario.args);

            assertEqual(
                JSON.stringify([
                    {
                        releaseId: RELEASE_2,
                        createdAt: '2026-12-01T10:00:00.000Z',
                        createdBy: DEPLOY_KEY_ACTOR,
                        objectCount: 41,
                        totalBytes: 1_234_567,
                        sourceRevision: COMMIT_B,
                        live: true,
                    },
                    {
                        releaseId: RELEASE_1,
                        createdAt: '2026-12-01T10:00:00.000Z',
                        createdBy: DEPLOY_KEY_ACTOR,
                        objectCount: 41,
                        totalBytes: 1_234_567,
                        sourceRevision: COMMIT_A,
                        live: false,
                    },
                ]),
                JSON.stringify(releases),
            );
        });

        it('has null for the commit of a Release a development server made', async () => {
            const scenario = makeScenario({
                releases: { items: [ makeRelease(RELEASE_1, { provenance: {} }), makeRelease(RELEASE_3, { provenance: undefined }) ], cursor: null },
            });

            const { releases } = await listHistory(scenario.args);

            assertEqual(null, releases[0].sourceRevision);
            assertEqual(null, releases[1].sourceRevision);
        });

        it('hands on each Activation as the server sent it', async () => {
            const activation = makeActivation(RELEASE_2, { forceReason: 'Replacing the Studio edit', anAttributeOfALaterServer: true });
            const scenario = makeScenario({ activations: { items: [ activation ], cursor: null } });

            const { activations } = await listHistory(scenario.args);

            assertEqual(JSON.stringify([ activation ]), JSON.stringify(activations));
        });

        it('says when older Releases and older Activations exist', async () => {
            const scenario = makeScenario({
                releases: { items: [ makeRelease(RELEASE_2) ], cursor: 'next-releases' },
                activations: { items: [ makeActivation(RELEASE_2) ], cursor: 'next-activations' },
            });

            const history = await listHistory(scenario.args);

            assertEqual(true, history.releasesHasMore);
            assertEqual(true, history.activationsHasMore);
        });

        it('reads no build when the server runs none, and shows the Releases alone', async () => {
            const scenario = makeScenario({ runningBuildId: null });

            const history = await listHistory(scenario.args);

            assertEqual('discover\nlistReleases:{"limit":20}', scenario.events.join('\n'));
            assertEqual(null, history.runningBuildId);
            assertEqual(null, history.liveReleaseId);
            assertEqual(null, history.liveSourceRevision);
            assertEqual(2, history.releases.length);
            assertEqual(false, history.releases.some(({ live }) => live));
            assertEqual(0, history.activations.length);
            assertEqual(false, history.activationsHasMore);
        });

        it('asks for no Activations of a running build that has no Release yet', async () => {
            const scenario = makeScenario({ build: null });

            const history = await listHistory(scenario.args);

            assertEqual('discover\nlistReleases:{"limit":20}\ngetBuild:build-1', scenario.events.join('\n'));
            assertEqual('build-1', history.runningBuildId);
            assertEqual(null, history.liveReleaseId);
            assertEqual(null, history.liveSourceRevision);
            assertEqual(0, history.activations.length);
        });

        it('has null for the live commit a development server did not record', async () => {
            const scenario = makeScenario({ build: makeBuild({ liveSourceRevision: null }) });

            const history = await listHistory(scenario.args);

            assertEqual(RELEASE_2, history.liveReleaseId);
            assertEqual(null, history.liveSourceRevision);
        });

        it('refuses a server that speaks another protocol, after the one discovery request', async () => {
            const scenario = makeScenario({ capabilities: { buildAssignmentProtocolVersion: 3 } });

            const error = await catchAsyncError(() => listHistory(scenario.args));

            assertEqual('UnsupportedServerError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertEqual('discover', scenario.events.join('\n'));
        });

        it('refuses a project whose Kixx lacks a contract constant (3) before any request', async () => {
            const scenario = makeScenario({ contract: { CONTENT_CONTRACT_VERSION: 2 } });

            const error = await catchAsyncError(() => listHistory(scenario.args));

            assertEqual('UnsupportedProjectVersion', error?.code);
            assertEqual(3, describeError(error).exitCode);
            assertEqual(0, scenario.events.length);
        });

        it('reports a server that can\'t be reached', async () => {
            const scenario = makeScenario({ failures: { discover: makeApiError(null) } });

            const error = await catchAsyncError(() => listHistory(scenario.args));

            assertEqual('ServerUnreachableError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches(`Could not reach the "production" environment at ${ ORIGIN }.`, error.message);
        });

        it('says where a refused deploy key was read from', async () => {
            const scenario = makeScenario({ failures: { listReleases: makeApiError(401, 'DeployKeyRequired', '/publishing-api/v1/releases') } });

            const error = await catchAsyncError(() => listHistory(scenario.args));

            assertEqual('DeployKeyRejectedError', error?.code);
            assertMatches('app.environments.production.deployKey in .kixx/secrets.json', error.message);
        });

        it('translates a failed read of the build or of its Activations', async () => {
            for (const name of [ 'getBuild', 'listBuildActivations' ]) {
                const scenario = makeScenario({ failures: { [name]: makeApiError(503, 'ContentStoreOverloaded', '/publishing-api/v1/builds/build-1') } });

                const error = await catchAsyncError(() => listHistory(scenario.args));

                assertEqual('ServerOverloadedError', error?.code, name);
            }
        });

        it('leaves an answer nothing accounts for as a defect', async () => {
            const failure = makeApiError(400, 'InvalidCursor', '/publishing-api/v1/releases');
            const scenario = makeScenario({ failures: { listReleases: failure } });

            const error = await catchAsyncError(() => listHistory(scenario.args));

            assert(error === failure, 'the transport error itself');
            assertEqual(1, describeError(error).exitCode);
        });

        it('takes a wrong argument as a caller\'s bug, before any request', async () => {
            const wrong = [
                { client: undefined },
                { tooling: undefined },
                { tooling: {} },
                { environment: undefined },
                { environment: { name: 'production', origin: null } },
                { environment: { name: '', origin: ORIGIN } },
            ];

            for (const overrides of wrong) {
                const scenario = makeScenario();

                const error = await catchAsyncError(() => listHistory({ ...scenario.args, ...overrides }));

                assertEqual('AssertionError', error?.name, JSON.stringify(overrides));
                assertEqual(0, scenario.events.length);
            }
        });
    });

    describe('renderHistory()', ({ it }) => {
        it('prints what is live, each Release with its whole id, and the running build\'s Activations', () => {
            assertEqual(
                [
                    'Environment:    production',
                    `Site origin:    ${ ORIGIN }`,
                    'Running build:  build-1',
                    `Live Release:   ${ RELEASE_2 }`,
                    `Live commit:    bbbbbbbbbbbb (${ COMMIT_B })`,
                    '',
                    'Releases, newest first:',
                    '',
                    `${ RELEASE_2 }  (live)`,
                    '  Created:  2026-12-02T09:00:00.000Z by Deploy key',
                    '  Commit:   bbbbbbbbbbbb',
                    '  Size:     41 objects, 1.2 MB',
                    '',
                    RELEASE_1,
                    '  Created:  2026-12-01T10:00:00.000Z by Deploy key',
                    '  Commit:   aaaaaaaaaaaa',
                    '  Size:     1 object, 980 bytes',
                    '',
                    'Activations of build "build-1", newest first:',
                    '',
                    'WHEN                      REASON   RELEASE                     COMMIT        BY',
                    `2026-12-02T09:00:05.000Z  publish  ${ RELEASE_2 }  bbbbbbbbbbbb  Deploy key`,
                    `2026-12-01T10:00:05.000Z  publish  ${ RELEASE_1 }  aaaaaaaaaaaa  Deploy key`,
                    '',
                ].join('\n'),
                renderHistory(makeHistory()),
            );
        });

        it('puts a Release id alone at the start of its line, so it can be copied', () => {
            const text = renderHistory(makeHistory());

            assertMatches(new RegExp(`^${ RELEASE_1 }$`, 'm'), text);
            assertMatches(new RegExp(`^${ RELEASE_2 } {2}\\(live\\)$`, 'm'), text);
        });

        it('says when the server runs no build, and shows the Releases alone', () => {
            const text = renderHistory(makeHistory({
                runningBuildId: null,
                liveReleaseId: null,
                liveSourceRevision: null,
                releases: makeHistory().releases.map((release) => ({ ...release, live: false })),
                activations: [],
            }));

            assertMatches('Running build:  none\n', text);
            assertMatches('The server was started without BUILD_ID, so it runs no build and serves no\nRelease.\n', text);
            assertMatches('Releases, newest first:', text);
            assertMatches(new RegExp(`^${ RELEASE_2 }$`, 'm'), text);
            assertNotMatches('Live Release:', text);
            assertNotMatches('(live)', text);
            assertNotMatches('Activations', text);
        });

        it('says when the running build has no Release yet, and shows the Releases alone', () => {
            const text = renderHistory(makeHistory({
                liveReleaseId: null,
                liveSourceRevision: null,
                releases: makeHistory().releases.map((release) => ({ ...release, live: false })),
                activations: [],
            }));

            assertMatches('Running build:  build-1\n', text);
            assertMatches('Build "build-1" has no Release assigned yet, so the site serves no content.', text);
            assertMatches('Releases, newest first:', text);
            assertNotMatches('Live Release:', text);
            assertNotMatches('Activations', text);
        });

        it('says when nothing has been published', () => {
            const text = renderHistory(makeHistory({
                runningBuildId: null,
                liveReleaseId: null,
                liveSourceRevision: null,
                releases: [],
                activations: [],
            }));

            assertMatches('No Release has been published to this environment yet.', text);
            assertNotMatches('Releases, newest first:', text);
        });

        it('says when older Releases and older Activations exist', () => {
            const text = renderHistory(makeHistory({ releasesHasMore: true, activationsHasMore: true }));

            assertMatches('\n\nOlder Releases exist. These are the 20 newest.\n\n', text);
            assert(text.endsWith('\n\nOlder Activations exist. These are the 20 newest.\n'), 'ends with the Activations line');

            const without = renderHistory(makeHistory());

            assertNotMatches('Older', without);
        });

        it('shows an Activation\'s reason, and the reason of an override under its row', () => {
            const text = renderHistory(makeHistory({
                activations: [
                    makeActivation(RELEASE_1, { reason: 'rollback', activatedAt: '2026-12-03T08:00:00.000Z' }),
                    makeActivation(RELEASE_2, {
                        reason: 'publish',
                        sourceRevision: COMMIT_B,
                        forceReason: 'Replacing the Studio edit of the home page, which was published by mistake on Monday',
                    }),
                    makeActivation(RELEASE_1, { reason: 'carry-forward' }),
                ],
            }));

            assertMatches(
                [
                    'WHEN                      REASON         RELEASE                     COMMIT        BY',
                    `2026-12-03T08:00:00.000Z  rollback       ${ RELEASE_1 }  aaaaaaaaaaaa  Deploy key`,
                    `2026-12-01T10:00:05.000Z  publish        ${ RELEASE_2 }  bbbbbbbbbbbb  Deploy key`,
                    '    Override: Replacing the Studio edit of the home page, which was published by',
                    '    mistake on Monday',
                    `2026-12-01T10:00:05.000Z  carry-forward  ${ RELEASE_1 }  aaaaaaaaaaaa  Deploy key`,
                    '',
                ].join('\n'),
                text,
            );
        });

        it('says when a development server recorded no commit', () => {
            const text = renderHistory(makeHistory({
                liveSourceRevision: null,
                releases: [ { ...makeHistory().releases[0], sourceRevision: null } ],
                activations: [ makeActivation(RELEASE_2, { sourceRevision: null }) ],
            }));

            assertMatches('Live commit:    none recorded\n', text);
            assertMatches('  Commit:   none recorded\n', text);
            assertMatches(`publish  ${ RELEASE_2 }  none recorded  Deploy key`, text);
        });

        it('names who made a Release by name, or by kind when there is no name', () => {
            const [ release ] = makeHistory().releases;

            const text = renderHistory(makeHistory({
                releases: [
                    { ...release, createdBy: { type: 'user', id: 'u1', name: 'Ada Lovelace' } },
                    { ...release, releaseId: RELEASE_1, live: false, createdBy: { type: 'deploy-key', id: '0123456789ab' } },
                    { ...release, releaseId: RELEASE_3, live: false, createdBy: null },
                ],
            }));

            assertMatches('2026-12-02T09:00:00.000Z by Ada Lovelace\n', text);
            assertMatches('2026-12-02T09:00:00.000Z by deploy-key\n', text);
            assertMatches('2026-12-02T09:00:00.000Z by unknown\n', text);
        });

        it('gives a Release\'s size in a unit a person reads', () => {
            const [ release ] = makeHistory().releases;

            const sizes = [
                [ 0, '0 bytes' ],
                [ 1, '1 byte' ],
                [ 999, '999 bytes' ],
                [ 1000, '1.0 kB' ],
                [ 999_949, '999.9 kB' ],
                [ 999_950, '1.0 MB' ],
                [ 26_214_400, '26.2 MB' ],
                [ 3_500_000_000, '3.5 GB' ],
            ];

            for (const [ totalBytes, expected ] of sizes) {
                const text = renderHistory(makeHistory({ releases: [ { ...release, totalBytes } ] }));

                assertMatches(`  Size:     41 objects, ${ expected }\n`, text);
            }
        });

        it('shows no deploy key, and holds none', () => {
            assertNotMatches('deployKey', JSON.stringify(makeHistory()));
            assertNotMatches('kxdk_', renderHistory(makeHistory()));
        });
    });
});
