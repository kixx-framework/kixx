import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../lib/vendor/kixx-assert/mod.js';
import DeployCommand from '../../commands/deploy.js';
import commands from '../../commands/index.js';
import BundleError from '../../lib/bundler/bundle-error.js';
import CloudflareAPIClient from '../../lib/cloudflare/cloudflare-api-client.js';
import { DeployIncompleteError } from '../../lib/cloudflare/errors.js';
import { renderDeployResult } from '../../lib/cloudflare/render-deploy-result.js';
import realRunDeploy from '../../lib/cloudflare/run-deploy.js';
import { ContentCheckFailedError, formatCheckReport } from '../../lib/content/check-content.js';
import { describeError } from '../../lib/exit-codes.js';
import * as realGit from '../../lib/git/repository.js';
import PublishingAPIClient from '../../lib/publishing/publishing-api-client.js';
import runCli from '../../lib/run-cli.js';
import { runProcess } from '../../lib/run-process.js';
import captureOutput from '../helpers/capture-output.js';
import { CLOUDFLARE_CONFIG_TEXT } from '../helpers/cloudflare-project.js';
import { MANIFEST, makeDeployScenario } from '../helpers/deploy-scenario.js';
import { createGitEnvironment, runGit } from '../helpers/real-git.js';
import { withTemporaryDirectory, writeProjectMarker } from '../helpers/temporary-project.js';


const PROJECT_DIRECTORY = path.resolve('/work/project');
const ORIGIN = 'https://www.example.com';

const HEAD = 'a'.repeat(40);
const FINGERPRINT = `kxfp1:${ '1'.repeat(64) }`;

// Made up. No output, result, or message may ever hold one.
const TOKEN = 'not-a-real-cloudflare-api-token';
const DEPLOY_KEY = 'not-a-real-deploy-key';

const CONFIG = Object.freeze({ app: { environments: { production: { origin: ORIGIN } } } });
const SECRETS = Object.freeze({ app: { environments: { production: { deployKey: DEPLOY_KEY } } } });

const REAL_GIT_TIMEOUT = { timeout: 120000 };

// What runDeploy() resolves for a `code` deploy.
function makeResult(overrides) {
    return {
        environment: 'production',
        origin: ORIGIN,
        branch: 'main',
        worker: 'my-site',
        dryRun: false,
        mode: 'code',
        window: null,
        buildId: 'build-2',
        previousBuildId: 'build-1',
        sourceRevision: HEAD,
        codeFingerprint: FINGERPRINT,
        forced: false,
        forceReason: null,
        publish: {
            dryRun: false,
            intent: 'prestage',
            buildId: 'build-2',
            runningBuildId: 'build-1',
            releaseId: 'release-new',
            unchanged: false,
            objects: { total: 2, matched: 1, uploaded: 1 },
            unmatchedFiles: [],
        },
        upload: {
            versionId: 'version-2',
            deployed: true,
            readBackFailed: false,
            moduleCount: 212,
            sizeBytes: 1_572_864,
            compatibilityDate: '2026-12-01',
            plainText: [ 'BRANCH', 'BUILD_ID', 'ENVIRONMENT' ],
            durableObjects: [
                { className: 'ContentAddressableIndexStore', bindingName: 'CA_STORE_DURABLE_OBJECT', status: 'present' },
            ],
        },
        secrets: { inherited: [ 'DEPLOY_KEY_HASH' ], extra: [] },
        ...overrides,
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

// The command with the pipeline a stand-in that records in `calls`.
function makeSubject(options) {
    const { result = makeResult(), failure = null, progress = [], env = {} } = options ?? {};

    const calls = [];
    const output = captureOutput();
    const stderr = captureOutput();

    const subject = {
        calls,
        output,
        stderr,
        tooling: { name: 'the tooling' },
        git: { name: 'the git functions' },
        fileSystem: { name: 'the file system' },
        createClient: () => ({}),
        createPublishingClient: () => ({}),
        deployArgs: [],
        text: () => output.chunks.join(''),
    };

    subject.command = new DeployCommand({
        projectDirectory: PROJECT_DIRECTORY,
        config: recordReads(CONFIG, 'config', calls),
        secrets: recordReads(SECRETS, 'secrets', calls),
        secretsFilepaths: [ '/home/me/.kixx/secrets.json' ],
        tooling: subject.tooling,
        output,
        stderr,
        env,
        createClient: subject.createClient,
        createPublishingClient: subject.createPublishingClient,
        git: subject.git,
        fileSystem: subject.fileSystem,
        async runDeploy(args) {
            calls.push('runDeploy');
            subject.deployArgs.push(args);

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


describe('deploy', ({ describe }) => {

    describe('the command contract', ({ it }) => {
        it('is registered, loads the project\'s tooling, and takes six options and no arguments', () => {
            assertEqual(DeployCommand, commands.deploy);
            assertEqual(true, DeployCommand.requiresTooling);
            assertEqual('environment,build-id,dry-run,force,reason,allow-downtime', Object.keys(DeployCommand.options).join(','));
            assertEqual('e', DeployCommand.options.environment.short);
            assertEqual(undefined, DeployCommand.positionals);

            // Each value has one home: no flag for the token or the key.
            assertEqual(undefined, DeployCommand.options.token);
            assertEqual(undefined, DeployCommand.options.key);
        });

        it('has help that works outside a project and describes the six options', async () => {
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

                const text = await run([ 'deploy', '--help' ]);
                const json = await run([ 'deploy', '--help', '--json' ]);

                assertEqual(0, text.code);
                assertMatches('Usage: kixx-dev deploy [options] [directory]', text.stdout);
                assertMatches('publishes the content only and uploads nothing', text.stdout.replace(/\s+/g, ' '));
                assertNotMatches('Not available', text.stdout);

                const { data } = JSON.parse(json.stdout);

                assertEqual(0, json.code);
                assertEqual(true, data.available);
                assertEqual('environment,build-id,dry-run,force,reason,allow-downtime', data.options.map(({ name }) => name).join(','));
                assertEqual('string,string,boolean,boolean,string,boolean', data.options.map(({ type }) => type).join(','));
                assertMatches('--allow-downtime', text.stdout);
            });
        });

        it('makes real clients, and uses the real git functions and pipeline, by default', async () => {
            const seen = [];

            class Probe extends DeployCommand {
                constructor(args) {
                    super({
                        ...args,
                        async runDeploy(deployArgs) {
                            seen.push(deployArgs);
                            return makeResult();
                        },
                    });
                }
            }

            const command = new Probe({ projectDirectory: PROJECT_DIRECTORY, config: CONFIG, secrets: SECRETS, output: captureOutput() });

            await command.run({ environment: 'production' });

            const [ args ] = seen;
            const cloudflare = args.createCloudflareClient({ accountId: 'a'.repeat(32), apiToken: TOKEN });
            const publishing = args.createPublishingClient({ origin: ORIGIN, deployKey: DEPLOY_KEY });

            assert(cloudflare instanceof CloudflareAPIClient, 'a real Cloudflare client');
            assert(publishing instanceof PublishingAPIClient, 'a real Publishing API client');
            assertEqual(realGit.assertPushed, args.git.assertPushed);
            assertEqual(false, Object.hasOwn(args, 'fileSystem'));
        });
    });

    describe('--force and --reason', ({ it }) => {
        it('refuses --force without --reason, and --reason without --force, before anything runs', async () => {
            const cases = [
                [ { environment: 'production', force: true }, 'The --force option needs --reason "<why>"' ],
                [ { environment: 'production', force: true, reason: '   ' }, 'The --force option needs --reason "<why>"' ],
                [ { environment: 'production', reason: 'because' }, 'it says why a deploy overrides the check' ],
                [ { environment: 'production', force: true, reason: 'x'.repeat(2001) }, 'The server records at most 2000' ],
            ];

            for (const [ options, expected ] of cases) {
                const subject = makeSubject();
                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => subject.command.run(options));

                assertEqual('UsageError', error?.name, expected);
                assertEqual(2, describeError(error).exitCode);
                assertMatches(expected, error.message);
                assertEqual(0, subject.calls.length, 'nothing was read and nothing ran');
                assertEqual('', subject.text());
            }
        });

        it('hands the pipeline the reason, trimmed, with force', async () => {
            const subject = makeSubject();

            await subject.command.run({ environment: 'production', force: true, reason: '  the live commit was reverted  ' });

            const [ args ] = subject.deployArgs;

            assertEqual(true, args.force);
            assertEqual('the live commit was reverted', args.forceReason);
        });
    });

    describe('what it hands the pipeline', ({ it }) => {
        it('passes the project, the settings as they are, the tooling, git, the factories, and the streams', async () => {
            const subject = makeSubject({ env: { CLOUDFLARE_API_TOKEN: TOKEN } });

            await subject.command.run({ environment: 'production' });

            const [ args ] = subject.deployArgs;

            assertEqual(1, subject.deployArgs.length);
            assertEqual(PROJECT_DIRECTORY, args.projectDirectory);
            assertEqual('production', args.environment);
            assertEqual(false, args.dryRun);
            assertEqual(false, args.force);
            assertEqual(false, Object.hasOwn(args, 'forceReason'));
            assertEqual(false, Object.hasOwn(args, 'buildId'));
            assertEqual(subject.tooling, args.tooling);
            assertEqual(subject.git, args.git);
            assertEqual(subject.fileSystem, args.fileSystem);
            assertEqual(subject.createClient, args.createCloudflareClient);
            assertEqual(subject.createPublishingClient, args.createPublishingClient);
            assertEqual(subject.stderr, args.stderr);
            assertEqual(TOKEN, args.env.CLOUDFLARE_API_TOKEN);
            assertEqual('/home/me/.kixx/secrets.json', args.secretsFilepaths.join(','));

            // The pipeline resolves the environment, the origin, and the
            // deploy key: the command reads no setting itself.
            assertEqual('runDeploy', subject.calls.join(','));
            assertEqual(ORIGIN, args.config.app.environments.production.origin);
            assertEqual(DEPLOY_KEY, args.secrets.app.environments.production.deployKey);
        });

        it('passes --dry-run and --build-id, and leaves the build id\'s check to the pipeline', async () => {
            const subject = makeSubject();

            await subject.command.run({ 'environment': 'staging', 'dry-run': true, 'build-id': '.not-checked-here' });

            const [ args ] = subject.deployArgs;

            assertEqual('staging', args.environment);
            assertEqual(true, args.dryRun);
            assertEqual('.not-checked-here', args.buildId);
            assertEqual(false, args.allowDowntime);
        });

        it('passes --allow-downtime, and only when it is given', async () => {
            const subject = makeSubject();

            await subject.command.run({ 'environment': 'production', 'allow-downtime': true });
            await subject.command.run({ environment: 'production' });

            assertEqual(true, subject.deployArgs[0].allowDowntime);
            assertEqual(false, subject.deployArgs[1].allowDowntime);
        });

        it('passes a missing environment on, for the pipeline to refuse', async () => {
            const subject = makeSubject();

            await subject.command.run({});

            assertEqual(undefined, subject.deployArgs[0].environment);
        });
    });

    describe('what it prints', ({ it }) => {
        it('prints each progress line as its phase starts, wrapped, then a blank line and the summary', async () => {
            const long = `Bundling ${ 'the Worker '.repeat(12).trim() }.`;
            const subject = makeSubject({ progress: [ 'Checking the git repository.', long ] });

            const data = await subject.command.run({ environment: 'production' });
            const lines = subject.text().split('\n');

            assertEqual('Checking the git repository.', lines[0]);
            assert(lines.every((line) => line.length <= 80), 'a line is longer than 80 characters');
            assert(subject.text().endsWith(`\n\n${ renderDeployResult(makeResult()) }`), 'ends with the summary');
            assertEqual(JSON.stringify(makeResult()), JSON.stringify(data));
        });

        it('prints the summary of each mode, and of a dry run', async () => {
            const results = [
                makeResult(),
                makeResult({ mode: 'content', buildId: 'build-1', upload: null }),
                makeResult({ mode: 'code-first', window: 'first-deploy', previousBuildId: null }),
                makeResult({ dryRun: true, mode: 'code-first', window: 'first-deploy', previousBuildId: null, publish: null }),
            ];

            for (const result of results) {
                const subject = makeSubject({ result });

                // eslint-disable-next-line no-await-in-loop
                const data = await subject.command.run({ environment: 'production' });

                assertEqual(`\n${ renderDeployResult(result) }`, subject.text(), result.mode);
                assert(data === result, 'the pipeline\'s result, unchanged');
            }
        });

        it('never prints or returns the token or the deploy key', async () => {
            const subject = makeSubject({ env: { CLOUDFLARE_API_TOKEN: TOKEN, KIXX_DEPLOY_KEY: DEPLOY_KEY } });

            const data = await subject.command.run({ environment: 'production' });
            const said = `${ subject.text() }${ subject.stderr.chunks.join('') }${ JSON.stringify(data) }`;

            assertNotMatches(TOKEN, said);
            assertNotMatches(DEPLOY_KEY, said);
        });
    });

    describe('when the pipeline refuses', ({ it }) => {
        it('lets a refusal through untouched, and prints no summary', async () => {
            const failure = new DeployIncompleteError('The code is live, but its content is not.', {
                data: { buildId: 'build-2', versionId: 'version-2', stage: 'publishing' },
            });

            const subject = makeSubject({ failure, progress: [ 'Bundling the Worker.' ] });
            const error = await catchAsyncError(() => subject.command.run({ environment: 'production' }));

            assert(error === failure, 'the same error');
            assertEqual(24, describeError(error).exitCode);
            assertEqual('Bundling the Worker.\n', subject.text());
        });

        it('prints the report check prints for content problems, then throws the same error', async () => {
            const problem = { code: 'template-syntax-error', filepath: 'pages/blog/page.html', message: 'Failed to close block', page: '/blog' };

            const report = {
                problemCount: 1,
                problems: [ problem ],
                pages: [ { pathname: '/blog', problems: [ problem ] } ],
                unmatchedFiles: [],
            };

            const failure = new ContentCheckFailedError(report);
            const subject = makeSubject({ failure, progress: [ 'Compiling the content.' ] });
            const error = await catchAsyncError(() => subject.command.run({ environment: 'production' }));

            assert(error === failure, 'the same error');
            assertEqual(10, describeError(error).exitCode);
            assertEqual(`Compiling the content.\n\n${ formatCheckReport(report).join('\n') }\n`, subject.text());
            assertMatches('pages/blog/page.html', subject.text());
        });

        it('prints each bundle diagnostic on a line of its own, then throws the same error', async () => {
            const failure = new BundleError([
                { importer: './app/app.js', specifier: './missing.js', line: 3, column: 0, message: 'Module not found' },
                { importer: null, specifier: null, line: 1, column: 0, message: 'The entry module does not exist' },
            ]);

            const subject = makeSubject({ failure, progress: [ 'Bundling the Worker.' ] });
            const error = await catchAsyncError(() => subject.command.run({ environment: 'production' }));

            assert(error === failure, 'the same error');
            assertEqual(23, describeError(error).exitCode);
            assertEqual(
                [
                    'Bundling the Worker.',
                    '',
                    'The Worker\'s modules can\'t be bundled (2 problems):',
                    '  ./app/app.js:3:0 import "./missing.js": Module not found',
                    '  entry:1:0: The entry module does not exist',
                    '',
                ].join('\n'),
                subject.text(),
            );
        });
    });

    describe('through the runner', ({ it }) => {
        // The real runner and the real command, with the pipeline replaced.
        async function runInProject(argv, runDeploy) {
            return await withTemporaryDirectory(async (directory) => {
                const project = await writeProjectMarker(path.join(directory, 'project'));

                await fsp.mkdir(path.join(project, '.kixx'));
                await fsp.writeFile(path.join(project, '.kixx', 'config.json'), JSON.stringify(CONFIG));
                await fsp.writeFile(path.join(project, '.kixx', 'secrets.json'), JSON.stringify(SECRETS));

                class Command extends DeployCommand {
                    constructor(args) {
                        super({ ...args, env: {}, runDeploy });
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
                    commands: { deploy: Command },
                    groups: {},
                    version: '7.0.0',
                    async loadProjectTooling() {
                        return {};
                    },
                });

                return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };
            });
        }

        it('puts the pipeline\'s result in the --json envelope as data, and the text on stderr', async () => {
            const result = makeResult();

            const { code, stdout, stderr } = await runInProject([ 'deploy', '-e', 'production', '--json' ], async (args) => {
                args.onProgress('Bundling the Worker.');
                return result;
            });

            assertEqual(0, code);
            assertEqual(JSON.stringify({ ok: true, command: 'deploy', data: result }), stdout.trimEnd());
            assertEqual(`Bundling the Worker.\n\n${ renderDeployResult(result) }`, stderr);
            assertNotMatches(DEPLOY_KEY, `${ stdout }${ stderr }`);
        });

        it('hands the pipeline the settings the runner read, and where the secrets came from', async () => {
            let seen;

            await runInProject([ 'deploy', '-e', 'production', '--dry-run', '--json' ], async (args) => {
                seen = args;
                return makeResult({ dryRun: true });
            });

            assertEqual(ORIGIN, seen.config.app.environments.production.origin);
            assertEqual(DEPLOY_KEY, seen.secrets.app.environments.production.deployKey);
            assertEqual(true, seen.dryRun);
            assert(seen.secretsFilepaths.some((filepath) => filepath.endsWith(path.join('.kixx', 'secrets.json'))), 'the secrets files');
        });

        it('puts a bundle failure\'s diagnostics at the envelope\'s data, with exit 23', async () => {
            const { code, stdout, stderr } = await runInProject([ 'deploy', '-e', 'production', '--json' ], async () => {
                throw new BundleError([
                    { importer: './app/app.js', specifier: './missing.js', line: 3, column: 0, message: 'Module not found' },
                ]);
            });

            const envelope = JSON.parse(stdout);

            assertEqual(23, code);
            assertEqual(false, envelope.ok);
            assertEqual('BundleFailed', envelope.error.code);
            assertEqual(23, envelope.error.exitCode);
            assertEqual(undefined, envelope.error.data);
            assertEqual('./missing.js', envelope.data.diagnostics[0].specifier);
            assertMatches('  ./app/app.js:3:0 import "./missing.js": Module not found', stderr);
        });

        it('puts an incomplete deploy\'s data in the envelope, with exit 24', async () => {
            const data = { buildId: 'build-2', versionId: 'version-2', stage: 'waiting' };

            const { code, stdout } = await runInProject([ 'deploy', '-e', 'production', '--json' ], async () => {
                throw new DeployIncompleteError('The code is live, but its content is not.', { data });
            });

            const envelope = JSON.parse(stdout);

            assertEqual(24, code);
            assertEqual('DeployIncomplete', envelope.error.code);
            assertEqual(JSON.stringify(data), JSON.stringify(envelope.data));
        });

        it('exits 2 for a bad option before the pipeline runs', async () => {
            const { code, stdout } = await runInProject([ 'deploy', '--force', '--json' ], async () => {
                throw new Error('the pipeline ran');
            });

            const envelope = JSON.parse(stdout);

            assertEqual(2, code);
            assertEqual('UsageError', envelope.error.code);
            assertMatches('--reason', envelope.error.message);
        });
    });

    // The real command line, the real pipeline, the real bundler, and the
    // real git binary, in a project built under a temporary directory.
    // Cloudflare and the site are the fakes; the project's own Kixx is the
    // stand-in the pipeline's tests use.
    describe('end to end, in a git repository', ({ it }) => {
        it('makes a first deploy, then a code deploy that stages the content before the upload', async () => {
            await withTemporaryDirectory(async (directory) => {
                const scenario = makeDeployScenario({ worker: 'placeholder', builds: {} });
                const project = await writeProjectMarker(path.join(directory, 'project'));
                const remote = path.join(directory, 'origin.git');
                const env = await createGitEnvironment(directory);
                const git = (args, cwd = project) => runGit(args, cwd, env);

                const files = {
                    '.gitignore': '.kixx/secrets.json\ncloudflare-config.generated.js\n',
                    '.kixx/config.json': JSON.stringify(CONFIG),
                    'cloudflare-config.jsonc': CLOUDFLARE_CONFIG_TEXT
                        .replace('replace-with-key-value-namespace-id', 'kv-key-value-id')
                        .replace('replace-with-content-namespace-id', 'kv-content-id'),
                    'example.env.secrets': MANIFEST,
                    'cloudflare-server.js': 'import { app } from \'./app/app.js\';\n\nexport default { app };\n',
                    'app/app.js': 'export const app = 1;\n',
                    'pages/page.html': '<p>A page</p>\n',
                    'static-assets/site.css': 'p { margin: 0; }\n',
                };

                for (const [ name, text ] of Object.entries(files)) {
                    // eslint-disable-next-line no-await-in-loop
                    await fsp.mkdir(path.dirname(path.join(project, name)), { recursive: true });
                    // eslint-disable-next-line no-await-in-loop
                    await fsp.writeFile(path.join(project, name), text);
                }

                await git([ 'init', '--quiet', '--bare', '--initial-branch=main', remote ], directory);
                await git([ 'init', '--quiet', '--initial-branch=main' ]);
                await git([ 'add', '-A' ]);
                await git([ 'commit', '--quiet', '-m', 'Add the project' ]);
                await git([ 'remote', 'add', 'origin', pathToFileURL(remote).href ]);
                await git([ 'push', '--quiet', 'origin', 'main' ]);

                const runInTestEnvironment = (call) => runProcess({ ...call, env: call.env ?? env });

                const gitFunctions = Object.fromEntries(Object.entries(realGit)
                    .filter(([ , fn ]) => typeof fn === 'function')
                    .map(([ name, fn ]) => [ name, (args) => fn({ ...args, env, runProcess: runInTestEnvironment }) ]));

                // The stand-in fingerprints every commit alike. This one
                // changes when the test says the code did.
                let fingerprint = FINGERPRINT;

                const tooling = {
                    ...scenario.args.tooling,
                    tooling: { ...scenario.args.tooling.tooling, computeCodeFingerprint: async () => fingerprint },
                };

                class Command extends DeployCommand {
                    constructor(args) {
                        super({
                            ...args,
                            env: { CLOUDFLARE_API_TOKEN: TOKEN, KIXX_DEPLOY_KEY: DEPLOY_KEY },
                            createClient: () => scenario.account,
                            createPublishingClient: () => scenario.site.createClient(),
                            git: gitFunctions,
                            // The real pipeline, without the real seconds
                            // between two asks for the new build.
                            runDeploy: (deployArgs) => realRunDeploy({ ...deployArgs, wait: async () => {} }),
                        });
                    }
                }

                const deploy = async () => {
                    const stdout = captureOutput();
                    const stderr = captureOutput();

                    const code = await runCli({
                        argv: [ 'deploy', '-e', 'production', '--json' ],
                        cwd: project,
                        homeDirectory: path.join(directory, 'home'),
                        stdout,
                        stderr,
                        commands: { deploy: Command },
                        groups: {},
                        version: '7.0.0',
                        loadProjectTooling: async () => tooling,
                    });

                    return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };
                };

                // 1. The first deploy: the code, then the content.
                const firstHead = await git([ 'rev-parse', 'HEAD' ]);
                const first = await deploy();
                const firstData = JSON.parse(first.stdout).data;

                assertEqual(0, first.code, first.stderr);
                assertEqual('code-first', firstData.mode);
                assertEqual('first-deploy', firstData.window);
                assertEqual(null, firstData.previousBuildId);
                assertEqual(firstHead, firstData.sourceRevision);
                assertEqual(2, firstData.upload.moduleCount);
                assertMatches(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z-/, firstData.buildId);
                assertMatches('This is the environment\'s first deploy.', first.stderr);
                assertMatches('Deployed code, then content, as build', first.stderr);

                assertEqual(firstData.buildId, scenario.servedVersion().bindings.find(({ name }) => name === 'BUILD_ID').text);
                assertEqual(firstHead, scenario.site.state.builds.get(firstData.buildId).liveSourceRevision);

                const firstWrites = scenario.writes();

                assertEqual('cf.uploadScript', firstWrites[0]);
                assert(firstWrites.length > 1, 'the content was published after the upload');

                // What was bundled is in the project, and git ignores it.
                const generated = await fsp.readFile(path.join(project, 'cloudflare-config.generated.js'), 'utf8');

                assertMatches('my-site', generated);
                assertEqual('', await git([ 'status', '--porcelain' ]));

                // 2. A commit that changes code: the content, then the code.
                await fsp.writeFile(path.join(project, 'app', 'app.js'), 'export const app = 2;\n');
                await git([ 'commit', '--quiet', '-am', 'Change the app' ]);
                await git([ 'push', '--quiet', 'origin', 'main' ]);

                fingerprint = `kxfp1:${ '2'.repeat(64) }`;

                const secondHead = await git([ 'rev-parse', 'HEAD' ]);
                const before = scenario.writes().length;
                const second = await deploy();
                const secondData = JSON.parse(second.stdout).data;

                assertEqual(0, second.code, second.stderr);
                assertEqual('code', secondData.mode);
                assertEqual(null, secondData.window);
                assertEqual(firstData.buildId, secondData.previousBuildId);
                assertEqual(secondHead, secondData.sourceRevision);
                assert(secondData.buildId !== firstData.buildId, 'a new build id');
                assertMatches('Deployed code and content, as build', second.stderr);

                const secondWrites = scenario.writes().slice(before);

                assertEqual('cf.uploadScript', secondWrites.at(-1));
                assert(secondWrites.length > 1, 'the content was staged before the upload');
                assertEqual(1, secondWrites.filter((event) => event === 'cf.uploadScript').length);

                assertEqual(secondData.buildId, scenario.servedVersion().bindings.find(({ name }) => name === 'BUILD_ID').text);
                assertEqual(secondHead, scenario.site.state.builds.get(secondData.buildId).liveSourceRevision);

                // The uploaded code is the commit's.
                assertMatches('export const app = 2;', JSON.stringify(scenario.account.callsTo('uploadScript').at(-1)));

                for (const said of [ first.stdout, first.stderr, second.stdout, second.stderr, generated ]) {
                    assertNotMatches(TOKEN, said);
                    assertNotMatches(DEPLOY_KEY, said);
                }
            });
        }, REAL_GIT_TIMEOUT);
    });
});
