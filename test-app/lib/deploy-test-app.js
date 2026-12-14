/**
 * The logic of deploy-cloudflare.js: deploys the built test app to the
 * integration suite's Cloudflare target with the real `kixx-dev deploy`, the
 * way a project is deployed.
 *
 * `kixx-dev deploy` deploys a pushed commit, and refuses one that does not
 * contain the commit the site serves. So the build is committed to a git
 * repository that is kept between runs, in a git-ignored folder:
 *
 *     <deployed>/cloudflare/             the working repository
 *     <deployed>/cloudflare-origin.git   its bare `origin`
 *
 * Each run replaces the working tree with the build, commits on top of the
 * previous commit when anything changed, pushes, and runs `kixx-dev deploy
 * -e production` there.
 *
 * Everything that touches the machine comes from the caller: `spawn`, the
 * file system, the environment, and the output. The unit suite runs it with
 * a `spawn` that starts git and nothing else.
 *
 * The Cloudflare API token and the deploy key are secrets. They reach
 * `kixx-dev` through its environment only, git never gets them, neither is
 * ever on a command line, and every line this module prints passes through a
 * filter that would blank them. `kixx-dev`'s own output goes straight to the
 * terminal.
 */
import path from 'node:path';

import { assert, isFunction, isNonEmptyString, isPlainObject } from '../../kixx/assertions/mod.js';


export const USAGE = 'Usage: node test-app/deploy-cloudflare.js [--dry-run] [--force --reason <text>] [--build-id <id>] [--allow-downtime] [--json]';

export const TOKEN_VARIABLE = 'INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN';
export const ACCOUNT_VARIABLE = 'INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID';
export const DEPLOY_KEY_VARIABLE = 'INTEGRATION_TESTS_DEPLOY_KEY';

export const ENVIRONMENT = 'production';
export const BRANCH = 'main';

export const WORKING_DIRECTORY_NAME = 'cloudflare';
export const BARE_DIRECTORY_NAME = 'cloudflare-origin.git';

// Relative to the working repository, so the pair can move together.
const REMOTE_URL = `../${ BARE_DIRECTORY_NAME }`;

const MARKER_FILE_NAME = '.kixx-assembled';
const SETTINGS_FILE = path.join('.kixx', 'config.json');

const GIT_USER_NAME = 'kixx-test-app';
const GIT_USER_EMAIL = 'test-app@localhost';

// Variables that point git at a repository other than the one it runs in.
const GIT_REPOSITORY_VARIABLES = [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR',
    'GIT_NAMESPACE',
    'GIT_CEILING_DIRECTORIES',
];

// The developer's own credentials. The suite's variables are the only source.
const CREDENTIAL_VARIABLES = [
    'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_ACCOUNT_ID',
    'KIXX_DEPLOY_KEY',
];

// This script chooses the environment.
const REFUSED_ARGUMENTS = [ '-e', '--environment' ];

const REDACTED = '[redacted]';


/**
 * @param {Object} options
 * @param {string[]} options.argv - The arguments after the script's name. They go to `kixx-dev deploy`.
 * @param {Object} options.env - This process's environment.
 * @param {{ command: string, args: string[] }} options.runtime - From getRuntimeCommand(). It runs `kixx-dev`.
 * @param {Function} options.spawn - `spawn` from `node:child_process`.
 * @param {Object} options.fileSystem
 * @param {function(string): Promise<boolean>} options.fileSystem.exists
 * @param {function(string): Promise<string[]>} options.fileSystem.readDirectory - The names in a directory.
 * @param {function(string): Promise} options.fileSystem.makeDirectory - With its parents. An existing one is no error.
 * @param {function(string): Promise} options.fileSystem.remove - A file, or a directory with everything in it.
 * @param {function(string, string): Promise} options.fileSystem.copyDirectory - Copies a directory's content into another.
 * @param {function(string): Promise<string>} options.fileSystem.readFile
 * @param {function(string, string): Promise} options.fileSystem.writeFile
 * @param {function(string): void} options.print - Writes one line.
 * @param {string} options.buildDirectory - The built test app (test-app/build).
 * @param {string} options.deployedDirectory - Holds the kept repository (test-app/deployed).
 * @param {string} options.sourceDirectory - The Kixx repository, whose commit the commit message names.
 * @param {string} options.kixxDevFile - Absolute path of devkit/kixx-dev.js.
 * @param {string} options.siteUrl - The Cloudflare target's base URL.
 * @returns {Promise<number>} The exit code: `kixx-dev`'s, or 1 when it was never run.
 * @throws {AssertionError} When an option is of the wrong type.
 */
export async function deployTestApp(options) {
    const {
        argv,
        env,
        runtime,
        spawn,
        fileSystem,
        print,
        buildDirectory,
        deployedDirectory,
        sourceDirectory,
        kixxDevFile,
        siteUrl,
    } = options ?? {};

    assert(Array.isArray(argv), 'deployTestApp: argv must be an array');
    assert(isPlainObject(env), 'deployTestApp: env must be a plain object');
    assert(isNonEmptyString(runtime?.command), 'deployTestApp: runtime.command must be a non-empty string');
    assert(Array.isArray(runtime.args), 'deployTestApp: runtime.args must be an array');
    assert(isFunction(spawn), 'deployTestApp: spawn must be a function');
    assert(isPlainObject(fileSystem), 'deployTestApp: fileSystem must be a plain object');
    assert(isFunction(print), 'deployTestApp: print must be a function');
    assert(isNonEmptyString(buildDirectory), 'deployTestApp: buildDirectory must be a non-empty string');
    assert(isNonEmptyString(deployedDirectory), 'deployTestApp: deployedDirectory must be a non-empty string');
    assert(isNonEmptyString(sourceDirectory), 'deployTestApp: sourceDirectory must be a non-empty string');
    assert(isNonEmptyString(kixxDevFile), 'deployTestApp: kixxDevFile must be a non-empty string');
    assert(isNonEmptyString(siteUrl), 'deployTestApp: siteUrl must be a non-empty string');

    // Before anything is read or started.
    if (argv.includes('--help') || argv.includes('-h')) {
        print(USAGE);
        print(`It needs ${ TOKEN_VARIABLE } and ${ DEPLOY_KEY_VARIABLE } in the environment. See test-app/README.md.`);
        return 0;
    }

    const apiToken = env[TOKEN_VARIABLE];
    const deployKey = env[DEPLOY_KEY_VARIABLE];
    const accountId = env[ACCOUNT_VARIABLE];

    // No line leaves this function without passing through here.
    function say(text) {
        let shown = text;

        for (const secret of [ apiToken, deployKey ]) {
            if (isNonEmptyString(secret)) {
                shown = shown.replaceAll(secret, REDACTED);
            }
        }

        print(shown);
    }

    const refused = argv.find((argument) => {
        return REFUSED_ARGUMENTS.includes(argument) || argument.startsWith('--environment=');
    });

    if (refused) {
        say(`This script deploys the ${ ENVIRONMENT } environment: leave ${ refused.split('=')[0] } out.`);
        say(USAGE);
        return 1;
    }

    // 1. The credentials. A message names a variable, never a value.
    const missing = [ TOKEN_VARIABLE, DEPLOY_KEY_VARIABLE ].filter((name) => !isNonEmptyString(env[name]));

    if (missing.length > 0) {
        say(`Missing in the environment: ${ missing.join(' and ') }. Set ${ missing.length > 1 ? 'them' : 'it' } in your shell, then run this again.`);
        return 1;
    }

    // 2. The build. This script does not build.
    if (!await fileSystem.exists(path.join(buildDirectory, MARKER_FILE_NAME))) {
        say(`There is no built test app in ${ buildDirectory }. Run "node tools/build-test-app.js" in the repository root, then run this again.`);
        return 1;
    }

    if (await fileSystem.exists(path.join(buildDirectory, '.git'))) {
        say(`The build in ${ buildDirectory } holds a .git entry, which would replace the kept repository's. Build the test app again.`);
        return 1;
    }

    const workingDirectory = path.join(deployedDirectory, WORKING_DIRECTORY_NAME);
    const bareDirectory = path.join(deployedDirectory, BARE_DIRECTORY_NAME);

    const gitEnvironment = createGitEnvironment(env, deployedDirectory);

    // Runs git and resolves what it printed. A failure is thrown as a
    // GitFailed error, which ends the run with exit code 1.
    async function git(args, cwd = workingDirectory) {
        const result = await runToEnd(spawn, 'git', args, { cwd, env: gitEnvironment });

        if (result.error) {
            throw createGitFailure(`git could not be started (${ result.error.code ?? result.error.message }). This script needs git on the PATH.`);
        }

        if (result.code !== 0) {
            throw createGitFailure(`"git ${ args.join(' ') }" failed with exit code ${ result.code } in ${ cwd }:\n${ result.stderr.trim() }`);
        }

        return result.stdout.trim();
    }

    let commit;
    let committed;

    try {
        // 3. The kept repository.
        const hasWorking = await fileSystem.exists(workingDirectory);
        const hasBare = await fileSystem.exists(bareDirectory);

        if (hasWorking !== hasBare) {
            const present = hasWorking ? workingDirectory : bareDirectory;
            const absent = hasWorking ? bareDirectory : workingDirectory;

            say(`Half of the kept repository is missing: ${ present } exists, and ${ absent } does not.`);
            say(`Delete ${ present }, then run this again. The history is then new, so the first deploy needs --force --reason "<why>" if the site serves a commit of the old one.`);
            return 1;
        }

        if (hasWorking) {
            // Git must find this repository and no other: the folder is inside
            // the Kixx repository.
            const isRepository = await fileSystem.exists(path.join(workingDirectory, '.git'))
                && await fileSystem.exists(path.join(bareDirectory, 'HEAD'));

            // Exit code 1, and nothing printed, when it has no such remote.
            const remote = isRepository
                ? await runToEnd(spawn, 'git', [ 'config', '--get', 'remote.origin.url' ], { cwd: workingDirectory, env: gitEnvironment })
                : null;

            if (remote?.stdout.trim() !== REMOTE_URL) {
                say(`The kept repository in ${ deployedDirectory } is not as this script made it.`);
                say(`Delete ${ workingDirectory } and ${ bareDirectory }, then run this again with --force --reason "<why>".`);
                return 1;
            }
        } else {
            await fileSystem.makeDirectory(deployedDirectory);

            await git([ 'init', '--quiet', '--bare', `--initial-branch=${ BRANCH }`, bareDirectory ], deployedDirectory);
            await git([ 'init', '--quiet', `--initial-branch=${ BRANCH }`, workingDirectory ], deployedDirectory);

            // Its own identity, and no signing: the commits are the script's.
            await git([ 'config', 'user.name', GIT_USER_NAME ]);
            await git([ 'config', 'user.email', GIT_USER_EMAIL ]);
            await git([ 'config', 'commit.gpgsign', 'false' ]);
            await git([ 'config', 'gc.auto', '0' ]);
            await git([ 'remote', 'add', 'origin', REMOTE_URL ]);

            say(`Made the kept repository in ${ deployedDirectory }`);
        }

        // 4. The working tree becomes the build, with the site origin recorded.
        for (const name of await fileSystem.readDirectory(workingDirectory)) {
            if (name !== '.git') {
                // eslint-disable-next-line no-await-in-loop
                await fileSystem.remove(path.join(workingDirectory, name));
            }
        }

        await fileSystem.copyDirectory(buildDirectory, workingDirectory);
        await recordSiteOrigin(fileSystem, path.join(workingDirectory, SETTINGS_FILE), new URL(siteUrl).origin);

        // 5. A commit on top of the previous one, when anything changed.
        await git([ 'add', '-A' ]);

        const staged = await runToEnd(spawn, 'git', [ 'diff', '--cached', '--quiet' ], { cwd: workingDirectory, env: gitEnvironment });

        // 0: nothing staged. 1: something is.
        if (staged.error || (staged.code !== 0 && staged.code !== 1)) {
            throw createGitFailure(`"git diff --cached --quiet" failed in ${ workingDirectory }:\n${ staged.stderr.trim() }`);
        }

        committed = staged.code === 1;

        if (committed) {
            await git([ 'commit', '--quiet', '-m', `Test app build from kixx ${ await readSourceRevision(spawn, gitEnvironment, sourceDirectory) }` ]);
        }

        // Also when nothing was committed: a push that failed last time is
        // made up for.
        await git([ 'push', '--quiet', 'origin', BRANCH ]);

        commit = await git([ 'rev-parse', 'HEAD' ]);
    } catch (error) {
        if (error.code !== 'GitFailed') {
            throw error;
        }

        say(error.message);
        return 1;
    }

    say(`The kept repository: ${ workingDirectory }`);
    say(`Deploying commit ${ commit } (${ committed ? 'a new commit' : 'the build has not changed since the last run' })`);

    // 6. The real kixx-dev, with the two secrets in its environment.
    const child = await runAttached(
        spawn,
        runtime.command,
        [ ...runtime.args, kixxDevFile, 'deploy', '-e', ENVIRONMENT, ...argv, workingDirectory ],
        {
            cwd: workingDirectory,
            env: {
                ...gitEnvironment,
                CLOUDFLARE_API_TOKEN: apiToken,
                KIXX_DEPLOY_KEY: deployKey,
                ...(isNonEmptyString(accountId) ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}),
            },
        },
    );

    if (child.error) {
        say(`kixx-dev could not be started: ${ child.error.message }`);
    }

    return child.code;
}


/**
 * What git gets, and `kixx-dev` with its credentials added: this process's
 * environment without the suite's variables, without the developer's own
 * Cloudflare token and deploy key, and without anything that points git at
 * another repository. The ceiling keeps git from ever finding the Kixx
 * repository the kept one sits in.
 *
 * @param {Object} env
 * @param {string} deployedDirectory
 * @returns {Object<string, string>}
 */
export function createGitEnvironment(env, deployedDirectory) {
    const inherited = Object.entries(env).filter(([ name ]) => {
        return !name.startsWith('INTEGRATION_TESTS_')
            && !GIT_REPOSITORY_VARIABLES.includes(name)
            && !CREDENTIAL_VARIABLES.includes(name);
    });

    return {
        ...Object.fromEntries(inherited),
        GIT_CEILING_DIRECTORIES: deployedDirectory,
        GIT_TERMINAL_PROMPT: '0',
    };
}


// Sets app.environments.production.origin in the copy's .kixx/config.json,
// as `kixx-dev env create --origin` would.
async function recordSiteOrigin(fileSystem, file, origin) {
    const settings = JSON.parse(await fileSystem.readFile(file));

    assert(isPlainObject(settings?.app?.environments?.[ENVIRONMENT]), `the built ${ SETTINGS_FILE } has no "${ ENVIRONMENT }" environment`);

    settings.app.environments[ENVIRONMENT].origin = origin;

    await fileSystem.writeFile(file, `${ JSON.stringify(settings, null, 4) }\n`);
}

// The Kixx commit the build came from, for the commit message only.
async function readSourceRevision(spawn, env, sourceDirectory) {
    // The ceiling is for the kept repository.
    const { GIT_CEILING_DIRECTORIES: _ceiling, ...sourceEnvironment } = env;

    const result = await runToEnd(spawn, 'git', [ 'rev-parse', '--short', 'HEAD' ], { cwd: sourceDirectory, env: sourceEnvironment });

    return result.code === 0 && result.stdout.trim() ? result.stdout.trim() : 'an unknown commit';
}

function createGitFailure(message) {
    const error = new Error(message);

    error.code = 'GitFailed';

    return error;
}

// Runs a command to its end and resolves its exit code and what it wrote.
// Never rejects: `error` says why it could not be started.
function runToEnd(spawn, command, args, { cwd, env }) {
    return new Promise((resolve) => {
        const child = spawn(command, args, { cwd, env, stdio: [ 'ignore', 'pipe', 'pipe' ] });

        let stdout = '';
        let stderr = '';
        let settled = false;

        const settle = (result) => {
            if (!settled) {
                settled = true;
                resolve({ stdout, stderr, ...result });
            }
        };

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');

        child.stdout.on('data', (text) => {
            stdout += text;
        });

        child.stderr.on('data', (text) => {
            stderr += text;
        });

        child.on('close', (code) => settle({ code: Number.isInteger(code) ? code : 1, error: null }));
        child.on('error', (error) => settle({ code: 1, error }));
    });
}

// Runs a command on this process's terminal and resolves its exit code, or 1
// when it has none: a signal ended it, or it could not be started.
function runAttached(spawn, command, args, { cwd, env }) {
    return new Promise((resolve) => {
        const child = spawn(command, args, { cwd, env, stdio: 'inherit' });

        child.on('close', (code) => resolve({ code: Number.isInteger(code) ? code : 1, error: null }));
        child.on('error', (error) => resolve({ code: 1, error }));
    });
}
