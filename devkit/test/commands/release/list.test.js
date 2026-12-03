import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import ReleaseListCommand from '../../../commands/release/list.js';
import commands from '../../../commands/index.js';
import { describeError } from '../../../lib/exit-codes.js';
import { renderHistory } from '../../../lib/publishing/list-history.js';
import { ServerUnreachableError } from '../../../lib/publishing/refusals.js';
import runCli from '../../../lib/run-cli.js';
import captureOutput from '../../helpers/capture-output.js';
import { withTemporaryDirectory, writeProjectMarker } from '../../helpers/temporary-project.js';


const ORIGIN = 'https://www.example.com';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

const RELEASE_1 = 'releaseone'.padEnd(26, 'a');
const RELEASE_2 = 'releasetwo'.padEnd(26, 'b');

const DEPLOY_KEY_ACTOR = Object.freeze({ type: 'deploy-key', id: '0123456789ab', name: 'Deploy key' });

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

// What listHistory() resolves: the running build serves the newer of two
// Releases.
function makeHistory(overrides) {
    return {
        runningBuildId: 'build-1',
        liveReleaseId: RELEASE_2,
        liveSourceRevision: COMMIT_B,
        releases: [
            { releaseId: RELEASE_2, createdAt: '2026-12-02T09:00:00.000Z', createdBy: DEPLOY_KEY_ACTOR, objectCount: 41, totalBytes: 1_234_567, sourceRevision: COMMIT_B, live: true },
            { releaseId: RELEASE_1, createdAt: '2026-12-01T10:00:00.000Z', createdBy: DEPLOY_KEY_ACTOR, objectCount: 40, totalBytes: 1_200_000, sourceRevision: COMMIT_A, live: false },
        ],
        releasesHasMore: false,
        activations: [
            {
                buildId: 'build-1',
                assignmentId: 'assignment-2',
                fromReleaseId: RELEASE_1,
                toReleaseId: RELEASE_2,
                activatedAt: '2026-12-02T09:00:05.000Z',
                reason: 'publish',
                actor: DEPLOY_KEY_ACTOR,
                sourceRevision: COMMIT_B,
                summary: null,
                forceReason: null,
            },
        ],
        activationsHasMore: false,
        ...overrides,
    };
}

// The command with every collaborator a stand-in that records in `calls`.
// With no options it lists "production" and succeeds.
function makeSubject(options) {
    const {
        config = CONFIG,
        secrets = SECRETS,
        env = {},
        history = makeHistory(),
        failure = null,
    } = options ?? {};

    const calls = [];
    const output = captureOutput();
    const client = { name: 'the client' };
    const tooling = { name: 'the tooling' };

    const subject = {
        calls,
        output,
        client,
        tooling,
        clientOptions: [],
        listArgs: [],
        text: () => output.chunks.join(''),
    };

    subject.command = new ReleaseListCommand({
        config,
        secrets,
        tooling,
        output,
        env,
        createClient(clientOptions) {
            calls.push('createClient');
            subject.clientOptions.push(clientOptions);
            return client;
        },
        async listHistory(args) {
            calls.push('listHistory');
            subject.listArgs.push(args);

            if (failure) {
                throw failure;
            }

            return history;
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


describe('release list', ({ describe }) => {

    describe('the command contract', ({ it }) => {
        it('is registered, loads the project\'s tooling, and takes one option and no arguments', () => {
            assertEqual(ReleaseListCommand, commands['release list']);
            assertEqual(true, ReleaseListCommand.requiresTooling);
            assertEqual('environment', Object.keys(ReleaseListCommand.options).join(','));
            assertEqual('e', ReleaseListCommand.options.environment.short);
            assertEqual(undefined, ReleaseListCommand.positionals);

            // It shows a fixed twenty of each list, and each value has one
            // home: no flag for the page, the build, the origin, or the key.
            assertEqual(undefined, ReleaseListCommand.options.limit);
            assertEqual(undefined, ReleaseListCommand.options.cursor);
            assertEqual(undefined, ReleaseListCommand.options['build-id']);
            assertEqual(undefined, ReleaseListCommand.options.origin);
            assertEqual(undefined, ReleaseListCommand.options.token);
        });

        it('says in its help how many of each it shows', () => {
            const description = ReleaseListCommand.description.replace(/\s+/g, ' ');

            assertMatches('the 20 newest Releases, with the live one marked', description);
            assertMatches('the 20 newest Activations of the build the site runs', description);
        });

        it('has help that works outside a project and describes the one option', async () => {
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

                const text = await run([ 'release', 'list', '--help' ]);
                const json = await run([ 'release', 'list', '--help', '--json' ]);

                assertEqual(0, text.code);
                assertMatches('Usage: kixx-dev release list [options] [directory]', text.stdout);
                assertNotMatches('Not available', text.stdout);

                const { data } = JSON.parse(json.stdout);

                assertEqual(0, json.code);
                assertEqual(true, data.available);
                assertEqual('environment', data.options.map(({ name }) => name).join(','));
            });
        });
    });

    describe('the environment and its settings', ({ it }) => {
        it('needs an environment', async () => {
            const subject = makeSubject();

            const error = await catchAsyncError(() => subject.command.run({}));

            assertEqual('UsageError', error?.code);
            assertMatches('Name the environment with --environment', error.message);
            assertEqual(0, subject.calls.length);
        });

        it('refuses the local environment, and names a deployed one', async () => {
            const subject = makeSubject();

            const error = await catchAsyncError(() => subject.command.run({ environment: 'development' }));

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

                const error = await catchAsyncError(() => subject.command.run(options));

                assertEqual('UsageError', error?.code, text);
                assertMatches(text, error.message);
                assertEqual(0, subject.calls.length, text);
            }
        });
    });

    describe('what it hands the library', ({ it }) => {
        it('makes a client for the environment\'s origin and key, and hands it on with the tooling', async () => {
            const subject = makeSubject();

            await subject.command.run({ environment: 'production' });

            assertEqual('createClient,listHistory', subject.calls.join(','));
            assertEqual(JSON.stringify([ { origin: ORIGIN, deployKey: FILE_KEY } ]), JSON.stringify(subject.clientOptions));

            const [ args ] = subject.listArgs;

            assertEqual('client,tooling,environment,deployKeySource', Object.keys(args).join(','));
            assert(args.client === subject.client, 'the client');
            assert(args.tooling === subject.tooling, 'the tooling');
            assertEqual(JSON.stringify({ name: 'production', branch: 'main', origin: ORIGIN }), JSON.stringify(args.environment));
            assertEqual('secrets-file', args.deployKeySource);
        });

        it('takes the deploy key from KIXX_DEPLOY_KEY before the secrets file', async () => {
            const subject = makeSubject({ env: { KIXX_DEPLOY_KEY: VARIABLE_KEY } });

            await subject.command.run({ environment: 'production' });

            assertEqual(VARIABLE_KEY, subject.clientOptions[0].deployKey);
            assertEqual('environment-variable', subject.listArgs[0].deployKeySource);
        });
    });

    describe('what it prints and returns', ({ it }) => {
        it('returns the history with the environment and its site origin, and prints it', async () => {
            const history = makeHistory();
            const subject = makeSubject({ history });

            const data = await subject.command.run({ environment: 'production' });

            assertEqual(JSON.stringify({ environment: 'production', origin: ORIGIN, ...history }), JSON.stringify(data));
            assertEqual(renderHistory(data), subject.text());

            assertMatches(`Live Release:   ${ RELEASE_2 }\n`, subject.text());
            assertMatches(new RegExp(`^${ RELEASE_2 } {2}\\(live\\)$`, 'm'), subject.text());
            assertMatches(new RegExp(`^${ RELEASE_1 }$`, 'm'), subject.text());
            assertMatches('Activations of build "build-1", newest first:', subject.text());
            assertNoKey(data, subject.text());
        });

        it('shows the Releases alone when the server runs no build', async () => {
            const history = makeHistory({
                runningBuildId: null,
                liveReleaseId: null,
                liveSourceRevision: null,
                releases: makeHistory().releases.map((release) => ({ ...release, live: false })),
                activations: [],
            });

            const subject = makeSubject({ history });

            const data = await subject.command.run({ environment: 'production' });

            assertEqual(null, data.runningBuildId);
            assertMatches('Running build:  none\n', subject.text());
            assertMatches('Releases, newest first:', subject.text());
            assertNotMatches('Activations', subject.text());
        });

        it('lets a refusal through untouched, and prints nothing', async () => {
            const failure = new ServerUnreachableError('Could not reach the site.');
            const subject = makeSubject({ failure, env: { KIXX_DEPLOY_KEY: VARIABLE_KEY } });

            const error = await catchAsyncError(() => subject.command.run({ environment: 'production' }));

            assert(error === failure, 'the same error');
            assertEqual('', subject.text());
            assertNoKey(error.message, String(error.stack));
        });
    });

    describe('through the runner', ({ it }) => {
        // The real runner and the real command, with the library call replaced.
        async function runInProject(argv, listHistory) {
            return await withTemporaryDirectory(async (directory) => {
                const project = await writeProjectMarker(path.join(directory, 'project'));

                await fsp.mkdir(path.join(project, '.kixx'));
                await fsp.writeFile(path.join(project, '.kixx', 'config.json'), JSON.stringify(CONFIG));
                await fsp.writeFile(path.join(project, '.kixx', 'secrets.json'), JSON.stringify(SECRETS));

                class Command extends ReleaseListCommand {
                    constructor(args) {
                        super({ ...args, env: {}, createClient: () => ({}), listHistory });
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
                    commands: { 'release list': Command },
                    groups: { release: 'Release history and emergency rollback' },
                    version: '7.0.0',
                    async loadProjectTooling() {
                        return {};
                    },
                });

                return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };
            });
        }

        it('prints the history on stdout', async () => {
            const history = makeHistory();

            const { code, stdout, stderr } = await runInProject([ 'release', 'list', '-e', 'production' ], async () => history);

            assertEqual(0, code);
            assertEqual(renderHistory({ environment: 'production', origin: ORIGIN, ...history }), stdout);
            assertEqual('', stderr);
        });

        it('puts the history in the --json envelope, and the text on stderr', async () => {
            const history = makeHistory();
            const data = { environment: 'production', origin: ORIGIN, ...history };

            const { code, stdout, stderr } = await runInProject([ 'release', 'list', '-e', 'production', '--json' ], async () => history);

            assertEqual(0, code);
            assertEqual(JSON.stringify({ ok: true, command: 'release list', data }), stdout.trimEnd());
            assertEqual(renderHistory(data), stderr);
            assertNoKey(stdout, stderr);
        });

        it('exits 2 for the local environment, before anything is asked of a server', async () => {
            const { code, stdout } = await runInProject([ 'release', 'list', '-e', 'development', '--json' ], async () => {
                throw new Error('the history was read');
            });

            const envelope = JSON.parse(stdout);

            assertEqual(2, code);
            assertEqual('UsageError', envelope.error.code);
            assertMatches('"development" is the local environment', envelope.error.message);
        });

        it('takes no --limit option', async () => {
            const { code, stdout } = await runInProject([ 'release', 'list', '-e', 'production', '--limit', '5', '--json' ], async () => {
                throw new Error('the history was read');
            });

            const envelope = JSON.parse(stdout);

            assertEqual(2, code);
            assertEqual('UsageError', envelope.error.code);
            assertMatches('--limit', envelope.error.message);
        });

        it('exits 2 with the refusal\'s own code when the site can\'t be reached', async () => {
            const { code, stdout } = await runInProject([ 'release', 'list', '-e', 'production', '--json' ], async () => {
                throw new ServerUnreachableError('Could not reach the site.');
            });

            const envelope = JSON.parse(stdout);

            assertEqual(2, code);
            assertEqual('ServerUnreachableError', envelope.error.code);
        });
    });
});
