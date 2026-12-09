import { execFile, spawn as realSpawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';

import {
    createGitEnvironment,
    deployTestApp,
    USAGE,
} from '../../../test-app/lib/deploy-test-app.js';
import { createFakeSpawn } from './process-fakes.js';


const execFileAsync = promisify(execFile);

// Sentinels. Nothing accepts them, and none may be printed or be an argument.
const API_TOKEN = `suite-token-${ crypto.randomUUID() }`;
const DEPLOY_KEY = `kxdk_${ 'ab'.repeat(32) }`;
const OWN_TOKEN = `developers-own-token-${ crypto.randomUUID() }`;
const OWN_DEPLOY_KEY = `kxdk_${ 'cd'.repeat(32) }`;

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';

const NODE = { command: '/made-up/bin/node', args: [] };
const DENO = { command: '/made-up/bin/deno', args: [ 'run', '-A' ] };

const KIXX_DEV = path.join(path.sep, 'made-up', 'devkit', 'kixx-dev.js');
const SITE_URL = 'https://kixx-test-app.example.workers.dev/';

// Real git, several times a run.
const TIMEOUT = 20000;

const defer = globalThis.setImmediate ?? ((fn) => setTimeout(fn, 0));

const FILE_SYSTEM = {
    exists: (file) => fsp.access(file).then(() => true, () => false),
    readDirectory: (directory) => fsp.readdir(directory),
    makeDirectory: (directory) => fsp.mkdir(directory, { recursive: true }),
    remove: (file) => fsp.rm(file, { recursive: true, force: true }),
    copyDirectory: (source, destination) => fsp.cp(source, destination, { recursive: true }),
    readFile: (file) => fsp.readFile(file, 'utf8'),
    writeFile: (file, text) => fsp.writeFile(file, text),
};

// A file system that must not be touched.
const NO_FILE_SYSTEM = Object.fromEntries(Object.keys(FILE_SYSTEM).map((name) => {
    return [ name, () => {
        throw new Error(`fileSystem.${ name }() was called`);
    } ];
}));


/**
 * A `spawn` that starts git, and nothing else, for real. Any other command
 * gets a fake child that `onOther(call)` scripts, or that exits with 0: the
 * real `kixx-dev` is never started. `spawn.calls` holds every call, and
 * `spawn.others` the ones that were not git.
 */
function createGitOnlySpawn(onOther) {
    const fake = createFakeSpawn((call) => {
        if (onOther) {
            onOther(call);
        } else {
            defer(() => call.child.exit(0));
        }
    });

    function spawn(command, args, options) {
        spawn.calls.push({ command, args, options });

        if (command === 'git') {
            return realSpawn(command, args, options);
        }

        return fake(command, args, options);
    }

    spawn.calls = [];
    spawn.others = fake.calls;

    return spawn;
}

// A `spawn` that starts nothing: git exits with the code given.
function createNoProcessSpawn(gitExitCode) {
    const spawn = createFakeSpawn((call) => {
        defer(() => {
            if (call.command === 'git' && gitExitCode !== 0) {
                call.child.write('stderr', 'fatal: made-up failure\n');
            }

            call.child.exit(call.command === 'git' ? gitExitCode : 0);
        });
    });

    return spawn;
}


describe('test-app/lib/deploy-test-app.js', ({ before, after, describe }) => {
    let root;
    let env;
    let sourceDirectory;
    let sourceRevision;

    before(async () => {
        root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-deploy-test-app-'));

        const globalConfig = path.join(root, 'gitconfig');

        await fsp.writeFile(globalConfig, '');

        // Git never reads the user's or the system's configuration, and
        // nothing of the developer's own git environment gets in.
        env = Object.fromEntries(Object.entries(process.env).filter(([ name ]) => {
            return !name.startsWith('GIT_') && !name.startsWith('INTEGRATION_TESTS_');
        }));

        Object.assign(env, {
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: globalConfig,
            HOME: root,
            INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN: API_TOKEN,
            INTEGRATION_TESTS_DEPLOY_KEY: DEPLOY_KEY,
            INTEGRATION_TESTS_BASE_URL: 'https://another.example/',
            CLOUDFLARE_API_TOKEN: OWN_TOKEN,
            KIXX_DEPLOY_KEY: OWN_DEPLOY_KEY,
            GIT_DIR: path.join(root, 'not-a-repository'),
        });

        // Stands in for the Kixx repository, whose commit the message names.
        sourceDirectory = path.join(root, 'source');

        await fsp.mkdir(sourceDirectory);
        await gitIn(sourceDirectory, [ 'init', '--quiet', '--initial-branch=main' ]);
        await gitIn(sourceDirectory, [ '-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '--quiet', '--allow-empty', '-m', 'Source' ]);

        sourceRevision = await gitIn(sourceDirectory, [ 'rev-parse', '--short', 'HEAD' ]);
    }, { timeout: TIMEOUT });

    after(async () => {
        if (root) {
            await fsp.rm(root, { recursive: true, force: true });
        }
    });

    // Runs git for the test's own checks, in the test's isolated environment.
    async function gitIn(directory, args) {
        const { GIT_DIR: _ignored, ...gitEnv } = env;
        const { stdout } = await execFileAsync('git', args, { cwd: directory, env: { ...gitEnv, GIT_CEILING_DIRECTORIES: root } });

        return stdout.trim();
    }

    // A made-up build, and an empty place for the kept repository.
    async function makeProject(name, { marker = true } = {}) {
        const buildDirectory = path.join(root, name, 'build');
        const deployedDirectory = path.join(root, name, 'deployed');

        await fsp.mkdir(path.join(buildDirectory, '.kixx'), { recursive: true });
        await fsp.mkdir(path.join(buildDirectory, 'pages'));

        if (marker) {
            await fsp.writeFile(path.join(buildDirectory, '.kixx-assembled'), 'made by a test\n');
        }

        await fsp.writeFile(path.join(buildDirectory, '.gitignore'), '.kixx/*\n!.kixx/config.json\ncloudflare-config.generated.js\n');
        await fsp.writeFile(path.join(buildDirectory, '.kixx', 'config.json'), JSON.stringify({ app: { environments: { production: { branch: 'main' } } } }));
        await fsp.writeFile(path.join(buildDirectory, 'virtual-hosts.js'), 'export default [];\n');
        await fsp.writeFile(path.join(buildDirectory, 'pages', 'page.html'), '<p>one</p>\n');

        return {
            buildDirectory,
            deployedDirectory,
            workingDirectory: path.join(deployedDirectory, 'cloudflare'),
            bareDirectory: path.join(deployedDirectory, 'cloudflare-origin.git'),
        };
    }

    async function run(project, overrides = {}) {
        const printed = [];
        const spawn = overrides.spawn ?? createGitOnlySpawn(overrides.onKixxDev);

        const exitCode = await deployTestApp({
            argv: overrides.argv ?? [],
            env: overrides.env ?? env,
            runtime: overrides.runtime ?? NODE,
            spawn,
            fileSystem: overrides.fileSystem ?? FILE_SYSTEM,
            print: (line) => printed.push(line),
            buildDirectory: project.buildDirectory,
            deployedDirectory: project.deployedDirectory,
            sourceDirectory,
            kixxDevFile: KIXX_DEV,
            siteUrl: SITE_URL,
        });

        return { exitCode, printed, spawn, output: printed.join('\n') };
    }

    function assertShowsNoSecret(result) {
        const commandLines = JSON.stringify(result.spawn.calls.map(({ command, args }) => [ command, args ]));

        for (const secret of [ API_TOKEN, DEPLOY_KEY, OWN_TOKEN, OWN_DEPLOY_KEY ]) {
            assertFalsy(result.output.includes(secret), 'a secret was printed');
            assertFalsy(commandLines.includes(secret), 'a secret was passed as an argument');
        }
    }

    describe('the first run', ({ before, it }) => {
        let project;
        let result;
        let call;

        before(async () => {
            project = await makeProject('first');

            result = await run(project, {
                argv: [ '--dry-run', '--json' ],
                onKixxDev(spawned) {
                    defer(() => spawned.child.exit(7));
                },
            });

            [ call ] = result.spawn.others;
        }, { timeout: TIMEOUT });

        it('exits with kixx-dev\'s code', () => {
            assertEqual(7, result.exitCode);
        });

        it('makes the working repository and its bare origin, on main', async () => {
            assertEqual('main', await gitIn(project.workingDirectory, [ 'symbolic-ref', '--short', 'HEAD' ]));
            assertEqual('true', await gitIn(project.bareDirectory, [ 'rev-parse', '--is-bare-repository' ]));
            assertEqual('../cloudflare-origin.git', await gitIn(project.workingDirectory, [ 'config', '--get', 'remote.origin.url' ]));
        });

        it('commits the build as the test app, naming the Kixx commit', async () => {
            assertEqual('1', await gitIn(project.workingDirectory, [ 'rev-list', '--count', 'HEAD' ]));
            assertEqual(
                `kixx-test-app <test-app@localhost> Test app build from kixx ${ sourceRevision }`,
                await gitIn(project.workingDirectory, [ 'log', '-1', '--format=%an <%ae> %s' ]),
            );
            assertEqual('', await gitIn(project.workingDirectory, [ 'status', '--porcelain' ]));
        });

        it('records the site origin in the committed settings', async () => {
            const settings = JSON.parse(await gitIn(project.workingDirectory, [ 'show', 'HEAD:.kixx/config.json' ]));

            assertEqual('https://kixx-test-app.example.workers.dev', settings.app.environments.production.origin);
            assertEqual('main', settings.app.environments.production.branch);
        });

        it('pushes the commit to origin\'s main', async () => {
            const head = await gitIn(project.workingDirectory, [ 'rev-parse', 'HEAD' ]);

            assertEqual(head, await gitIn(project.bareDirectory, [ 'rev-parse', 'refs/heads/main' ]));
            assertEqual(head, await gitIn(project.workingDirectory, [ 'rev-parse', 'refs/remotes/origin/main' ]));
        });

        it('leaves the build as it was', async () => {
            assertEqual(
                JSON.stringify({ app: { environments: { production: { branch: 'main' } } } }),
                await fsp.readFile(path.join(project.buildDirectory, '.kixx', 'config.json'), 'utf8'),
            );
        });

        it('runs kixx-dev deploy once, for production, in the kept repository, with its own arguments', () => {
            assertEqual(1, result.spawn.others.length);
            assertEqual(NODE.command, call.command);
            assertEqual(
                JSON.stringify([ KIXX_DEV, 'deploy', '-e', 'production', '--dry-run', '--json', project.workingDirectory ]),
                JSON.stringify(call.args),
            );
            assertEqual(project.workingDirectory, call.options.cwd);
            assertEqual('inherit', call.options.stdio);
        });

        it('gives kixx-dev the suite\'s token and deploy key in its environment, and not the developer\'s own', () => {
            const childEnv = call.options.env;

            assertEqual(API_TOKEN, childEnv.CLOUDFLARE_API_TOKEN);
            assertEqual(DEPLOY_KEY, childEnv.KIXX_DEPLOY_KEY);
            assertEqual(undefined, childEnv.CLOUDFLARE_ACCOUNT_ID);
            assertEqual(undefined, childEnv.GIT_DIR);
            assertEqual(env.PATH, childEnv.PATH);
            assertEqual('[]', JSON.stringify(Object.keys(childEnv).filter((name) => name.startsWith('INTEGRATION_TESTS_'))));
        });

        it('gives git neither secret', () => {
            const gitCalls = result.spawn.calls.filter(({ command }) => command === 'git');

            assert(gitCalls.length > 5, 'expected git to have run');

            for (const { options } of gitCalls) {
                const values = Object.values(options.env);

                for (const secret of [ API_TOKEN, DEPLOY_KEY, OWN_TOKEN, OWN_DEPLOY_KEY ]) {
                    assertFalsy(values.includes(secret), 'git was given a secret');
                }

                assertEqual(undefined, options.env.GIT_DIR);
            }
        });

        it('prints the kept repository and the commit, and no secret', async () => {
            assertMatches(`The kept repository: ${ project.workingDirectory }`, result.output);
            assertMatches(`Deploying commit ${ await gitIn(project.workingDirectory, [ 'rev-parse', 'HEAD' ]) } (a new commit)`, result.output);
            assertShowsNoSecret(result);
        });
    });

    describe('later runs', ({ before, it }) => {
        let project;
        let first;
        let unchanged;
        let changed;
        const commits = {};

        before(async () => {
            project = await makeProject('later');

            first = await run(project);
            commits.first = await gitIn(project.workingDirectory, [ 'rev-parse', 'HEAD' ]);

            // What kixx-dev leaves in the kept repository: git-ignored files.
            await fsp.writeFile(path.join(project.workingDirectory, '.kixx', 'secrets.json'), '{}');
            await fsp.writeFile(path.join(project.workingDirectory, 'cloudflare-config.generated.js'), '// generated\n');

            unchanged = await run(project);
            commits.unchanged = await gitIn(project.workingDirectory, [ 'rev-parse', 'HEAD' ]);

            await fsp.writeFile(path.join(project.buildDirectory, 'pages', 'page.html'), '<p>two</p>\n');
            await fsp.rm(path.join(project.buildDirectory, 'virtual-hosts.js'));
            await fsp.writeFile(path.join(project.buildDirectory, 'added.js'), 'export default 1;\n');

            changed = await run(project, { runtime: DENO, env: { ...env, INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID } });
            commits.changed = await gitIn(project.workingDirectory, [ 'rev-parse', 'HEAD' ]);
        }, { timeout: TIMEOUT });

        it('makes the kept repository once', () => {
            assertMatches('Made the kept repository', first.output);
            assertFalsy(unchanged.output.includes('Made the kept repository'));
            assertFalsy(changed.output.includes('Made the kept repository'));
        });

        it('makes no commit for an unchanged build, and still deploys', () => {
            assertEqual(commits.first, commits.unchanged);
            assertEqual(0, unchanged.exitCode);
            assertEqual(1, unchanged.spawn.others.length);
            assertMatches(`Deploying commit ${ commits.first } (the build has not changed since the last run)`, unchanged.output);
        });

        it('commits a changed build on top of the previous commit, and pushes it', async () => {
            assertEqual(commits.first, await gitIn(project.workingDirectory, [ 'rev-parse', 'HEAD^' ]));
            assertEqual('2', await gitIn(project.workingDirectory, [ 'rev-list', '--count', 'HEAD' ]));
            assertEqual(commits.changed, await gitIn(project.bareDirectory, [ 'rev-parse', 'refs/heads/main' ]));
        });

        it('makes the tree the build: edits, removals, and additions', async () => {
            assertEqual('<p>two</p>', await gitIn(project.workingDirectory, [ 'show', 'HEAD:pages/page.html' ]));

            const files = (await gitIn(project.workingDirectory, [ 'ls-tree', '-r', '--name-only', 'HEAD' ])).split('\n');

            assertEqual(
                JSON.stringify([ '.gitignore', '.kixx-assembled', '.kixx/config.json', 'added.js', 'pages/page.html' ]),
                JSON.stringify(files),
            );
        });

        it('doesn\'t keep the git-ignored files of the run before', async () => {
            assertEqual(false, await FILE_SYSTEM.exists(path.join(project.workingDirectory, '.kixx', 'secrets.json')));
            assertEqual(false, await FILE_SYSTEM.exists(path.join(project.workingDirectory, 'cloudflare-config.generated.js')));
        });

        it('runs kixx-dev on the runtime it is given, and passes the account id when one is set', () => {
            const [ call ] = changed.spawn.others;

            assertEqual(DENO.command, call.command);
            assertEqual(
                JSON.stringify([ 'run', '-A', KIXX_DEV, 'deploy', '-e', 'production', project.workingDirectory ]),
                JSON.stringify(call.args),
            );
            assertEqual(ACCOUNT_ID, call.options.env.CLOUDFLARE_ACCOUNT_ID);
        });

        it('prints no secret', () => {
            assertShowsNoSecret(first);
            assertShowsNoSecret(unchanged);
            assertShowsNoSecret(changed);
        });
    });

    describe('what it refuses, before it runs git or kixx-dev', ({ it }) => {
        it('a missing token: names the variable', async () => {
            const { INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN: _token, ...withoutToken } = env;
            const result = await run(await makeProject('no-token'), { env: withoutToken, fileSystem: NO_FILE_SYSTEM });

            assertEqual(1, result.exitCode);
            assertEqual(0, result.spawn.calls.length);
            assertMatches('Missing in the environment: INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN. Set it', result.output);
            assertShowsNoSecret(result);
        });

        it('a missing deploy key, and both: names each', async () => {
            const { INTEGRATION_TESTS_DEPLOY_KEY: _key, ...withoutKey } = env;
            const { INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN: _token, ...withNeither } = withoutKey;

            const one = await run(await makeProject('no-key'), { env: withoutKey, fileSystem: NO_FILE_SYSTEM });
            const both = await run(await makeProject('no-both'), { env: { ...withNeither, INTEGRATION_TESTS_DEPLOY_KEY: '' }, fileSystem: NO_FILE_SYSTEM });

            assertEqual(1, one.exitCode);
            assertEqual(0, one.spawn.calls.length);
            assertMatches('Missing in the environment: INTEGRATION_TESTS_DEPLOY_KEY. Set it', one.output);

            assertEqual(1, both.exitCode);
            assertEqual(0, both.spawn.calls.length);
            assertMatches('INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN and INTEGRATION_TESTS_DEPLOY_KEY. Set them', both.output);
            assertShowsNoSecret(one);
        });

        it('no built test app: says how to build one', async () => {
            const project = await makeProject('no-build', { marker: false });
            const result = await run(project);

            assertEqual(1, result.exitCode);
            assertEqual(0, result.spawn.calls.length);
            assertMatches('node tools/build-test-app.js', result.output);
            assertEqual(false, await FILE_SYSTEM.exists(project.deployedDirectory));
        });

        it('an environment option: this script chooses it', async () => {
            for (const argv of [ [ '-e', 'staging' ], [ '--environment', 'staging' ], [ '--environment=staging' ] ]) {
                // eslint-disable-next-line no-await-in-loop
                const result = await run(await makeProject(`env-${ argv.length }-${ argv[0].length }`), { argv, fileSystem: NO_FILE_SYSTEM });

                assertEqual(1, result.exitCode);
                assertEqual(0, result.spawn.calls.length);
                assertMatches('leave', result.output);
            }
        });

        it('--help: prints the usage, reads nothing, and starts nothing', async () => {
            const result = await run(await makeProject('help'), { argv: [ '--dry-run', '--help' ], env: {}, fileSystem: NO_FILE_SYSTEM });

            assertEqual(0, result.exitCode);
            assertEqual(0, result.spawn.calls.length);
            assertEqual(USAGE, result.printed[0]);
        });
    });

    describe('a kept repository that is not whole', ({ it }) => {
        it('only the working repository: says which to delete, and doesn\'t deploy', async () => {
            const project = await makeProject('half-working');

            await fsp.mkdir(project.workingDirectory, { recursive: true });

            const result = await run(project);

            assertEqual(1, result.exitCode);
            assertEqual(0, result.spawn.calls.length);
            assertMatches(`Delete ${ project.workingDirectory }, then run this again`, result.output);
        }, { timeout: TIMEOUT });

        it('only the bare origin: says which to delete, and doesn\'t deploy', async () => {
            const project = await makeProject('half-bare');

            await fsp.mkdir(project.bareDirectory, { recursive: true });

            const result = await run(project);

            assertEqual(1, result.exitCode);
            assertEqual(0, result.spawn.calls.length);
            assertMatches(`Delete ${ project.bareDirectory }, then run this again`, result.output);
        }, { timeout: TIMEOUT });

        it('two folders that are not repositories: no git command but the check, and no deploy', async () => {
            const project = await makeProject('not-repositories');

            await fsp.mkdir(project.workingDirectory, { recursive: true });
            await fsp.mkdir(project.bareDirectory, { recursive: true });
            await fsp.writeFile(path.join(project.workingDirectory, 'keep.txt'), 'not the script\'s\n');

            const result = await run(project);

            assertEqual(1, result.exitCode);
            assertEqual(0, result.spawn.calls.length);
            assertMatches('is not as this script made it', result.output);
            assertEqual(true, await FILE_SYSTEM.exists(path.join(project.workingDirectory, 'keep.txt')));
        }, { timeout: TIMEOUT });

        it('a working repository with another origin: refused, with its files untouched', async () => {
            const project = await makeProject('other-origin');

            await run(project);
            await gitIn(project.workingDirectory, [ 'remote', 'set-url', 'origin', 'https://example.invalid/other.git' ]);
            await fsp.writeFile(path.join(project.buildDirectory, 'added.js'), 'export default 1;\n');

            const result = await run(project);

            assertEqual(1, result.exitCode);
            assertEqual(0, result.spawn.others.length);
            assertMatches('is not as this script made it', result.output);
            assertEqual(false, await FILE_SYSTEM.exists(path.join(project.workingDirectory, 'added.js')));
        }, { timeout: TIMEOUT });
    });

    describe('failures', ({ it }) => {
        it('a git command that fails: says which, exits 1, and doesn\'t deploy', async () => {
            const spawn = createNoProcessSpawn(128);
            const result = await run(await makeProject('git-fails'), { spawn });

            assertEqual(1, result.exitCode);
            assertEqual(1, spawn.calls.length);
            assertEqual('git', spawn.calls[0].command);
            assertMatches('"git init --quiet --bare --initial-branch=main', result.output);
            assertMatches('failed with exit code 128', result.output);
            assertMatches('fatal: made-up failure', result.output);
        }, { timeout: TIMEOUT });

        it('git is not installed: says so', async () => {
            const spawn = createFakeSpawn((call) => {
                defer(() => call.child.emit('error', Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })));
            });

            const result = await run(await makeProject('no-git'), { spawn });

            assertEqual(1, result.exitCode);
            assertEqual(1, spawn.calls.length);
            assertMatches('needs git on the PATH', result.output);
        }, { timeout: TIMEOUT });

        it('kixx-dev can\'t be started: exits 1', async () => {
            const result = await run(await makeProject('no-kixx-dev'), {
                onKixxDev(call) {
                    defer(() => call.child.emit('error', new Error('spawn ENOENT')));
                },
            });

            assertEqual(1, result.exitCode);
            assertMatches('kixx-dev could not be started', result.output);
        }, { timeout: TIMEOUT });

        it('kixx-dev is ended by a signal: exits 1', async () => {
            const result = await run(await makeProject('signalled'), {
                onKixxDev(call) {
                    defer(() => call.child.exit(null, 'SIGTERM'));
                },
            });

            assertEqual(1, result.exitCode);
        }, { timeout: TIMEOUT });
    });

    describe('createGitEnvironment()', ({ it }) => {
        it('keeps the caller\'s variables but the suite\'s, the credentials, and what points git elsewhere', () => {
            const made = createGitEnvironment({
                PATH: '/bin',
                GIT_CONFIG_GLOBAL: '/made-up/gitconfig',
                GIT_DIR: '/elsewhere/.git',
                GIT_WORK_TREE: '/elsewhere',
                GIT_INDEX_FILE: '/elsewhere/index',
                INTEGRATION_TESTS_DEPLOY_KEY: DEPLOY_KEY,
                INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN: API_TOKEN,
                CLOUDFLARE_API_TOKEN: OWN_TOKEN,
                CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
                KIXX_DEPLOY_KEY: OWN_DEPLOY_KEY,
            }, '/made-up/deployed');

            assertEqual(
                JSON.stringify({
                    PATH: '/bin',
                    GIT_CONFIG_GLOBAL: '/made-up/gitconfig',
                    GIT_CEILING_DIRECTORIES: '/made-up/deployed',
                    GIT_TERMINAL_PROMPT: '0',
                }),
                JSON.stringify(made),
            );
        });
    });
});
