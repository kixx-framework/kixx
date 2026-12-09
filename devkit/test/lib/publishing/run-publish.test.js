import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import runPublish, {
    checkContainsLiveCommit,
    connectToSite,
    prepareCommit,
    publishPreparedCommit,
} from '../../../lib/publishing/run-publish.js';
import PublishingApiError from '../../../lib/publishing/publishing-api-error.js';
import { UnsupportedServerError } from '../../../lib/publishing/negotiate-capabilities.js';
import { CommitNotPushedError, GitFetchFailedError, WorkingTreeDirtyError } from '../../../lib/git/errors.js';
import UsageError from '../../../lib/usage-error.js';
import { describeError } from '../../../lib/exit-codes.js';


const PROJECT_DIRECTORY = path.resolve('/work/project');
const ORIGIN = 'https://www.example.com';
const ORIGIN_URL = 'https://git.example.com/site.git';

const HEAD = 'a'.repeat(40);
const LIVE = 'b'.repeat(40);
const OTHER_COMMIT = 'c'.repeat(40);
const FINGERPRINT = `kxfp1:${ '1'.repeat(64) }`;
const OTHER_FINGERPRINT = `kxfp1:${ '2'.repeat(64) }`;

// Held by the test's client only, as the real client holds the real one.
const DEPLOY_KEY = 'not-a-real-deploy-key';

const RESULT_KEYS = [
    'environment',
    'origin',
    'branch',
    'dryRun',
    'intent',
    'buildId',
    'runningBuildId',
    'releaseId',
    'assignmentId',
    'sourceRevision',
    'codeFingerprint',
    'forced',
    'forceReason',
    'reason',
    'unchanged',
    'objects',
    'uploadedResources',
    'unmatchedFiles',
];

const CHECKS_BEFORE_THE_SERVER = [
    'git.describeRepository',
    'git.assertCleanWorkingTree',
    'compile',
    'git.listTree',
    'git.assertPushed',
];


describe('publishing/run-publish', ({ describe }) => {

    describe('a content-only publish', ({ it }) => {
        it('runs every check in order, then uploads, creates the Release, and assigns it to the running build', async () => {
            const scenario = makeScenario();

            const result = await runPublish(scenario.args);

            assertEqual([
                ...CHECKS_BEFORE_THE_SERVER,
                'client.discover',
                'client.getBuild:build-1',
                'git.containsCommit',
                'client.getObjectStatus',
                'client.uploadObject:hash-page',
                'client.createRelease',
                'client.assignBuild:build-1',
            ].join('\n'), scenario.events.join('\n'));

            assertEqual(RESULT_KEYS.join(','), Object.keys(result).join(','));
            assertEqual(JSON.stringify({
                environment: 'production',
                origin: ORIGIN,
                branch: 'main',
                dryRun: false,
                intent: 'publish',
                buildId: 'build-1',
                runningBuildId: 'build-1',
                releaseId: 'release-new',
                assignmentId: 'assignment-2',
                sourceRevision: HEAD,
                codeFingerprint: FINGERPRINT,
                forced: false,
                forceReason: null,
                reason: 'publish',
                unchanged: false,
                objects: { total: 2, matched: 1, uploaded: 1 },
                uploadedResources: [ { type: 'PageTemplate', pathname: '/page.html', hash: 'hash-page', size: 12 } ],
                unmatchedFiles: [ 'templates/README.md' ],
            }), JSON.stringify(result));
        });

        it('sends exactly the assignment of a content-only publish', async () => {
            const scenario = makeScenario();

            await runPublish(scenario.args);

            assertEqual(1, scenario.client.assignments.length);
            assertEqual('build-1', scenario.client.assignments[0].buildId);
            assertEqual(JSON.stringify({
                intent: 'publish',
                releaseId: 'release-new',
                expectedAssignmentId: 'assignment-1',
                reason: 'publish',
                sourceRevision: HEAD,
                codeFingerprint: FINGERPRINT,
            }), JSON.stringify(scenario.client.assignments[0].assignment));
        });

        it('creates the Release from the compiler\'s manifest, with the commit as its provenance', async () => {
            const scenario = makeScenario();

            await runPublish(scenario.args);

            assertEqual(1, scenario.client.releases.length);
            assert(scenario.client.releases[0].manifest === scenario.compilation.release.manifest, 'the compiler\'s manifest');
            assertEqual(
                JSON.stringify({ sourceRevision: HEAD, client: 'kixx-dev', intendedForBuildId: 'build-1' }),
                JSON.stringify(scenario.client.releases[0].provenance),
            );
        });

        it('uploads only the objects the server lacks, with the bytes of the project\'s serializer', async () => {
            const scenario = makeScenario();

            await runPublish(scenario.args);

            assertEqual(
                JSON.stringify([ { objectId: 'hash-page', payload: 'bytes of hash-page' } ]),
                JSON.stringify(scenario.client.uploads),
            );
        });

        it('compiles the working tree and fingerprints the commit with the project\'s own tooling', async () => {
            const scenario = makeScenario();

            await runPublish(scenario.args);

            assertEqual(PROJECT_DIRECTORY, scenario.calls.compile[0].fileSystem.fileSystemRoot);
            assertEqual(PROJECT_DIRECTORY, scenario.calls.compile[0].source.sourceRoot);
            assertEqual(JSON.stringify({ directory: PROJECT_DIRECTORY, commit: HEAD }), JSON.stringify(scenario.git.calls.listTree[0]));
        });

        it('asks git about the project directory, and gives a fetch the origin URL and stderr', async () => {
            const scenario = makeScenario();

            await runPublish(scenario.args);

            const { calls } = scenario.git;

            assertEqual(JSON.stringify({ directory: PROJECT_DIRECTORY }), JSON.stringify(calls.describeRepository[0]));
            assertEqual(JSON.stringify({ directory: PROJECT_DIRECTORY }), JSON.stringify(calls.assertCleanWorkingTree[0]));

            assertEqual('directory,head,branch,originUrl,stderr', Object.keys(calls.assertPushed[0]).join(','));
            assertEqual(PROJECT_DIRECTORY, calls.assertPushed[0].directory);
            assertEqual(HEAD, calls.assertPushed[0].head);
            assertEqual('main', calls.assertPushed[0].branch);
            assertEqual(ORIGIN_URL, calls.assertPushed[0].originUrl);
            assert(calls.assertPushed[0].stderr === scenario.args.stderr, 'stderr for the fetch');

            assertEqual('directory,commit,head,branch,originUrl,stderr', Object.keys(calls.containsCommit[0]).join(','));
            assertEqual(LIVE, calls.containsCommit[0].commit);
            assertEqual(HEAD, calls.containsCommit[0].head);
            assertEqual('main', calls.containsCommit[0].branch);
            assertEqual(ORIGIN_URL, calls.containsCommit[0].originUrl);
            assert(calls.containsCommit[0].stderr === scenario.args.stderr, 'stderr for the fetch');
        });

        it('negotiates with the contract the project\'s Kixx writes', async () => {
            const scenario = makeScenario({
                contract: { CONTENT_CONTRACT_VERSION: 3, ADDRESSING_FORMAT: 5 },
                capabilities: { contentContractVersion: 3, addressingFormat: 5 },
            });

            const result = await runPublish(scenario.args);

            assertEqual('release-new', result.releaseId);
        });

        it('still sends the write when the build already points at the Release, and says nothing changed', async () => {
            const scenario = makeScenario({ releaseId: 'release-live' });

            const result = await runPublish(scenario.args);

            assertEqual(true, result.unchanged);
            assertEqual('release-live', result.releaseId);
            assertEqual(1, scenario.client.assignments.length);
            assertEqual('release-live', scenario.client.assignments[0].assignment.releaseId);
            assertEqual(HEAD, scenario.client.assignments[0].assignment.sourceRevision);
        });

        it('checks nothing against a live commit when the build records none', async () => {
            const scenario = makeScenario({ builds: { 'build-1': makeBuild({ liveSourceRevision: null }) } });

            const result = await runPublish(scenario.args);

            assertEqual(0, scenario.git.calls.containsCommit.length);
            assertEqual('release-new', result.releaseId);
        });

        it('reports each phase as it starts', async () => {
            const scenario = makeScenario();

            await runPublish(scenario.args);

            assertEqual([
                'Checking the git repository.',
                'Compiling the content.',
                'Checking that the commit is on the branch "main" of the git remote "origin".',
                `Connecting to the "production" environment at ${ ORIGIN }.`,
                'Checking the commit against what the site is serving.',
                'Comparing the content with what the server stores.',
                'Uploading 1 content object and creating the Release.',
                'Assigning Release release-new to build "build-1".',
            ].join('\n'), scenario.progress.join('\n'));
        });

        it('shows the whole Release id in the progress line', async () => {
            // The shape of a real id: 26 characters of lowercase base32.
            const releaseId = 'kq3vhm5zj2wd7xnb4tcy6r2aoe';
            const scenario = makeScenario({ releaseId });

            const result = await runPublish(scenario.args);

            assertEqual(`Assigning Release ${ releaseId } to build "build-1".`, scenario.progress.at(-1));
            assertEqual(releaseId, result.releaseId);
            assertEqual(releaseId, scenario.client.assignments[0].assignment.releaseId);
        });

        it('says when there is nothing to upload', async () => {
            const scenario = makeScenario({ storedIds: [ 'hash-css', 'hash-page' ] });

            const result = await runPublish(scenario.args);

            assertEqual(0, scenario.client.uploads.length);
            assertEqual(JSON.stringify({ total: 2, matched: 2, uploaded: 0 }), JSON.stringify(result.objects));
            assertMatches('Creating the Release: the server already stores every content object.', scenario.progress.join('\n'));
        });
    });

    describe('a pre-stage', ({ it }) => {
        it('stages a build that has never been assigned, with the commit and its fingerprint as the build\'s code', async () => {
            const scenario = makeScenario({ buildId: 'build-2' });

            const result = await runPublish(scenario.args);

            assertEqual([
                ...CHECKS_BEFORE_THE_SERVER,
                'client.discover',
                'client.getBuild:build-1',
                'git.containsCommit',
                'client.getBuild:build-2',
                'client.getObjectStatus',
                'client.uploadObject:hash-page',
                'client.createRelease',
                'client.assignBuild:build-2',
            ].join('\n'), scenario.events.join('\n'));

            assertEqual(JSON.stringify({
                intent: 'prestage',
                releaseId: 'release-new',
                expectedAssignmentId: null,
                reason: 'publish',
                sourceRevision: HEAD,
                code: { revision: HEAD, fingerprint: FINGERPRINT },
            }), JSON.stringify(scenario.client.assignments[0].assignment));

            assertEqual('build-2', scenario.client.releases[0].provenance.intendedForBuildId);

            assertEqual('prestage', result.intent);
            assertEqual('build-2', result.buildId);
            assertEqual('build-1', result.runningBuildId);
            assertEqual(false, result.unchanged);
        });

        it('quotes the assignment of an existing build staged from the same commit', async () => {
            const scenario = makeScenario({
                buildId: 'build-2',
                builds: {
                    'build-1': makeBuild(),
                    'build-2': makeBuild({
                        assignmentId: 'assignment-9',
                        code: { revision: HEAD, fingerprint: FINGERPRINT },
                    }),
                },
            });

            await runPublish(scenario.args);

            assertEqual('assignment-9', scenario.client.assignments[0].assignment.expectedAssignmentId);
            assertEqual(
                JSON.stringify({ revision: HEAD, fingerprint: FINGERPRINT }),
                JSON.stringify(scenario.client.assignments[0].assignment.code),
            );
        });

        it('stages an existing build that has no code recorded', async () => {
            const scenario = makeScenario({
                buildId: 'build-2',
                builds: {
                    'build-1': makeBuild(),
                    'build-2': makeBuild({ assignmentId: 'assignment-9', code: null }),
                },
            });

            await runPublish(scenario.args);

            assertEqual('assignment-9', scenario.client.assignments[0].assignment.expectedAssignmentId);
        });

        it('reads the running build once when it is the build to stage', async () => {
            const scenario = makeScenario({
                buildId: 'build-1',
                builds: { 'build-1': makeBuild({ code: { revision: HEAD, fingerprint: FINGERPRINT } }) },
            });

            const result = await runPublish(scenario.args);

            assertEqual(1, scenario.events.filter((event) => event.startsWith('client.getBuild')).length);
            assertEqual('prestage', result.intent);
            assertEqual('prestage', scenario.client.assignments[0].assignment.intent);
            assertEqual('assignment-1', scenario.client.assignments[0].assignment.expectedAssignmentId);
        });

        it('stages a build on a server that runs none, with no live commit to check', async () => {
            const scenario = makeScenario({ buildId: 'build-2', capabilities: { runningBuildId: null } });

            const result = await runPublish(scenario.args);

            assertEqual('client.discover,client.getBuild:build-2', scenario.requests().slice(0, 2).join(','));
            assertEqual(0, scenario.git.calls.containsCommit.length);
            assertEqual(null, result.runningBuildId);
            assertEqual('build-2', result.buildId);
            assertEqual(null, scenario.client.assignments[0].assignment.expectedAssignmentId);
        });

        it('refuses a build id that names another commit, as BuildCodeMismatch (20)', async () => {
            const scenario = makeScenario({
                buildId: 'build-2',
                builds: {
                    'build-1': makeBuild(),
                    'build-2': makeBuild({ code: { revision: OTHER_COMMIT, fingerprint: FINGERPRINT } }),
                },
            });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('BuildCodeMismatch', error?.code);
            assertEqual(20, describeError(error).exitCode);
            assertEqual(
                JSON.stringify({ buildId: 'build-2', buildRevision: OTHER_COMMIT, head: HEAD }),
                JSON.stringify(error.data),
            );
            assertMatches(`Build "build-2" already names other code in the "production" environment at ${ ORIGIN }`, error.message);
            assertMatches('it was staged from the commit cccccccccccc, and this commit is aaaaaaaaaaaa', error.message);
            assertMatches('Choose a new build id', error.message);
            assertMatches('run the command without --build-id', error.message);
            assertEqual(0, scenario.writes().length);
        });

        it('refuses a build id staged from this commit with another fingerprint, as BuildCodeMismatch (20)', async () => {
            const scenario = makeScenario({
                buildId: 'build-2',
                builds: {
                    'build-1': makeBuild(),
                    'build-2': makeBuild({ code: { revision: HEAD, fingerprint: OTHER_FINGERPRINT } }),
                },
            });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('BuildCodeMismatch', error?.code);
            assertMatches('it was staged from this commit, with another code fingerprint', error.message);
            assertEqual(0, scenario.writes().length);
        });
    });

    describe('a refusal before the server is asked anything', ({ it }) => {
        it('lets what git says about the repository through, and does nothing else', async () => {
            const failure = new UsageError('The project is not in a git repository.');
            const scenario = makeScenario({ repositoryFailure: failure });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assert(error === failure, 'the same error');
            assertEqual('git.describeRepository', scenario.events.join(','));
        });

        it('refuses a dirty working tree (15) before it compiles', async () => {
            const scenario = makeScenario({ dirty: true });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('WorkingTreeDirty', error?.code);
            assertEqual(15, describeError(error).exitCode);
            assertEqual('git.describeRepository,git.assertCleanWorkingTree', scenario.events.join(','));
        });

        it('reports the dirty tree when the content has problems too', async () => {
            const scenario = makeScenario({ dirty: true, problems: [ makeProblem() ] });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('WorkingTreeDirty', error?.code);
            assertEqual(0, scenario.calls.compile.length);
        });

        it('refuses content with problems (10), with the report `check` builds', async () => {
            const scenario = makeScenario({ problems: [ makeProblem() ] });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('ContentCheckFailed', error?.code);
            assertEqual(10, describeError(error).exitCode);
            assertEqual('problemCount,problems,pages,unmatchedFiles', Object.keys(error.data).join(','));
            assertEqual(1, error.data.problemCount);
            assertEqual('pages/about/page.html', error.data.problems[0].filepath);
            assertMatches('kixx-dev check', error.message);
            assertEqual('git.describeRepository,git.assertCleanWorkingTree,compile', scenario.events.join(','));
        });

        it('refuses a compiled file that is not in the commit (15), and names it', async () => {
            const scenario = makeScenario({
                objects: [
                    makeObject('PageTemplate', '/page.html', 'hash-page', [ 'pages/page.html', 'pages/draft/page.json' ]),
                    makeObject('StaticAsset', 'site.css', 'hash-css', [ 'static-assets/site.css', 'pages/draft/page.json' ]),
                    makeObject('StaticAsset', 'notes.css', 'hash-notes', [ 'static-assets/notes.css' ]),
                ],
                entries: [ makeEntry('pages/page.html'), makeEntry('static-assets/site.css') ],
            });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('WorkingTreeDirty', error?.code);
            assertEqual(15, describeError(error).exitCode);
            assertEqual(
                JSON.stringify({
                    entries: [
                        { status: '!!', path: 'pages/draft/page.json' },
                        { status: '!!', path: 'static-assets/notes.css' },
                    ],
                }),
                JSON.stringify(error.data),
            );
            assertMatches('2 content files are on disk but not in the commit aaaaaaaaaaaa, because git ignores them:', error.message);
            assertMatches('\n  pages/draft/page.json\n  static-assets/notes.css\n', error.message);
            assertMatches('Remove the files, or stop ignoring them (edit .gitignore) and commit them.', error.message);
            assertEqual('git.describeRepository,git.assertCleanWorkingTree,compile,git.listTree', scenario.events.join(','));
        });

        it('lists at most twenty ignored files and counts the rest', async () => {
            const sourceFiles = Array.from({ length: 23 }, (_value, index) => `pages/draft-${ String(index).padStart(2, '0') }/page.json`);
            const scenario = makeScenario({
                objects: [ makeObject('PageTemplate', '/page.html', 'hash-page', sourceFiles) ],
                entries: [],
            });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual(23, error.data.entries.length);
            assertMatches('  pages/draft-19/page.json\n  ...and 3 more.\n', error.message);
            assertNotMatches('pages/draft-20/page.json', error.message);
        });

        it('refuses a commit that is not pushed (16) before any request', async () => {
            const scenario = makeScenario({ pushed: false });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('CommitNotPushed', error?.code);
            assertEqual(16, describeError(error).exitCode);
            assertEqual(CHECKS_BEFORE_THE_SERVER.join(','), scenario.events.join(','));
        });

        it('refuses a project whose Kixx lacks a contract constant (3) before any request', async () => {
            for (const contract of [
                { CONTENT_CONTRACT_VERSION: undefined, ADDRESSING_FORMAT: 4 },
                { CONTENT_CONTRACT_VERSION: 2, ADDRESSING_FORMAT: '4' },
            ]) {
                const scenario = makeScenario({ contract });

                const error = await catchAsyncError(() => runPublish(scenario.args));

                assertEqual('UnsupportedProjectVersion', error?.code);
                assertEqual(3, describeError(error).exitCode);
                assertMatches('kixx/tooling/mod.js does not export', error.message);
                assertEqual(0, scenario.requests().length);
            }
        });
    });

    describe('a refusal the server\'s answers decide', ({ it }) => {
        it('refuses a server that speaks another protocol, after the one discovery request', async () => {
            const scenario = makeScenario({ capabilities: { buildAssignmentProtocolVersion: 3 } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('UnsupportedServerError', error?.code);
            assert(error instanceof UnsupportedServerError);
            assertEqual(2, describeError(error).exitCode);
            assertEqual('client.discover', scenario.requests().join(','));
        });

        it('refuses a content-only publish to a server that runs no build', async () => {
            const scenario = makeScenario({ capabilities: { runningBuildId: null } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('UsageError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches(`The "production" environment at ${ ORIGIN } reports no running build`, error.message);
            assertMatches('the server was started without BUILD_ID', error.message);
            assertMatches('Pass --build-id <id>', error.message);
            assertEqual('client.discover', scenario.requests().join(','));
        });

        it('refuses a commit that does not contain the live commit (17), and says to pull', async () => {
            const scenario = makeScenario({ contained: false });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('LiveCommitNotContained', error?.code);
            assertEqual(17, describeError(error).exitCode);
            assertEqual(
                JSON.stringify({ liveSourceRevision: LIVE, head: HEAD, branch: 'main', runningBuildId: 'build-1' }),
                JSON.stringify(error.data),
            );
            assertMatches('is serving content published from the commit bbbbbbbbbbbb, which this commit (aaaaaaaaaaaa) does not contain', error.message);
            assertMatches('Run "git pull" (or merge origin/main), push, and run this again.', error.message);
            assertMatches('To go ahead anyway, add --force --reason "<why>"', error.message);
            assert(error.message.endsWith('add --force --reason "<why>": the override is recorded with the publish.'), 'the override comes last');
            assertEqual('client.discover,client.getBuild:build-1', scenario.requests().join(','));
        });

        it('lets a failed fetch through as it is, without --force', async () => {
            const scenario = makeScenario({ contained: 'fetch-failed' });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('GitFetchFailedError', error?.code);
            assertEqual(0, scenario.writes().length);
        });

        it('treats a live commit that is not a git object id as a defect, and never passes it to git', async () => {
            const scenario = makeScenario({ builds: { 'build-1': makeBuild({ liveSourceRevision: '--upload-pack=x' }) } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('AssertionError', error?.name);
            assertEqual(1, describeError(error).exitCode);
            assertEqual(0, scenario.git.calls.containsCommit.length);
            assertEqual(0, scenario.writes().length);
        });

        it('refuses a content-only publish to a build with no Release (21), and says to pre-stage it', async () => {
            const scenario = makeScenario({ builds: { 'build-1': null } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('BuildNotFound', error?.code);
            assertEqual(21, describeError(error).exitCode);
            assertEqual(JSON.stringify({ buildId: 'build-1' }), JSON.stringify(error.data));
            assertMatches(`Build "build-1" has no Release assigned yet in the "production" environment at ${ ORIGIN }`, error.message);
            assertMatches('"kixx-dev publish -e production --build-id build-1"', error.message);
            assertEqual(0, scenario.git.calls.containsCommit.length);
            assertEqual(0, scenario.writes().length);
        });

        it('refuses a content-only publish to a build with no code recorded (19)', async () => {
            const scenario = makeScenario({ builds: { 'build-1': makeBuild({ code: null }) } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('BuildCodeUnknown', error?.code);
            assertEqual(19, describeError(error).exitCode);
            assertEqual(JSON.stringify({ buildId: 'build-1' }), JSON.stringify(error.data));
            assertMatches('Build "build-1" has no code recorded', error.message);
            assertMatches('"kixx-dev publish -e production --build-id build-1"', error.message);
            assertEqual(0, scenario.writes().length);
        });

        it('refuses a content-only publish of a commit with other code (18), and says to deploy the code first', async () => {
            const scenario = makeScenario({
                builds: { 'build-1': makeBuild({ code: { revision: OTHER_COMMIT, fingerprint: OTHER_FINGERPRINT } }) },
            });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('CodeFingerprintMismatch', error?.code);
            assertEqual(18, describeError(error).exitCode);
            assertEqual(JSON.stringify({
                buildId: 'build-1',
                buildFingerprint: OTHER_FINGERPRINT,
                commitFingerprint: FINGERPRINT,
                buildRevision: OTHER_COMMIT,
            }), JSON.stringify(error.data));
            assertMatches('This commit changes code', error.message);
            assertMatches('"kixx-dev publish -e production --build-id <new id>", then restart the server with BUILD_ID=<new id>.', error.message);
            assertEqual(0, scenario.writes().length);
        });

        it('refuses an object over the server\'s limit before the status read', async () => {
            const scenario = makeScenario({ capabilities: { limits: makeLimits({ maxObjectBytes: 5 }) } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('UsageError', error?.code);
            assertMatches('Content objects exceed the server limit of 5 bytes:', error.message);
            assertMatches('- PageTemplate "/page.html": 12 bytes; sources: pages/page.html', error.message);
            assertEqual('client.discover,client.getBuild:build-1', scenario.requests().join(','));
        });

        it('refuses a Release with more entries than the server takes', async () => {
            const scenario = makeScenario({ capabilities: { limits: makeLimits({ maxManifestEntries: 1 }) } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('UsageError', error?.code);
            assertMatches('The content compiles to 2 objects, and the server takes at most 1 in one Release.', error.message);
            assertEqual(0, scenario.writes().length);
        });
    });

    describe('--dry-run', ({ it }) => {
        it('makes every check and every read, writes nothing, and resolves what would happen', async () => {
            const scenario = makeScenario({ dryRun: true });

            const result = await runPublish(scenario.args);

            assertEqual([
                ...CHECKS_BEFORE_THE_SERVER,
                'client.discover',
                'client.getBuild:build-1',
                'git.containsCommit',
                'client.getObjectStatus',
            ].join('\n'), scenario.events.join('\n'));

            assertEqual(RESULT_KEYS.join(','), Object.keys(result).join(','));
            assertEqual(true, result.dryRun);
            assertEqual(null, result.releaseId);
            assertEqual(null, result.assignmentId);
            assertEqual(false, result.unchanged);
            assertEqual('publish', result.intent);
            assertEqual('build-1', result.buildId);
            assertEqual(HEAD, result.sourceRevision);
            assertEqual(FINGERPRINT, result.codeFingerprint);
            assertEqual(JSON.stringify({ total: 2, matched: 1, uploaded: 1 }), JSON.stringify(result.objects));
            assertEqual('hash-page', result.uploadedResources[0].hash);
        });

        it('writes nothing for a pre-stage either', async () => {
            const scenario = makeScenario({ dryRun: true, buildId: 'build-2' });

            const result = await runPublish(scenario.args);

            assertEqual(0, scenario.writes().length);
            assertEqual('prestage', result.intent);
            assertEqual('build-2', result.buildId);
        });

        it('throws exactly what the real run would, for every refusal the checks see', async () => {
            const refusals = [
                [ 'WorkingTreeDirty', { dirty: true } ],
                [ 'ContentCheckFailed', { problems: [ makeProblem() ] } ],
                [ 'WorkingTreeDirty', { entries: [] } ],
                [ 'CommitNotPushed', { pushed: false } ],
                [ 'UnsupportedServerError', { capabilities: { addressingFormat: 3 } } ],
                [ 'UsageError', { capabilities: { runningBuildId: null } } ],
                [ 'LiveCommitNotContained', { contained: false } ],
                [ 'GitFetchFailedError', { contained: 'fetch-failed' } ],
                [ 'BuildNotFound', { builds: { 'build-1': null } } ],
                [ 'BuildCodeUnknown', { builds: { 'build-1': makeBuild({ code: null }) } } ],
                [ 'CodeFingerprintMismatch', { builds: { 'build-1': makeBuild({ code: { revision: HEAD, fingerprint: OTHER_FINGERPRINT } }) } } ],
                [
                    'BuildCodeMismatch',
                    {
                        buildId: 'build-2',
                        builds: {
                            'build-1': makeBuild(),
                            'build-2': makeBuild({ code: { revision: OTHER_COMMIT, fingerprint: FINGERPRINT } }),
                        },
                    },
                ],
                [ 'UsageError', { capabilities: { limits: makeLimits({ maxObjectBytes: 5 }) } } ],
            ];

            for (const [ code, options ] of refusals) {
                const real = makeScenario(options);
                const dry = makeScenario({ ...options, dryRun: true });

                const realError = await catchAsyncError(() => runPublish(real.args));
                const dryError = await catchAsyncError(() => runPublish(dry.args));

                assertEqual(code, realError?.code, `the real run, ${ code }`);
                assertEqual(code, dryError?.code, `the dry run, ${ code }`);
                assertEqual(realError.message, dryError.message);
                assertEqual(JSON.stringify(realError.data), JSON.stringify(dryError.data));
                assertEqual(real.events.join(','), dry.events.join(','));
                assertEqual(0, real.writes().length, `the real run wrote nothing, ${ code }`);
                assertEqual(0, dry.writes().length, `the dry run wrote nothing, ${ code }`);
            }
        });
    });

    describe('--force', ({ it }) => {
        it('sends no override when the commit contains the live commit, and says it was not needed', async () => {
            const scenario = makeScenario({ force: true, forceReason: 'Studio edit is being replaced' });

            const result = await runPublish(scenario.args);

            assertEqual(1, scenario.git.calls.containsCommit.length);
            assertEqual(false, result.forced);
            assertEqual(null, result.forceReason);
            assertEqual(
                'intent,releaseId,expectedAssignmentId,reason,sourceRevision,codeFingerprint',
                Object.keys(scenario.client.assignments[0].assignment).join(','),
            );
            assertMatches(
                '--force was not needed: the commit contains what the site is serving. No override is recorded.',
                scenario.progress.join('\n'),
            );
        });

        it('sends no override when there is no live commit to check', async () => {
            const scenario = makeScenario({
                force: true,
                forceReason: 'first publish',
                builds: { 'build-1': makeBuild({ liveSourceRevision: null }) },
            });

            const result = await runPublish(scenario.args);

            assertEqual(false, result.forced);
            assertEqual(false, Object.hasOwn(scenario.client.assignments[0].assignment, 'force'));

            // It can't say the commit contains the live one: there is none.
            assertMatches(
                '--force was not needed: the site records no live commit to compare this commit with. No override is recorded.',
                scenario.progress.join('\n'),
            );
            assertNotMatches('the commit contains what the site is serving', scenario.progress.join('\n'));
        });

        it('says there was no live commit to compare with, whatever the reason there is none', async () => {
            const cases = [
                // The server runs no build.
                { buildId: 'build-2', capabilities: { runningBuildId: null } },
                // The running build has no Release yet.
                { buildId: 'build-1', builds: {} },
                // The running build records no live commit.
                { builds: { 'build-1': makeBuild({ liveSourceRevision: null }) } },
            ];

            for (const options of cases) {
                const scenario = makeScenario({ ...options, force: true, forceReason: 'first publish' });

                // eslint-disable-next-line no-await-in-loop
                const result = await runPublish(scenario.args);

                assertEqual(0, scenario.git.calls.containsCommit.length);
                assertEqual(false, result.forced);
                assertEqual(null, result.forceReason);
                assertEqual(false, Object.hasOwn(scenario.client.assignments[0].assignment, 'force'));
                assertMatches('--force was not needed: the site records no live commit', scenario.progress.join('\n'));
                assertNotMatches('the commit contains what the site is serving', scenario.progress.join('\n'));
            }
        });

        it('overrides a commit that does not contain the live commit, and sends the reason', async () => {
            const scenario = makeScenario({ contained: false, force: true, forceReason: 'Studio edit is being replaced' });

            const result = await runPublish(scenario.args);

            assertEqual(true, result.forced);
            assertEqual('Studio edit is being replaced', result.forceReason);
            assertEqual(JSON.stringify({
                intent: 'publish',
                releaseId: 'release-new',
                expectedAssignmentId: 'assignment-1',
                reason: 'publish',
                sourceRevision: HEAD,
                codeFingerprint: FINGERPRINT,
                force: true,
                forceReason: 'Studio edit is being replaced',
            }), JSON.stringify(scenario.client.assignments[0].assignment));
            assertMatches('The commit does not contain the live commit bbbbbbbbbbbb: publishing anyway', scenario.progress.join('\n'));
            assertNotMatches('--force was not needed', scenario.progress.join('\n'));
        });

        it('overrides a check that a failed fetch left unanswered', async () => {
            const scenario = makeScenario({ contained: 'fetch-failed', force: true, forceReason: 'the remote is down' });

            const result = await runPublish(scenario.args);

            assertEqual(true, result.forced);
            assertEqual(true, scenario.client.assignments[0].assignment.force);
            assertEqual('the remote is down', scenario.client.assignments[0].assignment.forceReason);
            assertMatches('Could not check whether the commit contains the live commit bbbbbbbbbbbb', scenario.progress.join('\n'));
        });

        it('reports the override a dry run would send, and sends nothing', async () => {
            const scenario = makeScenario({ contained: false, force: true, forceReason: 'why', dryRun: true });

            const result = await runPublish(scenario.args);

            assertEqual(true, result.forced);
            assertEqual('why', result.forceReason);
            assertEqual(0, scenario.writes().length);
        });

        it('changes no other refusal', async () => {
            const refusals = [
                [ 'WorkingTreeDirty', { dirty: true } ],
                [ 'WorkingTreeDirty', { entries: [] } ],
                [ 'CommitNotPushed', { pushed: false } ],
                [ 'CodeFingerprintMismatch', { builds: { 'build-1': makeBuild({ code: { revision: HEAD, fingerprint: OTHER_FINGERPRINT } }) } } ],
                [ 'BuildCodeUnknown', { builds: { 'build-1': makeBuild({ code: null }) } } ],
                [ 'BuildNotFound', { builds: { 'build-1': null } } ],
            ];

            for (const [ code, options ] of refusals) {
                const scenario = makeScenario({ ...options, contained: false, force: true, forceReason: 'why' });

                const error = await catchAsyncError(() => runPublish(scenario.args));

                assertEqual(code, error?.code);
                assertEqual(0, scenario.writes().length, code);
            }
        });

        it('lets any other failure of the check through', async () => {
            const failure = new Error('git merge-base exited with code 3.');
            const scenario = makeScenario({ contained: failure, force: true, forceReason: 'why' });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assert(error === failure, 'the same error');
            assertEqual(0, scenario.writes().length);
        });
    });

    describe('a failure of the build write', ({ it }) => {
        it('reports a 412 as a pointer conflict with the Release id, and says to run again', async () => {
            const scenario = makeScenario({ failures: { assignBuild: makeApiError(412, 'BuildPointerConflict') } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('BuildPointerConflictError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertEqual(JSON.stringify({ releaseId: 'release-new', buildId: 'build-1' }), JSON.stringify(error.data));
            assertEqual('PublishingApiError', error.cause?.name);
            assertMatches(`Someone else published to build "build-1" in the "production" environment at ${ ORIGIN } while this command ran, so nothing was assigned.`, error.message);
            assertMatches('Release release-new and its content objects are stored and safe.', error.message);
            assertMatches('Run the same command again', error.message);
        });

        it('does not find out whether a write with no answer landed, and says a second run is safe', async () => {
            const scenario = makeScenario({ failures: { assignBuild: makeApiError(null) } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('ServerUnreachableError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertEqual(JSON.stringify({ releaseId: 'release-new', buildId: 'build-1' }), JSON.stringify(error.data));
            assertMatches('The request that assigns Release release-new to build "build-1" got no answer', error.message);
            assertMatches('the assignment may or may not have been applied', error.message);
            assertMatches('Running the same command again is safe, and reports what is live.', error.message);

            // The write is the last request: nothing reads the build after it.
            assertEqual('client.assignBuild:build-1', scenario.events.at(-1));
            assertEqual(1, scenario.events.filter((event) => event.startsWith('client.getBuild')).length);
        });

        it('throws the same refusal as the check when the server answers one, and says what is stored', async () => {
            const races = [
                [ 404, 'BuildNotFound', 21, 'has no Release assigned yet' ],
                [ 409, 'BuildCodeUnknown', 19, 'has no code recorded' ],
                [ 409, 'CodeFingerprintMismatch', 18, 'This commit changes code' ],
                [ 409, 'BuildCodeMismatch', 20, 'already names other code' ],
            ];

            for (const [ status, apiCode, exitCode, text ] of races) {
                const scenario = makeScenario({ failures: { assignBuild: makeApiError(status, apiCode) } });

                const error = await catchAsyncError(() => runPublish(scenario.args));

                assertEqual(apiCode, error?.code);
                assertEqual(exitCode, describeError(error).exitCode);
                assertMatches(text, error.message);
                assertMatches('Release release-new and its content objects are stored and safe.', error.message);
                assertEqual('build-1', error.data.buildId);
                assertEqual('release-new', error.data.releaseId);
                assertEqual('PublishingApiError', error.cause?.name);
            }
        });

        it('says what is stored when the server refuses the key or is overloaded', async () => {
            const failures = [
                [ 401, 'DeployKeyRequired', 'DeployKeyRejectedError' ],
                [ 503, 'ContentStoreOverloaded', 'ServerOverloadedError' ],
                [ 429, 'TooManyFailedAttempts', 'UsageError' ],
            ];

            for (const [ status, apiCode, code ] of failures) {
                const scenario = makeScenario({ failures: { assignBuild: makeApiError(status, apiCode) } });

                const error = await catchAsyncError(() => runPublish(scenario.args));

                assertEqual(code, error?.code);
                assertEqual(2, describeError(error).exitCode);
                assertMatches('Nothing was assigned to build "build-1". Release release-new and its content objects are stored and safe.', error.message);
                assertEqual('PublishingApiError', error.cause?.name);
            }
        });

        it('leaves an answer no check accounts for as a defect', async () => {
            const failure = makeApiError(422, 'InvalidBuildAssignment');
            const scenario = makeScenario({ failures: { assignBuild: failure } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assert(error === failure, 'the transport error itself');
            assertEqual(1, describeError(error).exitCode);
        });

        it('lets an error that is not the server\'s through', async () => {
            const failure = new Error('assignBuild() requires a releaseId');
            failure.name = 'AssertionError';

            const scenario = makeScenario({ failures: { assignBuild: failure } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assert(error === failure, 'the same error');
        });
    });

    describe('a failure of another request', ({ it }) => {
        it('reports a server that can\'t be reached, before anything is written', async () => {
            const scenario = makeScenario({ failures: { discover: makeApiError(null, null, { method: 'GET', url: `${ ORIGIN }/publishing-api/v1/` }) } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('ServerUnreachableError', error?.code);
            assertMatches(`Could not reach the "production" environment at ${ ORIGIN }.`, error.message);
            assertMatches('app.environments.production.origin in .kixx/config.json', error.message);
            assertNotMatches('stored and safe', error.message);
            assertEqual('client.discover', scenario.requests().join(','));
        });

        it('says where a refused deploy key was read from, and never the key', async () => {
            for (const [ deployKeySource, text ] of [
                [ 'environment-variable', 'the KIXX_DEPLOY_KEY environment variable' ],
                [ 'secrets-file', 'app.environments.production.deployKey in .kixx/secrets.json' ],
            ]) {
                const scenario = makeScenario({ deployKeySource, failures: { discover: makeApiError(401, 'DeployKeyRequired') } });

                const error = await catchAsyncError(() => runPublish(scenario.args));

                assertEqual('DeployKeyRejectedError', error?.code);
                assertMatches(text, error.message);
                assertNotMatches(DEPLOY_KEY, error.message);
            }
        });

        it('translates a failed read of a build', async () => {
            const scenario = makeScenario({ failures: { getBuild: makeApiError(503, 'ContentStoreOverloaded') } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('ServerOverloadedError', error?.code);
            assertNotMatches('stored and safe', error.message);
            assertEqual(0, scenario.writes().length);
        });

        it('translates a failed status read', async () => {
            const scenario = makeScenario({ failures: { getObjectStatus: makeApiError(null) } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('ServerUnreachableError', error?.code);
            assertEqual(0, scenario.writes().length);
        });

        it('says the uploads are safe when an upload fails, and assigns nothing', async () => {
            const scenario = makeScenario({ failures: { uploadObject: makeApiError(503, 'ContentStoreOverloaded') } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('ServerOverloadedError', error?.code);
            assertMatches('is overloaded and did not take the request. Try again later.', error.message);
            assertMatches('Nothing was assigned to build "build-1". The content objects already uploaded are stored and safe: run the same command again to finish.', error.message);
            assertEqual('PublishingApiError', error.cause?.name);
            assertEqual('client.uploadObject:hash-page', scenario.writes().join(','));
        });

        it('says the uploads are safe when the Release can\'t be created, and assigns nothing', async () => {
            const scenario = makeScenario({ failures: { createRelease: makeApiError(null) } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assertEqual('ServerUnreachableError', error?.code);
            assertMatches('The content objects already uploaded are stored and safe', error.message);
            assertEqual('client.uploadObject:hash-page,client.createRelease', scenario.writes().join(','));
        });

        it('leaves a refused Release as a defect', async () => {
            const failure = makeApiError(422, 'InvalidProvenance');
            const scenario = makeScenario({ failures: { createRelease: failure } });

            const error = await catchAsyncError(() => runPublish(scenario.args));

            assert(error === failure, 'the transport error itself');
            assertEqual(0, scenario.client.assignments.length);
        });
    });

    describe('what it never does', ({ it }) => {
        it('puts the deploy key in no result, no progress line, and no error', async () => {
            const outcomes = [
                {},
                { dryRun: true },
                { buildId: 'build-2' },
                { contained: false },
                { builds: { 'build-1': null } },
                { failures: { discover: makeApiError(401, 'DeployKeyRequired') } },
                { failures: { assignBuild: makeApiError(412, 'BuildPointerConflict') } },
                { failures: { assignBuild: makeApiError(null) } },
            ];

            for (const options of outcomes) {
                const scenario = makeScenario({ deployKeySource: 'secrets-file', ...options });

                let text;

                try {
                    text = JSON.stringify(await runPublish(scenario.args));
                } catch (error) {
                    text = `${ error.message }\n${ JSON.stringify(error.data ?? null) }`;
                }

                assertNotMatches(DEPLOY_KEY, text);
                assertNotMatches(DEPLOY_KEY, scenario.progress.join('\n'));
            }
        });

        it('takes a wrong argument as a caller\'s bug, before it touches git', async () => {
            const wrong = [
                { projectDirectory: '' },
                { tooling: {} },
                { environment: { name: 'production', branch: 'main', origin: null } },
                { client: undefined },
                { git: {} },
                { buildId: '' },
                { dryRun: 'yes' },
                { force: true },
                { force: true, forceReason: '' },
                { forceReason: 'a reason with no force' },
                { onProgress: 'print' },
            ];

            for (const overrides of wrong) {
                const scenario = makeScenario();

                const error = await catchAsyncError(() => runPublish({ ...scenario.args, ...overrides }));

                assertEqual('AssertionError', error?.name, JSON.stringify(overrides));
                assertEqual(0, scenario.events.length);
            }
        });
    });

    describe('the reason sent with the assignment', ({ it }) => {
        it('is carry-forward for a pre-stage of the Release the running build serves', async () => {
            const scenario = makeScenario({ buildId: 'build-2', releaseId: 'release-live' });

            const result = await runPublish(scenario.args);

            assertEqual('carry-forward', scenario.client.assignments[0].assignment.reason);
            assertEqual('prestage', scenario.client.assignments[0].assignment.intent);
            assertEqual('carry-forward', result.reason);
            assertEqual(false, result.unchanged);
        });

        it('is publish for a pre-stage of any other Release, and on a server that runs no build', async () => {
            const other = makeScenario({ buildId: 'build-2' });
            const noBuild = makeScenario({ buildId: 'build-2', releaseId: 'release-live', capabilities: { runningBuildId: null } });
            const noPointer = makeScenario({ buildId: 'build-2', releaseId: 'release-live', builds: {} });

            for (const scenario of [ other, noBuild, noPointer ]) {
                // eslint-disable-next-line no-await-in-loop
                const result = await runPublish(scenario.args);

                assertEqual('publish', scenario.client.assignments[0].assignment.reason);
                assertEqual('publish', result.reason);
            }
        });

        it('is publish for every content-only publish, the Release already served included', async () => {
            const scenario = makeScenario({ releaseId: 'release-live' });

            const result = await runPublish(scenario.args);

            assertEqual('publish', scenario.client.assignments[0].assignment.reason);
            assertEqual('publish', result.reason);
            assertEqual(true, result.unchanged);
        });

        it('is not known on a dry run', async () => {
            const scenario = makeScenario({ dryRun: true, buildId: 'build-2', releaseId: 'release-live' });

            assertEqual(null, (await runPublish(scenario.args)).reason);
        });
    });

    describe('the work of one publish', ({ it }) => {
        const count = (events, prefix) => events.filter((event) => event.startsWith(prefix)).length;

        it('is five git calls, one compile, and six requests for a content-only publish', async () => {
            const scenario = makeScenario();

            await runPublish(scenario.args);

            assertEqual(5, count(scenario.events, 'git.'));
            assertEqual(1, count(scenario.events, 'compile'));
            assertEqual(6, count(scenario.events, 'client.'));
            assertEqual(12, scenario.events.length);
        });

        it('is one more request for a pre-stage: the read of the build to stage', async () => {
            const scenario = makeScenario({ buildId: 'build-2' });

            await runPublish(scenario.args);

            assertEqual(5, count(scenario.events, 'git.'));
            assertEqual(1, count(scenario.events, 'compile'));
            assertEqual(7, count(scenario.events, 'client.'));
            assertEqual(13, scenario.events.length);
        });
    });

    describe('prepareCommit()', ({ it }) => {
        it('makes the local checks in order, asks nothing of the server, and resolves the commit', async () => {
            const scenario = makeScenario();
            const { projectDirectory, tooling, environment, git, onProgress, stderr } = scenario.args;

            const prepared = await prepareCommit({ projectDirectory, tooling, environment, git, onProgress, stderr });

            assertEqual(CHECKS_BEFORE_THE_SERVER.join('\n'), scenario.events.join('\n'));
            assertEqual('head,originUrl,compilation,entries,fingerprint', Object.keys(prepared).join(','));
            assertEqual(HEAD, prepared.head);
            assertEqual(ORIGIN_URL, prepared.originUrl);
            assert(prepared.compilation === scenario.compilation, 'the compilation');
            assertEqual('app/app.js,pages/page.html,static-assets/site.css', prepared.entries.map((entry) => entry.path).join(','));
            assertEqual(FINGERPRINT, prepared.fingerprint);
            assert(Object.isFrozen(prepared), 'frozen');
            assertEqual([
                'Checking the git repository.',
                'Compiling the content.',
                'Checking that the commit is on the branch "main" of the git remote "origin".',
            ].join('\n'), scenario.progress.join('\n'));
        });

        it('throws what a publish throws, in the same order', async () => {
            const cases = [
                [ { dirty: true, problems: [ makeProblem() ], pushed: false }, 'WorkingTreeDirtyError', 2 ],
                [ { problems: [ makeProblem() ], pushed: false }, 'ContentCheckFailedError', 3 ],
                [ { pushed: false }, 'CommitNotPushedError', 5 ],
            ];

            for (const [ options, name, eventCount ] of cases) {
                const scenario = makeScenario(options);
                const { projectDirectory, tooling, environment, git } = scenario.args;

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => prepareCommit({ projectDirectory, tooling, environment, git }));

                assertEqual(name, error?.name);
                assertEqual(eventCount, scenario.events.length);
            }
        });
    });

    describe('connectToSite()', ({ it }) => {
        const connect = (scenario) => {
            const { tooling, environment, client, onProgress } = scenario.args;
            return connectToSite({ tooling, environment, client, onProgress, deployKeySource: 'secrets-file' });
        };

        it('negotiates, then reads the pointer of the running build', async () => {
            const scenario = makeScenario();

            const connection = await connect(scenario);

            assertEqual('client.discover\nclient.getBuild:build-1', scenario.events.join('\n'));
            assertEqual('capabilities,runningBuildId,runningBuild', Object.keys(connection).join(','));
            assertEqual('build-1', connection.runningBuildId);
            assertEqual('release-live', connection.runningBuild.releaseId);
            assertEqual(FINGERPRINT, connection.runningBuild.code.fingerprint);
            assertEqual(100, connection.capabilities.limits.maxObjectStatusIds);
            assert(Object.isFrozen(connection), 'frozen');
            assertEqual([
                `Connecting to the "production" environment at ${ ORIGIN }.`,
                'Checking the commit against what the site is serving.',
            ].join('\n'), scenario.progress.join('\n'));
        });

        it('reads nothing more from a server that runs no build', async () => {
            const scenario = makeScenario({ capabilities: { runningBuildId: null } });

            const connection = await connect(scenario);

            assertEqual('client.discover', scenario.events.join('\n'));
            assertEqual(null, connection.runningBuildId);
            assertEqual(null, connection.runningBuild);
            assertEqual(1, scenario.progress.length);
        });

        it('resolves a null pointer for a running build that has none', async () => {
            const scenario = makeScenario({ builds: {} });

            const connection = await connect(scenario);

            assertEqual('build-1', connection.runningBuildId);
            assertEqual(null, connection.runningBuild);
        });

        it('throws a protocol mismatch as it is, by class, before any other request', async () => {
            const scenario = makeScenario({ capabilities: { buildAssignmentProtocolVersion: 3 } });

            const error = await catchAsyncError(() => connect(scenario));

            assert(error instanceof UnsupportedServerError, 'an UnsupportedServerError');
            assertEqual('client.discover', scenario.events.join('\n'));
        });

        it('translates a refusal of the server', async () => {
            const scenario = makeScenario({ failures: { getBuild: makeApiError(401, 'Unauthorized', { method: 'GET' }) } });

            const error = await catchAsyncError(() => connect(scenario));

            assertEqual('DeployKeyRejectedError', error?.name);
            assertMatches('secrets.json', error.message);
            assertNotMatches(DEPLOY_KEY, describeError(error).message);
        });
    });

    describe('publishPreparedCommit()', ({ it }) => {
        // What the two steps before it resolve, made by hand.
        function makeStepArgs(scenario, overrides) {
            return {
                ...scenario.args,
                prepared: Object.freeze({
                    head: HEAD,
                    originUrl: ORIGIN_URL,
                    compilation: scenario.compilation,
                    entries: [],
                    fingerprint: FINGERPRINT,
                }),
                connection: Object.freeze({
                    capabilities: makeCapabilities(),
                    runningBuildId: 'build-1',
                    runningBuild: makeBuild(),
                }),
                ...overrides,
            };
        }

        it('publishes content to the running build without repeating a local check or the connection', async () => {
            const scenario = makeScenario();

            const result = await publishPreparedCommit(makeStepArgs(scenario));

            assertEqual([
                'git.containsCommit',
                'client.getObjectStatus',
                'client.uploadObject:hash-page',
                'client.createRelease',
                'client.assignBuild:build-1',
            ].join('\n'), scenario.events.join('\n'));
            assertEqual(RESULT_KEYS.join(','), Object.keys(result).join(','));
            assertEqual('publish', result.intent);
            assertEqual('publish', result.reason);
            assertEqual('release-new', result.releaseId);
            assertEqual('assignment-1', scenario.client.assignments[0].assignment.expectedAssignmentId);
            assertEqual(FINGERPRINT, scenario.client.assignments[0].assignment.codeFingerprint);
            assertEqual('Comparing the content with what the server stores.', scenario.progress[0]);
        });

        it('pre-stages a build, reading only that build', async () => {
            const scenario = makeScenario();

            const result = await publishPreparedCommit(makeStepArgs(scenario, { buildId: 'build-2' }));

            assertEqual([
                'git.containsCommit',
                'client.getBuild:build-2',
                'client.getObjectStatus',
                'client.uploadObject:hash-page',
                'client.createRelease',
                'client.assignBuild:build-2',
            ].join('\n'), scenario.events.join('\n'));
            assertEqual('prestage', result.intent);
            assertEqual('build-2', result.buildId);
            assertEqual(
                JSON.stringify({ revision: HEAD, fingerprint: FINGERPRINT }),
                JSON.stringify(scenario.client.assignments[0].assignment.code),
            );
            assertEqual(HEAD, scenario.client.assignments[0].assignment.sourceRevision);
        });

        it('pre-stages through a server that runs no build', async () => {
            const scenario = makeScenario();
            const connection = { capabilities: makeCapabilities({ runningBuildId: null }), runningBuildId: null, runningBuild: null };

            const result = await publishPreparedCommit(makeStepArgs(scenario, { buildId: 'build-2', connection }));

            assertEqual(0, scenario.git.calls.containsCommit.length);
            assertEqual('build-2', result.buildId);
            assertEqual('Checking the commit against what the site is serving.', scenario.progress[0]);
        });

        it('writes nothing on a dry run, and refuses a content-only publish with no running build', async () => {
            const dry = makeScenario();
            const none = makeScenario();
            const connection = { capabilities: makeCapabilities({ runningBuildId: null }), runningBuildId: null, runningBuild: null };

            const result = await publishPreparedCommit(makeStepArgs(dry, { dryRun: true }));
            const error = await catchAsyncError(() => publishPreparedCommit(makeStepArgs(none, { connection })));

            assertEqual(0, dry.writes().length);
            assertEqual(null, result.releaseId);
            assertEqual('UsageError', error?.name);
            assertMatches('reports no running build', error.message);
            assertEqual(0, none.events.length);
        });

        it('takes a check its caller made, without asking git, and records the override only when one was used', async () => {
            const plain = makeScenario();
            const forced = makeScenario();
            const connection = { capabilities: makeCapabilities({ runningBuildId: 'build-2' }), runningBuildId: 'build-2', runningBuild: null };
            const forceArgs = { force: true, forceReason: 'A Studio edit is being replaced.' };

            const unforced = await publishPreparedCommit(makeStepArgs(plain, {
                ...forceArgs,
                buildId: 'build-2',
                connection,
                liveCommitCheck: { forced: false },
            }));

            const overridden = await publishPreparedCommit(makeStepArgs(forced, {
                ...forceArgs,
                buildId: 'build-2',
                connection,
                liveCommitCheck: { forced: true },
            }));

            assertEqual(0, plain.git.calls.containsCommit.length);
            assertEqual('Comparing the content with what the server stores.', plain.progress[0]);
            assertEqual(false, unforced.forced);
            assertEqual(null, unforced.forceReason);
            assertEqual(undefined, plain.client.assignments[0].assignment.force);

            assertEqual(0, forced.git.calls.containsCommit.length);
            assertEqual(true, overridden.forced);
            assertEqual(true, forced.client.assignments[0].assignment.force);
            assertEqual('A Studio edit is being replaced.', forced.client.assignments[0].assignment.forceReason);
        });
    });

    describe('checkContainsLiveCommit()', ({ it }) => {
        function check(scenario, overrides) {
            const { projectDirectory, tooling, environment, git, onProgress, stderr } = scenario.args;

            return checkContainsLiveCommit({
                projectDirectory,
                tooling,
                environment,
                git,
                head: HEAD,
                originUrl: ORIGIN_URL,
                liveSourceRevision: LIVE,
                runningBuildId: 'build-1',
                onProgress,
                stderr,
                ...overrides,
            });
        }

        it('resolves false when the commit contains the live commit, or there is none', async () => {
            const scenario = makeScenario();

            assertEqual(false, await check(scenario));
            assertEqual(false, await check(scenario, { liveSourceRevision: null }));
            assertEqual(1, scenario.git.calls.containsCommit.length);
            assertEqual(LIVE, scenario.git.calls.containsCommit[0].commit);
        });

        it('refuses with exit 17 a commit that does not, and resolves true with force', async () => {
            const refused = makeScenario({ contained: false });
            const forced = makeScenario({ contained: false });

            const error = await catchAsyncError(() => check(refused));

            assertEqual('LiveCommitNotContainedError', error?.name);
            assertEqual(17, describeError(error).exitCode);
            assertEqual(LIVE, error.data.liveSourceRevision);
            assertEqual(true, await check(forced, { force: true }));
            assertMatches('recording the override', forced.progress.join('\n'));
        });
    });
});


// One publish with everything it talks to, each a stand-in that records what
// it was asked in `events`, in order. With no options it is a content-only
// publish that succeeds: the running build, "build-1", was staged from
// another commit with this commit's code, serves "release-live" from a
// commit HEAD contains, and the server stores one of the two objects.
function makeScenario(options) {
    const {
        buildId,
        dryRun,
        force,
        forceReason,
        deployKeySource,
        repositoryFailure = null,
        dirty = false,
        pushed = true,
        contained = true,
        problems = [],
        objects = [
            makeObject('StaticAsset', 'site.css', 'hash-css', [ 'static-assets/site.css' ]),
            makeObject('PageTemplate', '/page.html', 'hash-page', [ 'pages/page.html' ], 12),
        ],
        entries = [ makeEntry('app/app.js'), makeEntry('pages/page.html'), makeEntry('static-assets/site.css') ],
        contract = { CONTENT_CONTRACT_VERSION: 2, ADDRESSING_FORMAT: 4 },
        capabilities,
        builds = { 'build-1': makeBuild() },
        storedIds = [ 'hash-css' ],
        releaseId = 'release-new',
        failures = {},
    } = options ?? {};

    const events = [];
    const progress = [];
    const calls = { compile: [] };

    const compilation = {
        objects,
        release: problems.length > 0 ? null : { manifest: { entries: objects.map(({ hash }) => hash) } },
        report: {
            problems,
            pages: problems.filter(({ page }) => page).map((problem) => ({ pathname: problem.page, problems: [ problem ] })),
            unmatchedFiles: [ 'templates/README.md' ],
        },
        graph: { pages: [ { pathname: '/' } ] },
    };

    const tooling = Object.freeze({
        tooling: {
            ...contract,
            async compileProjectContent(args) {
                events.push('compile');
                calls.compile.push(args);
                return compilation;
            },
            parseGitLsTree() {
                return entries;
            },
            async readInstallation() {
                return {};
            },
            listPluginContentRoots() {
                return [];
            },
            async computeCodeFingerprint() {
                return FINGERPRINT;
            },
            isValidGitObjectId(value) {
                return /^[0-9a-f]{40}$/.test(value);
            },
            serializeContentObject(object) {
                return `bytes of ${ object.hash }`;
            },
        },
        createProjectFileSystem(projectDirectory) {
            return { fileSystemRoot: projectDirectory };
        },
        createFileSystemContentSource(projectDirectory) {
            return { sourceRoot: projectDirectory };
        },
    });

    const git = makeGit({ events, repositoryFailure, dirty, pushed, contained });
    const client = makeClient({ events, capabilities, builds, storedIds, releaseId, failures });

    const args = {
        projectDirectory: PROJECT_DIRECTORY,
        tooling,
        environment: { name: 'production', branch: 'main', origin: ORIGIN },
        client,
        git,
        onProgress: (message) => progress.push(message),
        stderr: { write() {} },
    };

    // Left out unless a test sets them, as a command leaves them out.
    for (const [ key, value ] of Object.entries({ buildId, dryRun, force, forceReason, deployKeySource })) {
        if (value !== undefined) {
            args[key] = value;
        }
    }

    return {
        args,
        events,
        progress,
        calls,
        compilation,
        git,
        client,
        requests: () => events.filter((event) => event.startsWith('client.')),
        writes: () => events.filter((event) => /^client\.(?:uploadObject|createRelease|assignBuild)/.test(event)),
    };
}

// The functions of lib/git/repository.js.
function makeGit({ events, repositoryFailure, dirty, pushed, contained }) {
    const calls = {
        describeRepository: [],
        assertCleanWorkingTree: [],
        listTree: [],
        assertPushed: [],
        containsCommit: [],
    };

    const record = (name, args) => {
        events.push(`git.${ name }`);
        calls[name].push(args);
    };

    return {
        calls,

        async describeRepository(args) {
            record('describeRepository', args);

            if (repositoryFailure) {
                throw repositoryFailure;
            }

            return { head: HEAD, isShallow: false, originUrl: ORIGIN_URL };
        },

        async assertCleanWorkingTree(args) {
            record('assertCleanWorkingTree', args);

            if (dirty) {
                throw new WorkingTreeDirtyError('The working tree has 1 change that is not committed.', {
                    data: { entries: [ { status: ' M', path: 'pages/page.html' } ] },
                });
            }
        },

        async listTree(args) {
            record('listTree', args);
            return new Uint8Array();
        },

        async assertPushed(args) {
            record('assertPushed', args);

            if (!pushed) {
                throw new CommitNotPushedError('The commit is not on the branch "main".', {
                    data: { branch: 'main', head: HEAD, reason: 'not-contained' },
                });
            }

            return { fetched: false };
        },

        async containsCommit(args) {
            record('containsCommit', args);

            if (contained === 'fetch-failed') {
                throw new GitFetchFailedError('git could not fetch the branch "main".');
            }

            if (contained instanceof Error) {
                throw contained;
            }

            return { contained, fetched: false };
        },
    };
}

// A Publishing API client: canned answers and a log of what it was asked.
// `failures` names a method and the error it throws.
function makeClient({ events, capabilities, builds, storedIds, releaseId, failures }) {
    const stored = new Set(storedIds);

    const call = (name, detail) => {
        events.push(detail === undefined ? `client.${ name }` : `client.${ name }:${ detail }`);

        if (failures[name]) {
            throw failures[name];
        }
    };

    return {
        // Never read by the pipeline: the real client keeps its key private.
        deployKey: DEPLOY_KEY,
        uploads: [],
        releases: [],
        assignments: [],

        async discover() {
            call('discover');
            return makeCapabilities(capabilities);
        },

        async getBuild(buildId) {
            call('getBuild', buildId);
            return builds[buildId] ?? null;
        },

        async getObjectStatus(objectIds) {
            call('getObjectStatus');
            return objectIds.filter((objectId) => stored.has(objectId)).map((objectId) => ({ objectId, size: 1 }));
        },

        async uploadObject(objectId, payload) {
            call('uploadObject', objectId);
            this.uploads.push({ objectId, payload });
            return { objectId, size: 1, created: true };
        },

        async createRelease(manifest, provenance) {
            call('createRelease');
            this.releases.push({ manifest, provenance });
            return { releaseId, objectCount: manifest.entries.length, totalBytes: 100, contractVersion: 2 };
        },

        async assignBuild(buildId, assignment) {
            call('assignBuild', buildId);
            this.assignments.push({ buildId, assignment });
            return makeBuild({ releaseId: assignment.releaseId, assignmentId: 'assignment-2', liveSourceRevision: HEAD });
        },
    };
}

function makeCapabilities(overrides) {
    return {
        runningBuildId: 'build-1',
        buildAssignmentProtocolVersion: 4,
        contentContractVersion: 2,
        addressingFormat: 4,
        limits: makeLimits(),
        ...overrides,
    };
}

function makeLimits(overrides) {
    return {
        maxObjectBytes: 26_214_400,
        maxObjectStatusIds: 100,
        maxManifestEntries: 10_000,
        ...overrides,
    };
}

// A build record, as `getBuild()` resolves one.
function makeBuild(overrides) {
    return {
        buildId: 'build-1',
        releaseId: 'release-live',
        assignedAt: '2026-12-01T10:00:00.000Z',
        assignmentId: 'assignment-1',
        code: { revision: LIVE, fingerprint: FINGERPRINT },
        liveSourceRevision: LIVE,
        ...overrides,
    };
}

// A content object, as the compiler makes one.
function makeObject(type, pathname, hash, sourceFiles, size = 4) {
    return { type, pathname, payload: 'payload', hash, size, sourceFiles };
}

// A file of the commit, as the project's parseGitLsTree() returns one.
function makeEntry(filepath) {
    return { path: filepath, mode: '100644', oid: '3'.repeat(40) };
}

function makeProblem() {
    return {
        code: 'template-syntax-error',
        filepath: 'pages/about/page.html',
        message: 'Failed to close block',
        page: '/about',
    };
}

// What the real client throws: `status` is null for a request that got no
// answer.
function makeApiError(status, apiCode, request) {
    const { method = 'PUT', url = `${ ORIGIN }/publishing-api/v1/builds/build-1` } = request ?? {};

    return new PublishingApiError(`Publishing API returned HTTP ${ status } from ${ method } ${ url }`, {
        status,
        errors: apiCode ? [ { status: String(status), code: apiCode, title: apiCode, detail: 'A detail from the server.' } ] : [],
        method,
        url,
        attempts: 1,
    });
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
