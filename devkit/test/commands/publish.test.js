import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../lib/vendor/kixx-assert/mod.js';
import PublishCommand from '../../commands/publish.js';
import commands from '../../commands/index.js';
import { ContentCheckFailedError, formatCheckReport } from '../../lib/content/check-content.js';
import { describeError } from '../../lib/exit-codes.js';
import { LiveCommitNotContainedError } from '../../lib/git/errors.js';
import { UnsupportedProjectVersionError } from '../../lib/project/project-version.js';
import PublishingAPIClient from '../../lib/publishing/publishing-api-client.js';
import { renderPublishResult } from '../../lib/publishing/render-publish-result.js';
import runCli from '../../lib/run-cli.js';
import captureOutput from '../helpers/capture-output.js';
import { withTemporaryDirectory, writeProjectMarker } from '../helpers/temporary-project.js';


const PROJECT_DIRECTORY = path.resolve('/work/project');
const ORIGIN = 'https://www.example.com';

const HEAD = 'a'.repeat(40);
const LIVE = 'b'.repeat(40);
const FINGERPRINT = `kxfp1:${ '1'.repeat(64) }`;

// Made up. No output, result, or message may ever hold either one.
const FILE_KEY = 'not-a-real-deploy-key-from-the-secrets-file';
const VARIABLE_KEY = 'not-a-real-deploy-key-from-the-environment';

const CONFIG = Object.freeze({
    app: {
        environments: {
            production: { origin: ORIGIN },
            staging: { branch: 'staging' },
        },
    },
});

const SECRETS = Object.freeze({
    app: { environments: { production: { deployKey: FILE_KEY } } },
});

const PROBLEM = Object.freeze({
    code: 'template-syntax-error',
    filepath: 'pages/blog/page.html',
    message: 'Failed to close block',
    page: '/blog',
});

// What runPublish() resolves for a content-only publish to the running build.
function makeResult(overrides) {
    return {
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
        unchanged: false,
        objects: { total: 2, matched: 1, uploaded: 1 },
        uploadedResources: [ { type: 'PageTemplate', pathname: '/page.html', hash: 'hash-page', size: 12 } ],
        unmatchedFiles: [ 'templates/README.md' ],
        ...overrides,
    };
}

// The tooling bag, with only what the command itself uses. `isValidBuildId`
// stands in for the project's own rule.
function makeTooling(calls, isValidBuildId = () => true) {
    return {
        async loadBuildId() {
            calls.push('loadBuildId');

            return {
                isValidBuildId(value) {
                    calls.push(`isValidBuildId:${ value }`);
                    return isValidBuildId(value);
                },
            };
        },
    };
}

// Settings that record every read, to prove a check comes before them.
function recordReads(settings, name, calls) {
    return new Proxy(settings, {
        get(target, key) {
            calls.push(`read:${ name }`);
            return target[key];
        },
    });
}

// The command with every collaborator a stand-in that records in `calls`.
// With no options it publishes to "production" and succeeds.
function makeSubject(options) {
    const {
        config = CONFIG,
        secrets = SECRETS,
        env = {},
        result = makeResult(),
        failure = null,
        progress = [],
        isValidBuildId,
        tooling,
    } = options ?? {};

    const calls = [];
    const output = captureOutput();
    const stderr = captureOutput();
    const client = { name: 'the client' };
    const git = { name: 'the git functions' };

    const subject = {
        calls,
        output,
        stderr,
        client,
        git,
        tooling: tooling ?? makeTooling(calls, isValidBuildId),
        clientOptions: [],
        publishArgs: [],
        text: () => output.chunks.join(''),
    };

    subject.command = new PublishCommand({
        projectDirectory: PROJECT_DIRECTORY,
        config: recordReads(config, 'config', calls),
        secrets: recordReads(secrets, 'secrets', calls),
        tooling: subject.tooling,
        output,
        stderr,
        env,
        git,
        createClient(clientOptions) {
            calls.push('createClient');
            subject.clientOptions.push(clientOptions);
            return client;
        },
        async runPublish(args) {
            calls.push('runPublish');
            subject.publishArgs.push(args);

            for (const message of progress) {
                args.onProgress(message);
            }

            if (failure) {
                throw failure;
            }

            return result;
        },
    });

    return subject;
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

// Every place a deploy key could leak to.
function assertNoKey(...values) {
    for (const value of values) {
        const text = typeof value === 'string' ? value : JSON.stringify(value);

        assert(!text.includes(FILE_KEY), 'holds the deploy key of the secrets file');
        assert(!text.includes(VARIABLE_KEY), 'holds the deploy key of the environment variable');
    }
}


describe('publish', ({ describe }) => {

    describe('the command contract', ({ it }) => {
        it('is registered, loads the project\'s tooling, and takes five options and no arguments', () => {
            assertEqual(PublishCommand, commands.publish);
            assertEqual(true, PublishCommand.requiresTooling);
            assertEqual('environment,build-id,dry-run,force,reason', Object.keys(PublishCommand.options).join(','));
            assertEqual('e', PublishCommand.options.environment.short);
            assertEqual(undefined, PublishCommand.positionals);

            // Each value has one home: no flag for the origin or the key.
            assertEqual(undefined, PublishCommand.options.origin);
            assertEqual(undefined, PublishCommand.options.token);
            assertEqual(undefined, PublishCommand.options.verbose);
        });

        it('says in its help what it refuses, and what a build id may hold', () => {
            const description = PublishCommand.description.replace(/\s+/g, ' ');

            assertMatches('a working tree with changes', description);
            assertMatches('not pushed to the environment\'s branch', description);
            assertMatches('does not contain the commit the site is serving', description);
            assertMatches('a commit whose code differs from the running build\'s', description);
            assertMatches('letters, digits, _, ., and -', PublishCommand.options['build-id'].description);
        });

        it('has help that works outside a project and describes the five options', async () => {
            await withTemporaryDirectory(async (directory) => {
                const run = async (argv) => {
                    const stdout = captureOutput();

                    const code = await runCli({
                        argv,
                        cwd: directory,
                        homeDirectory: directory,
                        stdout,
                        stderr: captureOutput(),
                        commands,
                        groups: {},
                        loadProjectTooling() {
                            throw new Error('the tooling loader was called');
                        },
                    });

                    return { code, stdout: stdout.chunks.join('') };
                };

                const text = await run([ 'publish', '--help' ]);
                const json = await run([ 'publish', '--help', '--json' ]);

                assertEqual(0, text.code);
                assertMatches('Usage: kixx-dev publish [options] [directory]', text.stdout);
                assertNotMatches('Not available', text.stdout);

                const { data } = JSON.parse(json.stdout);

                assertEqual(0, json.code);
                assertEqual(true, data.available);
                assertEqual('environment,build-id,dry-run,force,reason', data.options.map(({ name }) => name).join(','));
                assertEqual('string,string,boolean,boolean,string', data.options.map(({ type }) => type).join(','));
            });
        });
    });

    describe('--force and --reason', ({ it }) => {
        it('refuses --force without --reason, before anything else', async () => {
            const subject = makeSubject();

            const error = await catchAsyncError(() => subject.command.run({ environment: 'production', force: true }));

            assertEqual('UsageError', error?.name);
            assertEqual(2, describeError(error).exitCode);
            assertMatches('--force', error.message);
            assertMatches('--reason "<why>"', error.message);
            assertEqual('', subject.calls.join(','));
        });

        it('refuses a --reason that is empty or only spaces', async () => {
            for (const reason of [ '', '   ' ]) {
                const subject = makeSubject();

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => {
                    return subject.command.run({ environment: 'production', force: true, reason });
                });

                assertEqual('UsageError', error?.name, JSON.stringify(reason));
                assertMatches('--reason', error.message);
                assertEqual('', subject.calls.join(','));
            }
        });

        it('refuses --reason without --force', async () => {
            const subject = makeSubject();

            const error = await catchAsyncError(() => subject.command.run({ environment: 'production', reason: 'why' }));

            assertEqual('UsageError', error?.name);
            assertMatches('--reason', error.message);
            assertMatches('Add --force', error.message);
            assertEqual('', subject.calls.join(','));
        });

        it('refuses a --reason longer than the server records', async () => {
            const subject = makeSubject();

            const error = await catchAsyncError(() => {
                return subject.command.run({ environment: 'production', force: true, reason: 'x'.repeat(2001) });
            });

            assertEqual('UsageError', error?.name);
            assertMatches('--reason', error.message);
            assertMatches('2001 characters', error.message);
            assertMatches('at most 2000', error.message);
            assertEqual('', subject.calls.join(','));
        });

        it('hands the pipeline the reason, trimmed, with force', async () => {
            const longest = 'x'.repeat(2000);

            for (const [ reason, expected ] of [ [ '  the Studio edit is replaced ', 'the Studio edit is replaced' ], [ longest, longest ] ]) {
                const subject = makeSubject();

                // eslint-disable-next-line no-await-in-loop
                await subject.command.run({ environment: 'production', force: true, reason });

                assertEqual(true, subject.publishArgs[0].force);
                assertEqual(expected, subject.publishArgs[0].forceReason);
            }
        });

        it('hands the pipeline no reason without --force', async () => {
            const subject = makeSubject();

            await subject.command.run({ environment: 'production', force: false });

            assertEqual(false, subject.publishArgs[0].force);
            assertEqual(false, Object.hasOwn(subject.publishArgs[0], 'forceReason'));
        });
    });

    describe('--build-id', ({ it }) => {
        it('refuses an id the project\'s own isValidBuildId() refuses, before any setting is read', async () => {
            for (const buildId of [ '2026-12-02T10:00:00Z', 'a/b', '.a', 'a b', '' ]) {
                const subject = makeSubject({ isValidBuildId: () => false });

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => {
                    return subject.command.run({ 'environment': 'production', 'build-id': buildId });
                });

                assertEqual('UsageError', error?.name, buildId);
                assertEqual('UsageError', error.code);
                assertEqual(2, describeError(error).exitCode);
                assertMatches('--build-id', error.message);
                assertMatches(JSON.stringify(buildId), error.message);
                assertMatches('letters, digits, "_", ".", and "-"', error.message);
                assertMatches('The server refuses to start with any other build id', error.message);

                // No settings read, no client, and no pipeline: so no git
                // command and no request.
                assertEqual(`loadBuildId,isValidBuildId:${ buildId }`, subject.calls.join(','));
            }
        });

        it('holds no character rule of its own: the project\'s function decides', async () => {
            // An id today's Kixx refuses, accepted by a project whose Kixx allows it.
            const allowed = makeSubject({ isValidBuildId: () => true });

            await allowed.command.run({ 'environment': 'production', 'build-id': 'a b/c:d' });

            assertEqual('a b/c:d', allowed.publishArgs[0].buildId);

            // An id today's Kixx accepts, refused by a project whose Kixx doesn't.
            const refused = makeSubject({ isValidBuildId: () => false });
            const error = await catchAsyncError(() => refused.command.run({ 'environment': 'production', 'build-id': 'build-1' }));

            assertEqual('UsageError', error?.name);
        });

        it('refuses an id over 256 characters without loading the project\'s rule', async () => {
            const subject = makeSubject();

            const error = await catchAsyncError(() => {
                return subject.command.run({ 'environment': 'production', 'build-id': 'a'.repeat(257) });
            });

            assertEqual('UsageError', error?.name);
            assertEqual(2, describeError(error).exitCode);
            assertMatches('--build-id', error.message);
            assertMatches('257 characters', error.message);
            assertMatches('at most 256', error.message);
            assertMatches('letters, digits, "_", ".", and "-"', error.message);
            assertEqual('', subject.calls.join(','));
        });

        it('asks the project about an id of exactly 256 characters', async () => {
            const subject = makeSubject();
            const buildId = 'a'.repeat(256);

            await subject.command.run({ 'environment': 'production', 'build-id': buildId });

            assertEqual(buildId, subject.publishArgs[0].buildId);
        });

        it('hands an accepted id to the pipeline, after the check', async () => {
            const subject = makeSubject();

            await subject.command.run({ 'environment': 'production', 'build-id': 'v7.0.0_rc.1' });

            assertEqual('v7.0.0_rc.1', subject.publishArgs[0].buildId);
            assertEqual('loadBuildId,isValidBuildId:v7.0.0_rc.1', subject.calls.slice(0, 2).join(','));
            assertEqual('runPublish', subject.calls.at(-1));
        });

        it('never loads the project\'s rule without --build-id', async () => {
            const subject = makeSubject();

            await subject.command.run({ environment: 'production' });

            assert(!subject.calls.includes('loadBuildId'), subject.calls.join(','));
            assertEqual(false, Object.hasOwn(subject.publishArgs[0], 'buildId'));
        });

        it('checks --force and --reason first', async () => {
            const subject = makeSubject({ isValidBuildId: () => false });

            const error = await catchAsyncError(() => {
                return subject.command.run({ 'environment': 'production', 'build-id': 'a b', 'force': true });
            });

            assertMatches('--reason', error.message);
            assertEqual('', subject.calls.join(','));
        });

        it('lets the loader\'s refusal of the project\'s Kixx through, as exit 3', async () => {
            const failure = new UnsupportedProjectVersionError('The project\'s kixx/utils/build-id.js does not export isValidBuildId()');

            const subject = makeSubject({
                tooling: {
                    async loadBuildId() {
                        throw failure;
                    },
                },
            });

            const error = await catchAsyncError(() => {
                return subject.command.run({ 'environment': 'production', 'build-id': 'build-1' });
            });

            assert(error === failure, 'the same error');
            assertEqual(3, describeError(error).exitCode);
            assertEqual('', subject.calls.join(','));
        });
    });

    describe('the environment and its settings', ({ it }) => {
        it('refuses, before the client or the pipeline, each setting that is missing, and names the next step', async () => {
            const cases = [
                [ {}, CONFIG, SECRETS, 'Name the environment with --environment, such as "-e production".' ],
                [ { environment: 'Production' }, CONFIG, SECRETS, 'is not an environment name' ],
                [ { environment: 'preview' }, CONFIG, SECRETS, 'Run "kixx-dev env create preview".' ],
                [ { environment: 'staging' }, CONFIG, SECRETS, 'kixx-dev env create staging --origin <url>' ],
                [ { environment: 'production' }, {}, SECRETS, 'kixx-dev env create production --origin <url>' ],
                [ { environment: 'production' }, CONFIG, {}, '"kixx-dev deploy-key generate" makes a key and its hash.' ],
            ];

            for (const [ options, config, secrets, expected ] of cases) {
                const subject = makeSubject({ config, secrets });

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => subject.command.run(options));

                assertEqual('UsageError', error?.name, expected);
                assertEqual(2, describeError(error).exitCode);
                assertMatches(expected, error.message);
                assert(!subject.calls.includes('createClient'), `made a client: ${ expected }`);
                assert(!subject.calls.includes('runPublish'), `ran the pipeline: ${ expected }`);
                assertEqual('', subject.text());
            }
        });

        it('says "development" is the local environment, and names no command that refuses', async () => {
            const subject = makeSubject();

            const error = await catchAsyncError(() => subject.command.run({ environment: 'development' }));

            assertEqual('UsageError', error?.name);
            assertMatches('"development" is the local environment that "kixx-dev dev" runs.', error.message);
            assertMatches('Name a deployed environment, such as "-e production".', error.message);
            assertNotMatches('publish -e', error.message);
            assertNotMatches('release', error.message);
            assertEqual('', subject.calls.filter((call) => !call.startsWith('read:')).join(','));
        });

        it('makes the client for the environment\'s origin with its deploy key, and nothing else', async () => {
            const subject = makeSubject();

            await subject.command.run({ environment: 'production' });

            assertEqual(1, subject.clientOptions.length);
            assertEqual('origin,deployKey', Object.keys(subject.clientOptions[0]).join(','));
            assertEqual(ORIGIN, subject.clientOptions[0].origin);
            assertEqual(FILE_KEY, subject.clientOptions[0].deployKey);
        });

        it('reads the deploy key from KIXX_DEPLOY_KEY first, and tells the pipeline where it came from', async () => {
            const fromFile = makeSubject();
            const fromVariable = makeSubject({ env: { KIXX_DEPLOY_KEY: VARIABLE_KEY } });
            const variableAlone = makeSubject({ secrets: {}, env: { KIXX_DEPLOY_KEY: VARIABLE_KEY } });

            await fromFile.command.run({ environment: 'production' });
            await fromVariable.command.run({ environment: 'production' });
            await variableAlone.command.run({ environment: 'production' });

            assertEqual(FILE_KEY, fromFile.clientOptions[0].deployKey);
            assertEqual('secrets-file', fromFile.publishArgs[0].deployKeySource);

            assertEqual(VARIABLE_KEY, fromVariable.clientOptions[0].deployKey);
            assertEqual('environment-variable', fromVariable.publishArgs[0].deployKeySource);

            assertEqual(VARIABLE_KEY, variableAlone.clientOptions[0].deployKey);
        });

        it('makes a real client by default', async () => {
            let made;

            const command = new PublishCommand({
                projectDirectory: PROJECT_DIRECTORY,
                config: CONFIG,
                secrets: SECRETS,
                tooling: makeTooling([]),
                output: captureOutput(),
                env: {},
                async runPublish({ client }) {
                    made = client;
                    return makeResult();
                },
            });

            await command.run({ environment: 'production' });

            assert(made instanceof PublishingAPIClient, 'a PublishingAPIClient');
        });
    });

    describe('what it hands the pipeline', ({ it }) => {
        it('passes the project, the tooling, the environment, the client, git, and the streams', async () => {
            const subject = makeSubject();

            await subject.command.run({ environment: 'production' });

            const [ args ] = subject.publishArgs;

            assertEqual(
                'projectDirectory,tooling,environment,client,git,dryRun,force,deployKeySource,onProgress,stderr',
                Object.keys(args).join(','),
            );
            assertEqual(PROJECT_DIRECTORY, args.projectDirectory);
            assert(args.tooling === subject.tooling, 'the whole tooling bag');
            assertEqual(JSON.stringify({ name: 'production', branch: 'main', origin: ORIGIN }), JSON.stringify(args.environment));
            assert(args.client === subject.client, 'the client');
            assert(args.git === subject.git, 'the git functions');
            assertEqual(false, args.dryRun);
            assertEqual(false, args.force);
            assert(args.stderr === subject.stderr, 'stderr, for what a git fetch prints');
            assertNoKey(args.environment, args.deployKeySource);
        });

        it('passes --dry-run, --build-id, and --force with its reason', async () => {
            const subject = makeSubject();

            await subject.command.run({
                'environment': 'production',
                'build-id': 'build-2',
                'dry-run': true,
                'force': true,
                'reason': 'why',
            });

            const [ args ] = subject.publishArgs;

            assertEqual(true, args.dryRun);
            assertEqual('build-2', args.buildId);
            assertEqual(true, args.force);
            assertEqual('why', args.forceReason);
        });

        it('passes a recorded branch', async () => {
            const subject = makeSubject({
                config: { app: { environments: { staging: { branch: 'release/next', origin: 'https://staging.example.com' } } } },
                secrets: { app: { environments: { staging: { deployKey: FILE_KEY } } } },
            });

            await subject.command.run({ environment: 'staging' });

            assertEqual(
                JSON.stringify({ name: 'staging', branch: 'release/next', origin: 'https://staging.example.com' }),
                JSON.stringify(subject.publishArgs[0].environment),
            );
        });

        it('uses the real git functions by default', async () => {
            let args;

            const command = new PublishCommand({
                projectDirectory: PROJECT_DIRECTORY,
                config: CONFIG,
                secrets: SECRETS,
                tooling: makeTooling([]),
                output: captureOutput(),
                env: {},
                async runPublish(publishArgs) {
                    args = publishArgs;
                    return makeResult();
                },
            });

            await command.run({ environment: 'production' });

            for (const name of [ 'describeRepository', 'assertCleanWorkingTree', 'assertPushed', 'containsCommit', 'listTree' ]) {
                assertEqual('function', typeof args.git[name], name);
            }
        });
    });

    describe('what it prints', ({ it }) => {
        it('prints each progress line as its phase starts, then a blank line and the summary', async () => {
            const result = makeResult();
            const subject = makeSubject({ result, progress: [ 'Checking the git repository.', 'Compiling the content.' ] });

            await subject.command.run({ environment: 'production' });

            assertEqual('Checking the git repository.\n', subject.output.chunks[0]);
            assertEqual('Compiling the content.\n', subject.output.chunks[1]);
            assertEqual(
                [
                    'Checking the git repository.',
                    'Compiling the content.',
                    '',
                    'Content-only publish to build "build-1".',
                    '',
                    'Environment:  production',
                    `Site origin:  ${ ORIGIN }`,
                    'Branch:       main',
                    `Commit:       aaaaaaaaaaaa (${ HEAD })`,
                    'Release:      release-new',
                    'Objects:      2 total; 1 already stored; 1 uploaded',
                    '',
                    '1 file matches no content rule (information, not a problem):',
                    '  templates/README.md',
                    '',
                    'The site is serving this content now.',
                    '',
                ].join('\n'),
                subject.text(),
            );
        });

        it('wraps a long progress line', async () => {
            const line = 'Checking that the commit is on the branch "a-branch-with-a-long-name" of the git remote "origin".';
            const subject = makeSubject({ progress: [ line ] });

            await subject.command.run({ environment: 'production' });

            assertEqual(
                'Checking that the commit is on the branch "a-branch-with-a-long-name" of the git\nremote "origin".\n',
                subject.output.chunks[0],
            );
        });

        it('says what happens next for each outcome', async () => {
            const forced = { forced: true, forceReason: 'the Studio edit is replaced' };
            const dryRun = { dryRun: true, releaseId: null, assignmentId: null };

            const cases = [
                [ {}, 'Content-only publish to build "build-1".', 'The site is serving this content now.' ],
                [
                    { intent: 'prestage', buildId: 'build-2' },
                    'Pre-staged build "build-2".',
                    'It goes live when the server starts with BUILD_ID=build-2.',
                ],
                [
                    { intent: 'prestage' },
                    'Pre-staged build "build-1".',
                    'Build "build-1" is the build the server runs, so the site is serving this content now.',
                ],
                [ dryRun, 'Dry run of a content-only publish to build "build-1".', 'Every check passed. Nothing was written.' ],
                [
                    { unchanged: true },
                    'Content-only publish to build "build-1".',
                    'the site was already serving this content. The commit it is live from is now this one.',
                ],
                [ forced, 'Content-only publish', 'The override is recorded with the publish. Reason: the Studio edit is replaced' ],
            ];

            for (const [ overrides, heading, sentence ] of cases) {
                const result = makeResult(overrides);
                const subject = makeSubject({ result });

                // eslint-disable-next-line no-await-in-loop
                await subject.command.run({ environment: 'production' });

                assertEqual(`\n${ renderPublishResult(result) }`, subject.text());
                assertMatches(heading, subject.text());
                assertMatches(sentence, subject.text().replace(/\s+/g, ' '));
            }
        });

        it('returns the pipeline\'s result unchanged, as the data', async () => {
            const result = makeResult();
            const subject = makeSubject({ result });

            const data = await subject.command.run({ environment: 'production' });

            assert(data === result, 'the same object');
        });

        it('never prints or returns the deploy key', async () => {
            const subject = makeSubject({ env: { KIXX_DEPLOY_KEY: VARIABLE_KEY }, progress: [ 'Connecting.' ] });

            const data = await subject.command.run({ 'environment': 'production', 'build-id': 'build-2' });

            assertNoKey(subject.text(), subject.stderr.chunks.join(''), data);

            // The pipeline is handed where the key came from, never the key.
            const { client, ...rest } = subject.publishArgs[0];

            assert(client === subject.client, 'the client holds the key');
            assertNoKey(rest);
        });
    });

    describe('when the pipeline refuses', ({ it }) => {
        it('lets a refusal through untouched, and prints no summary', async () => {
            const failure = new LiveCommitNotContainedError('The site is serving another commit.', {
                data: { liveSourceRevision: LIVE, head: HEAD, branch: 'main', runningBuildId: 'build-1' },
            });

            const subject = makeSubject({ failure, progress: [ 'Checking the git repository.' ] });

            const error = await catchAsyncError(() => subject.command.run({ environment: 'production' }));

            assert(error === failure, 'the same error');
            assertEqual(17, describeError(error).exitCode);
            assertEqual('Checking the git repository.\n', subject.text());
        });

        it('lets a defect through untouched', async () => {
            const failure = new TypeError('Cannot read properties of undefined');
            const subject = makeSubject({ failure });

            const error = await catchAsyncError(() => subject.command.run({ environment: 'production' }));

            assert(error === failure, 'the same error');
            assertEqual('', subject.text());
        });

        it('prints the report check prints for content problems, then throws the same error', async () => {
            const report = {
                problemCount: 1,
                problems: [ PROBLEM ],
                pages: [ { pathname: '/', problems: [] }, { pathname: '/blog', problems: [ PROBLEM ] } ],
                unmatchedFiles: [ 'templates/README.md' ],
            };

            const failure = new ContentCheckFailedError(report);
            const subject = makeSubject({ failure, progress: [ 'Compiling the content.' ] });

            const error = await catchAsyncError(() => subject.command.run({ environment: 'production' }));

            assert(error === failure, 'the same error');
            assert(error.data === report, 'the same report');
            assertEqual(10, describeError(error).exitCode);

            assertEqual(
                `Compiling the content.\n\n${ formatCheckReport(report).join('\n') }\n`,
                subject.text(),
            );
            assertMatches('pages/blog/page.html', subject.text());
            assertMatches('Failed to close block', subject.text());
            assertMatches('1 problem found.', subject.text());
        });

        it('never shows the deploy key when the pipeline fails', async () => {
            const subject = makeSubject({ failure: new Error('the request failed'), env: { KIXX_DEPLOY_KEY: VARIABLE_KEY } });

            const error = await catchAsyncError(() => subject.command.run({ environment: 'production' }));

            assertNoKey(subject.text(), subject.stderr.chunks.join(''), error.message, String(error.stack));
        });
    });

    describe('through the runner', ({ it }) => {
        // The real runner and the real command, with the pipeline replaced.
        async function runInProject(argv, runPublish) {
            return await withTemporaryDirectory(async (directory) => {
                const project = await writeProjectMarker(path.join(directory, 'project'));

                await fsp.mkdir(path.join(project, '.kixx'));
                await fsp.writeFile(path.join(project, '.kixx', 'config.json'), JSON.stringify(CONFIG));
                await fsp.writeFile(path.join(project, '.kixx', 'secrets.json'), JSON.stringify(SECRETS));

                class Command extends PublishCommand {
                    constructor(args) {
                        super({ ...args, env: {}, createClient: () => ({}), runPublish });
                    }
                }

                const stdout = captureOutput();
                const stderr = captureOutput();

                const code = await runCli({
                    argv,
                    cwd: project,
                    homeDirectory: path.join(directory, 'home'),
                    stdout,
                    stderr,
                    commands: { publish: Command },
                    groups: {},
                    version: '7.0.0',
                    async loadProjectTooling() {
                        return makeTooling([]);
                    },
                });

                return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };
            });
        }

        it('puts a refusal\'s data in the --json envelope, with its exit code', async () => {
            const data = { liveSourceRevision: LIVE, head: HEAD, branch: 'main', runningBuildId: 'build-1' };

            const { code, stdout } = await runInProject([ 'publish', '-e', 'production', '--json' ], async () => {
                throw new LiveCommitNotContainedError('The site is serving another commit. Run "git pull".', { data });
            });

            assertEqual(17, code);
            assertEqual(
                JSON.stringify({
                    ok: false,
                    command: 'publish',
                    error: {
                        code: 'LiveCommitNotContained',
                        exitCode: 17,
                        message: 'The site is serving another commit. Run "git pull".',
                    },
                    data,
                }),
                stdout.trimEnd(),
            );
            assertNoKey(stdout);
        });

        it('puts the result in the --json envelope, and the text on stderr', async () => {
            const result = makeResult();

            const { code, stdout, stderr } = await runInProject([ 'publish', '-e', 'production', '--json' ], async (args) => {
                args.onProgress('Checking the git repository.');
                return result;
            });

            assertEqual(0, code);
            assertEqual(JSON.stringify({ ok: true, command: 'publish', data: result }), stdout.trimEnd());
            assertEqual(`Checking the git repository.\n\n${ renderPublishResult(result) }`, stderr);
            assertNoKey(stdout, stderr);
        });

        it('prints a refusal\'s message alone in text mode, after the progress lines', async () => {
            const { code, stdout, stderr } = await runInProject([ 'publish', '-e', 'production' ], async (args) => {
                args.onProgress('Checking the git repository.');
                throw new LiveCommitNotContainedError('The site is serving another commit. Run "git pull".');
            });

            assertEqual(17, code);
            assertEqual('Checking the git repository.\n', stdout);
            assertEqual('The site is serving another commit. Run "git pull".\n', stderr);
        });

        it('exits 2 for a bad option before the project\'s settings are needed', async () => {
            const { code, stdout } = await runInProject([ 'publish', '--force', '--json' ], async () => {
                throw new Error('the pipeline ran');
            });

            const envelope = JSON.parse(stdout);

            assertEqual(2, code);
            assertEqual('UsageError', envelope.error.code);
            assertMatches('--reason', envelope.error.message);
        });
    });
});
