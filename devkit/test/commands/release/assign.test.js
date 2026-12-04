import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import ReleaseAssignCommand from '../../../commands/release/assign.js';
import commands from '../../../commands/index.js';
import { describeError } from '../../../lib/exit-codes.js';
import PublishingAPIClient from '../../../lib/publishing/publishing-api-client.js';
import { BuildNotFoundError } from '../../../lib/publishing/refusals.js';
import { ROLLBACK_WARNING, renderRollbackResult } from '../../../lib/publishing/run-rollback.js';
import runCli from '../../../lib/run-cli.js';
import captureOutput from '../../helpers/capture-output.js';
import { withTemporaryDirectory, writeProjectMarker } from '../../helpers/temporary-project.js';


const ORIGIN = 'https://www.example.com';

// The commit the running build was staged from.
const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const COMMIT_C = 'c'.repeat(40);
const FINGERPRINT = `kxfp1:${ '1'.repeat(64) }`;

const RELEASE_1 = 'releaseone'.padEnd(26, 'a');
const RELEASE_2 = 'releasetwo'.padEnd(26, 'b');
const RELEASE_3 = 'releasethree'.padEnd(26, 'c');

const ASSIGNMENT_ID = '4a2f7b2e-6d1c-4f0a-9b83-1c5d7e9a0f21';
const NEXT_ASSIGNMENT_ID = '8f3c1d40-52ab-4e19-8d77-6b0e2a4c9153';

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

// The tooling bag, with the two contract constants a rollback negotiates
// with. It holds nothing that compiles content or fingerprints a commit.
const TOOLING = Object.freeze({ tooling: Object.freeze({ CONTENT_CONTRACT_VERSION: 2, ADDRESSING_FORMAT: 4 }) });

// What runRollback() resolves after it went back from RELEASE_2 to RELEASE_1.
function makeResult(overrides) {
    return {
        environment: 'production',
        origin: ORIGIN,
        buildId: 'build-1',
        releaseId: RELEASE_1,
        previousReleaseId: RELEASE_2,
        assignmentId: NEXT_ASSIGNMENT_ID,
        sourceRevision: COMMIT_B,
        codeFingerprint: FINGERPRINT,
        unchanged: false,
        ...overrides,
    };
}

// The command with every collaborator a stand-in that records in `calls`.
// With no options it rolls "production" back and succeeds.
function makeSubject(options) {
    const {
        config = CONFIG,
        secrets = SECRETS,
        env = {},
        result = makeResult(),
        failure = null,
    } = options ?? {};

    const calls = [];
    const output = captureOutput();
    const client = { name: 'the client' };

    const subject = {
        calls,
        output,
        client,
        clientOptions: [],
        rollbackArgs: [],
        text: () => output.chunks.join(''),
    };

    subject.command = new ReleaseAssignCommand({
        projectDirectory: path.resolve('/work/project'),
        config,
        secrets,
        tooling: TOOLING,
        output,
        env,
        createClient(clientOptions) {
            calls.push('createClient');
            subject.clientOptions.push(clientOptions);
            return client;
        },
        async runRollback(args) {
            calls.push('runRollback');
            subject.rollbackArgs.push(args);

            if (failure) {
                throw failure;
            }

            return result;
        },
    });

    return subject;
}

// A Publishing API that serves one running build, "build-1", and records
// each request. `handlers` replaces the answer of a route; each returns
// `[ status, document ]`. With none, the build serves RELEASE_2 and served
// RELEASE_1 before it.
function makeServer(handlers) {
    const {
        discovery = () => [ 200, discoveryDocument('build-1') ],
        getBuild = () => [ 200, buildDocument(RELEASE_2, ASSIGNMENT_ID, COMMIT_C) ],
        getActivations = () => [ 200, activationsDocument([ [ RELEASE_2, COMMIT_C ], [ RELEASE_1, COMMIT_B ] ]) ],
        putBuild = (body) => [ 200, buildDocument(body.data.attributes.releaseId, NEXT_ASSIGNMENT_ID, body.data.attributes.sourceRevision) ],
    } = handlers ?? {};

    const fetchMock = async (url, init) => {
        const body = init.body ? JSON.parse(init.body) : undefined;

        fetchMock.calls.push({ method: init.method, pathname: url.pathname, search: url.search, headers: init.headers, body });

        let answer;

        if (url.pathname === '/publishing-api/v1/') {
            answer = discovery();
        } else if (url.pathname === '/publishing-api/v1/builds/build-1/activations') {
            answer = getActivations(url);
        } else if (url.pathname === '/publishing-api/v1/builds/build-1') {
            answer = init.method === 'PUT' ? putBuild(body) : getBuild();
        } else {
            answer = [ 404, { errors: [ { status: '404', code: 'NotFound' } ] } ];
        }

        const [ status, document ] = answer;

        return {
            ok: status >= 200 && status < 300,
            status,
            async text() {
                return JSON.stringify(document);
            },
        };
    };

    fetchMock.calls = [];
    fetchMock.summary = () => fetchMock.calls.map((call) => `${ call.method } ${ call.pathname }`).join('\n');
    fetchMock.puts = () => fetchMock.calls.filter((call) => call.method === 'PUT');

    return fetchMock;
}

function discoveryDocument(runningBuildId) {
    return {
        data: {
            type: 'PublishingApi',
            id: 'v1',
            attributes: {
                runningBuildId,
                contentContractVersion: 2,
                addressingFormat: 4,
                buildAssignmentProtocolVersion: 4,
                limits: { maxObjectBytes: 26214400, maxObjectStatusIds: 100, maxManifestEntries: 10000 },
            },
        },
    };
}

function buildDocument(releaseId, assignmentId, liveSourceRevision, code = { revision: COMMIT_A, fingerprint: FINGERPRINT }) {
    return {
        data: {
            type: 'Build',
            id: 'build-1',
            attributes: { releaseId, assignedAt: '2026-12-02T09:00:00.000Z', assignmentId, code, liveSourceRevision },
        },
    };
}

// One Activation for each `[ toReleaseId, sourceRevision ]`, newest first.
function activationsDocument(entries, cursor = null) {
    return {
        data: entries.map(([ toReleaseId, sourceRevision ], index) => ({
            type: 'Activation',
            id: `build-1:assignment-${ index }`,
            attributes: {
                buildId: 'build-1',
                assignmentId: `assignment-${ index }`,
                fromReleaseId: null,
                toReleaseId,
                activatedAt: '2026-12-01T10:00:00.000Z',
                reason: 'publish',
                actor: { type: 'deploy-key', id: '0123456789ab', name: 'Deploy key' },
                sourceRevision,
                summary: null,
                forceReason: null,
            },
        })),
        meta: { cursor },
    };
}

// The real command over the real rollback and the real client. Only `fetch`
// is a stand-in, and there is no git anywhere.
function makeCommand(fetchMock, output = captureOutput()) {
    return new ReleaseAssignCommand({
        config: CONFIG,
        secrets: SECRETS,
        tooling: TOOLING,
        output,
        env: {},
        createClient: (options) => new PublishingAPIClient({ ...options, fetch: fetchMock, wait: async () => {} }),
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

// Every place a deploy key could leak to.
function assertNoKey(...values) {
    for (const value of values) {
        const text = typeof value === 'string' ? value : JSON.stringify(value);

        assert(!text.includes(FILE_KEY), 'holds the deploy key of the secrets file');
        assert(!text.includes(VARIABLE_KEY), 'holds the deploy key of the environment variable');
    }
}


describe('release assign', ({ describe }) => {

    describe('the command contract', ({ it }) => {
        it('is registered, loads the project\'s tooling, and takes a Release id and one option', () => {
            assertEqual(ReleaseAssignCommand, commands['release assign']);
            assertEqual(true, ReleaseAssignCommand.requiresTooling);
            assertEqual('release-id', ReleaseAssignCommand.positionals.map(({ name }) => name).join(','));
            assertEqual('environment', Object.keys(ReleaseAssignCommand.options).join(','));
            assertEqual('e', ReleaseAssignCommand.options.environment.short);

            // It goes back on the build the site runs, and records why
            // itself: none of v6's flags, and none that overrides a refusal.
            for (const name of [ 'build-id', 'release-id', 'reason', 'force', 'origin', 'token' ]) {
                assertEqual(undefined, ReleaseAssignCommand.options[name], name);
            }
        });

        it('says in its help that it is for an emergency, and what it leaves to do in git', () => {
            const description = ReleaseAssignCommand.description.replace(/\s+/g, ' ');

            assertMatches('Emergency rollback', description);
            assertMatches('a Release that build served before', description);
            assertMatches('git is then ahead of the site', description);
            assertMatches('revert the change in git, push, and publish', description);
            assertMatches('A Release the running build never served is refused.', description);
        });

        it('has help that works outside a project', async () => {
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

                const text = await run([ 'release', 'assign', '--help' ]);
                const json = await run([ 'release', 'assign', '--help', '--json' ]);

                assertEqual(0, text.code);
                assertMatches('Usage: kixx-dev release assign [options] <release-id> [directory]', text.stdout);
                assertNotMatches('Not available', text.stdout);

                const { data } = JSON.parse(json.stdout);

                assertEqual(0, json.code);
                assertEqual(true, data.available);
                assertEqual('release-id,directory', data.positionals.map(({ name }) => name).join(','));
                assertEqual('environment', data.options.map(({ name }) => name).join(','));
            });
        });
    });

    describe('the environment and its settings', ({ it }) => {
        it('needs an environment', async () => {
            const subject = makeSubject();

            const error = await catchAsyncError(() => subject.command.run({}, { 'release-id': RELEASE_1 }));

            assertEqual('UsageError', error?.code);
            assertMatches('Name the environment with --environment', error.message);
            assertEqual(0, subject.calls.length);
        });

        it('refuses the local environment, and names a deployed one', async () => {
            const subject = makeSubject();

            const error = await catchAsyncError(() => subject.command.run({ environment: 'development' }, { 'release-id': RELEASE_1 }));

            assertEqual('UsageError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches('"development" is the local environment that "kixx-dev dev" runs.', error.message);
            assertMatches('Name a deployed environment, such as "-e production".', error.message);
            assertEqual(0, subject.calls.length);
        });

        it('refuses an environment that is not set up, with no site origin, or with no deploy key', async () => {
            const cases = [
                [ { environment: 'preview' }, {}, 'Run "kixx-dev env create preview".' ],
                [ { environment: 'staging' }, {}, '"kixx-dev env create staging --origin <url>"' ],
                [ { environment: 'production' }, { secrets: {} }, 'No deploy key for the "production" environment.' ],
            ];

            for (const [ options, overrides, text ] of cases) {
                const subject = makeSubject(overrides);

                const error = await catchAsyncError(() => subject.command.run(options, { 'release-id': RELEASE_1 }));

                assertEqual('UsageError', error?.code, text);
                assertMatches(text, error.message);
                assertEqual(0, subject.calls.length, text);
            }
        });
    });

    describe('what it hands the rollback', ({ it }) => {
        it('hands it the tooling, the environment, a client, and the Release id, and nothing of git', async () => {
            const subject = makeSubject();

            await subject.command.run({ environment: 'production' }, { 'release-id': RELEASE_1 });

            assertEqual('createClient,runRollback', subject.calls.join(','));
            assertEqual(JSON.stringify([ { origin: ORIGIN, deployKey: FILE_KEY } ]), JSON.stringify(subject.clientOptions));

            const [ args ] = subject.rollbackArgs;

            // No git functions, and no project directory: a rollback reads
            // nothing from the working tree or the repository.
            assertEqual('tooling,environment,client,releaseId,deployKeySource', Object.keys(args).join(','));
            assert(args.tooling === TOOLING, 'the tooling');
            assert(args.client === subject.client, 'the client');
            assertEqual(JSON.stringify({ name: 'production', branch: 'main', origin: ORIGIN }), JSON.stringify(args.environment));
            assertEqual(RELEASE_1, args.releaseId);
            assertEqual('secrets-file', args.deployKeySource);
        });

        it('takes the deploy key from KIXX_DEPLOY_KEY before the secrets file', async () => {
            const subject = makeSubject({ env: { KIXX_DEPLOY_KEY: VARIABLE_KEY } });

            await subject.command.run({ environment: 'production' }, { 'release-id': RELEASE_1 });

            assertEqual(VARIABLE_KEY, subject.clientOptions[0].deployKey);
            assertEqual('environment-variable', subject.rollbackArgs[0].deployKeySource);
        });
    });

    describe('what it prints and returns', ({ it }) => {
        it('prints what is live now, what was live before, the commit it recorded, and the warning', async () => {
            const result = makeResult();
            const subject = makeSubject({ result });

            const data = await subject.command.run({ environment: 'production' }, { 'release-id': RELEASE_1 });

            assertEqual(renderRollbackResult(result), subject.text());

            assertMatches('Rolled back build "build-1".', subject.text());
            assertMatches(`Live now:     ${ RELEASE_1 }\n`, subject.text());
            assertMatches(`Live before:  ${ RELEASE_2 }\n`, subject.text());
            assertMatches(`Commit:       bbbbbbbbbbbb (${ COMMIT_B })\n`, subject.text());
            assertMatches('the one this Release was last live with on build "build-1"', subject.text());
            assertMatches(`Warning: ${ ROLLBACK_WARNING }`, subject.text().replace(/\s+/g, ' '));

            // The result, with the same warning.
            assertEqual(JSON.stringify({ ...result, warning: ROLLBACK_WARNING }), JSON.stringify(data));
            assertEqual(COMMIT_B, data.sourceRevision);
            assertNoKey(data, subject.text());
        });

        it('warns of nothing it did not do when the Release was already live', async () => {
            const result = makeResult({
                releaseId: RELEASE_2,
                assignmentId: ASSIGNMENT_ID,
                sourceRevision: null,
                codeFingerprint: null,
                unchanged: true,
            });

            const subject = makeSubject({ result });

            const data = await subject.command.run({ environment: 'production' }, { 'release-id': RELEASE_2 });

            assertEqual(JSON.stringify({ ...result, warning: null }), JSON.stringify(data));
            assertEqual(renderRollbackResult(result), subject.text());
            assertMatches('Nothing was changed.', subject.text().replace(/\s+/g, ' '));
            assertNotMatches('Warning:', subject.text());
        });

        it('lets a refusal through untouched, and prints nothing', async () => {
            const failure = new BuildNotFoundError('Build "build-1" has no Release assigned yet.', { data: { buildId: 'build-1' } });
            const subject = makeSubject({ failure, env: { KIXX_DEPLOY_KEY: VARIABLE_KEY } });

            const error = await catchAsyncError(() => subject.command.run({ environment: 'production' }, { 'release-id': RELEASE_1 }));

            assert(error === failure, 'the same error');
            assertEqual(21, describeError(error).exitCode);
            assertEqual('', subject.text());
            assertNoKey(error.message, String(error.stack));
        });
    });

    describe('against a server', ({ it }) => {
        it('reassigns the running build conditionally on the assignment it observed', async () => {
            const fetchMock = makeServer();
            const output = captureOutput();

            const data = await makeCommand(fetchMock, output).run({ environment: 'production' }, { 'release-id': RELEASE_1 });

            assertEqual(
                [
                    'GET /publishing-api/v1/',
                    'GET /publishing-api/v1/builds/build-1',
                    'GET /publishing-api/v1/builds/build-1/activations',
                    'PUT /publishing-api/v1/builds/build-1',
                ].join('\n'),
                fetchMock.summary(),
            );

            const [ put ] = fetchMock.puts();

            // A content-only publish with the reason "rollback": the commit
            // the Release was last live with here, and the build's own
            // fingerprint. No override, and no actor.
            assertEqual(
                JSON.stringify({
                    data: {
                        type: 'Build',
                        id: 'build-1',
                        attributes: {
                            intent: 'publish',
                            releaseId: RELEASE_1,
                            expectedAssignmentId: ASSIGNMENT_ID,
                            reason: 'rollback',
                            sourceRevision: COMMIT_B,
                            codeFingerprint: FINGERPRINT,
                        },
                    },
                }),
                JSON.stringify(put.body),
            );
            assertEqual(`Bearer ${ FILE_KEY }`, put.headers.authorization);
            assertEqual('application/vnd.api+json', put.headers['content-type']);

            assertEqual(
                JSON.stringify({
                    environment: 'production',
                    origin: ORIGIN,
                    buildId: 'build-1',
                    releaseId: RELEASE_1,
                    previousReleaseId: RELEASE_2,
                    assignmentId: NEXT_ASSIGNMENT_ID,
                    sourceRevision: COMMIT_B,
                    codeFingerprint: FINGERPRINT,
                    unchanged: false,
                    warning: ROLLBACK_WARNING,
                }),
                JSON.stringify(data),
            );

            const text = output.chunks.join('');

            assertMatches(`Live now:     ${ RELEASE_1 }\n`, text);
            assertMatches('git is', text);
            assertNoKey(data, text);
        });

        it('asks for a hundred Activations a page', async () => {
            const fetchMock = makeServer();

            await makeCommand(fetchMock).run({ environment: 'production' }, { 'release-id': RELEASE_1 });

            const activations = fetchMock.calls.find((call) => call.pathname.endsWith('/activations'));

            assertEqual('?limit=100', activations.search);
        });

        // The operator's case: a pre-stage from commit B carried RELEASE_1,
        // first published from commit A, onto this build. Going back to it
        // sends B, which the build's history holds. The Release's own
        // record, which holds A, is never asked for.
        it('goes back to a Release a pre-stage carried forward, with the commit of that pre-stage', async () => {
            const fetchMock = makeServer();

            const data = await makeCommand(fetchMock).run({ environment: 'production' }, { 'release-id': RELEASE_1 });
            const { attributes } = fetchMock.puts()[0].body.data;

            assertEqual(COMMIT_B, attributes.sourceRevision);
            assertEqual(FINGERPRINT, attributes.codeFingerprint);
            assertEqual(COMMIT_B, data.sourceRevision);
            assertEqual(false, fetchMock.calls.some((call) => call.pathname.includes('/releases')));
        });

        it('changes nothing when the Release is already live: no history is read and nothing is written', async () => {
            const fetchMock = makeServer();
            const output = captureOutput();

            const data = await makeCommand(fetchMock, output).run({ environment: 'production' }, { 'release-id': RELEASE_2 });

            assertEqual('GET /publishing-api/v1/\nGET /publishing-api/v1/builds/build-1', fetchMock.summary());
            assertEqual(true, data.unchanged);
            assertEqual(null, data.warning);
            assertMatches(`Build "build-1" already serves Release ${ RELEASE_2 }.`, output.chunks.join(''));
        });

        it('exits 2 for a Release the running build never served, and writes nothing', async () => {
            const fetchMock = makeServer();
            const output = captureOutput();

            const error = await catchAsyncError(() => {
                return makeCommand(fetchMock, output).run({ environment: 'production' }, { 'release-id': RELEASE_3 });
            });

            assertEqual('UsageError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches(`Build "build-1" in the "production" environment at ${ ORIGIN } has never served a Release with the id "${ RELEASE_3 }"`, error.message);
            assertMatches('"kixx-dev release list -e production" shows what the build has served.', error.message);
            assertMatches('A rollback can\'t go back past a code deploy', error.message);
            assertEqual(0, fetchMock.puts().length);
            assertEqual('', output.chunks.join(''));
        });

        it('exits 2 when the publish that made the Release live recorded no commit, and writes nothing', async () => {
            const fetchMock = makeServer({
                getActivations: () => [ 200, activationsDocument([ [ RELEASE_2, COMMIT_C ], [ RELEASE_1, null ] ]) ],
            });

            const error = await catchAsyncError(() => {
                return makeCommand(fetchMock).run({ environment: 'production' }, { 'release-id': RELEASE_1 });
            });

            assertEqual('UsageError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches('A development server made the publish', error.message);
            assertEqual(0, fetchMock.puts().length);
        });

        it('exits 21 when the running build has no Release, and 19 when it has no code recorded', async () => {
            const cases = [
                [ { getBuild: () => [ 404, { errors: [ { status: '404', code: 'BuildNotFound' } ] } ] }, 21 ],
                [ { getBuild: () => [ 200, buildDocument(RELEASE_2, ASSIGNMENT_ID, null, null) ] }, 19 ],
            ];

            for (const [ handlers, exitCode ] of cases) {
                const fetchMock = makeServer(handlers);

                const error = await catchAsyncError(() => {
                    return makeCommand(fetchMock).run({ environment: 'production' }, { 'release-id': RELEASE_1 });
                });

                assertEqual(exitCode, describeError(error).exitCode);
                assertEqual('GET /publishing-api/v1/\nGET /publishing-api/v1/builds/build-1', fetchMock.summary());
            }
        });

        it('exits 2 when the server runs no build', async () => {
            const fetchMock = makeServer({ discovery: () => [ 200, discoveryDocument(null) ] });

            const error = await catchAsyncError(() => {
                return makeCommand(fetchMock).run({ environment: 'production' }, { 'release-id': RELEASE_1 });
            });

            assertEqual('UsageError', error?.code);
            assertMatches('reports no running build', error.message);
            assertEqual('GET /publishing-api/v1/', fetchMock.summary());
        });

        it('reports a 412 as a pointer conflict, sends the write once, and reads nothing after it', async () => {
            const fetchMock = makeServer({
                putBuild: () => [ 412, { errors: [ { status: '412', code: 'BuildPointerConflict' } ] } ],
            });

            const error = await catchAsyncError(() => {
                return makeCommand(fetchMock).run({ environment: 'production' }, { 'release-id': RELEASE_1 });
            });

            assertEqual('BuildPointerConflictError', error?.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches('Run "kixx-dev release list -e production" to see what is live now, and decide again.', error.message);
            assertEqual(JSON.stringify({ releaseId: RELEASE_1, buildId: 'build-1' }), JSON.stringify(error.data));
            assertEqual(1, fetchMock.puts().length);
            assertEqual('PUT', fetchMock.calls.at(-1).method);
            assertNoKey(error.message, String(error.stack));
        });

        it('never shows the deploy key when the server refuses it', async () => {
            const fetchMock = makeServer({
                discovery: () => [ 401, { errors: [ { status: '401', code: 'DeployKeyRequired', detail: `Bad key ${ FILE_KEY }` } ] } ],
            });

            const error = await catchAsyncError(() => {
                return makeCommand(fetchMock).run({ environment: 'production' }, { 'release-id': RELEASE_1 });
            });

            assertEqual('DeployKeyRejectedError', error?.code);
            assertMatches('app.environments.production.deployKey in .kixx/secrets.json', error.message);
            assertNoKey(error.message, String(error.stack), String(error.cause?.message), JSON.stringify(error.cause?.errors));
        });
    });

    describe('through the runner', ({ it }) => {
        // The real runner and the real command, in a project directory that
        // is not a git repository. `overrides` replaces a collaborator.
        async function runInProject(argv, overrides) {
            return await withTemporaryDirectory(async (directory) => {
                const project = await writeProjectMarker(path.join(directory, 'project'));

                await fsp.mkdir(path.join(project, '.kixx'));
                await fsp.writeFile(path.join(project, '.kixx', 'config.json'), JSON.stringify(CONFIG));
                await fsp.writeFile(path.join(project, '.kixx', 'secrets.json'), JSON.stringify(SECRETS));

                class Command extends ReleaseAssignCommand {
                    constructor(args) {
                        super({ ...args, env: {}, createClient: () => ({}), ...overrides });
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
                    commands: { 'release assign': Command },
                    groups: { release: 'Release history and emergency rollback' },
                    version: '7.0.0',
                    async loadProjectTooling() {
                        return TOOLING;
                    },
                });

                return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };
            });
        }

        it('rolls back outside a git repository, and puts the result and the warning in the --json envelope', async () => {
            const fetchMock = makeServer();
            const createClient = (options) => new PublishingAPIClient({ ...options, fetch: fetchMock, wait: async () => {} });

            const { code, stdout, stderr } = await runInProject(
                [ 'release', 'assign', RELEASE_1, '-e', 'production', '--json' ],
                { createClient },
            );

            const envelope = JSON.parse(stdout);

            assertEqual(0, code);
            assertEqual(true, envelope.ok);
            assertEqual('release assign', envelope.command);
            assertEqual(RELEASE_1, envelope.data.releaseId);
            assertEqual(RELEASE_2, envelope.data.previousReleaseId);
            assertEqual(COMMIT_B, envelope.data.sourceRevision);
            assertEqual(ROLLBACK_WARNING, envelope.data.warning);
            assertEqual(false, envelope.data.unchanged);

            assertEqual(1, fetchMock.puts().length);
            assertMatches('Rolled back build "build-1".', stderr);
            assertMatches('Warning:', stderr);
            assertNoKey(stdout, stderr);
        });

        it('prints the text on stdout without --json', async () => {
            const result = makeResult();

            const { code, stdout, stderr } = await runInProject(
                [ 'release', 'assign', RELEASE_1, '-e', 'production' ],
                { runRollback: async () => result },
            );

            assertEqual(0, code);
            assertEqual(renderRollbackResult(result), stdout);
            assertEqual('', stderr);
        });

        it('exits 2 without a Release id', async () => {
            const { code, stdout } = await runInProject([ 'release', 'assign', '-e', 'production', '--json' ], {
                async runRollback() {
                    throw new Error('the rollback ran');
                },
            });

            const envelope = JSON.parse(stdout);

            assertEqual(2, code);
            assertEqual('UsageError', envelope.error.code);
            assertMatches('<release-id>', envelope.error.message);
        });

        it('exits 2 for the local environment, before anything is asked of a server', async () => {
            const { code, stdout } = await runInProject([ 'release', 'assign', RELEASE_1, '-e', 'development', '--json' ], {
                async runRollback() {
                    throw new Error('the rollback ran');
                },
            });

            const envelope = JSON.parse(stdout);

            assertEqual(2, code);
            assertEqual('UsageError', envelope.error.code);
            assertMatches('"development" is the local environment', envelope.error.message);
        });

        it('exits 2 for an id that names no Release, with the message alone on stderr', async () => {
            const fetchMock = makeServer();
            const createClient = (options) => new PublishingAPIClient({ ...options, fetch: fetchMock, wait: async () => {} });

            const { code, stdout, stderr } = await runInProject(
                [ 'release', 'assign', 'no-such-release', '-e', 'production' ],
                { createClient },
            );

            assertEqual(2, code);
            assertEqual('', stdout);
            assertMatches('has never served a Release with the id "no-such-release"', stderr.replace(/\s+/g, ' '));
            assertEqual(0, fetchMock.puts().length);
        });

        it('puts a refusal\'s data in the --json envelope, with its exit code', async () => {
            const { code, stdout } = await runInProject([ 'release', 'assign', RELEASE_1, '-e', 'production', '--json' ], {
                async runRollback() {
                    throw new BuildNotFoundError('Build "build-1" has no Release assigned yet.', { data: { buildId: 'build-1' } });
                },
            });

            assertEqual(21, code);
            assertEqual(
                JSON.stringify({
                    ok: false,
                    command: 'release assign',
                    error: { code: 'BuildNotFound', exitCode: 21, message: 'Build "build-1" has no Release assigned yet.' },
                    data: { buildId: 'build-1' },
                }),
                stdout.trimEnd(),
            );
        });
    });
});
