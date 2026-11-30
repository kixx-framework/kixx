/**
 * The git steps of `kixx-dev new` (SCAF-6): check that git can commit,
 * create the repository on `main`, make the initial commit, and push it to
 * a remote.
 *
 * Every function takes `runProcess` (`lib/run-process.js`), so a test drives
 * each path with a fake. A failed step throws a plain `Error` carrying
 * `step` and `exitCode`, which the command maps to a refusal.
 * @module scaffold/git
 */

import process from 'node:process';

import { runProcess as defaultRunProcess } from '../run-process.js';


/** The oldest git with `git init --initial-branch`. */
export const MINIMUM_GIT_VERSION = Object.freeze([ 2, 28 ]);


/**
 * Checks that git exists, is 2.28 or later, and has a commit identity,
 * before anything is written.
 *
 * `git var` reports the identity a commit would use: `user.name` and
 * `user.email` from any config git reads, or the `GIT_AUTHOR_*` and
 * `GIT_COMMITTER_*` environment variables. It is run in `cwd`, so the local
 * config of a repository enclosing `cwd` can satisfy the check, though the
 * new repository won't read that config. That case is rare, and the commit
 * then fails with its own named error.
 * @param {Object} args
 * @param {string} args.cwd - The nearest existing ancestor of the target directory
 * @param {Function} [args.runProcess]
 * @returns {Promise<{ready: true}|{ready: false, reason: 'git-missing'|'git-too-old'|'identity-missing', version?: string}>}
 */
export async function checkGitReady(args) {
    const { cwd, runProcess = defaultRunProcess } = args ?? {};

    const version = await runProcess({ command: 'git', args: [ '--version' ], cwd, captureStdout: true });

    if (version.notFound || version.exitCode !== 0) {
        return { ready: false, reason: 'git-missing' };
    }

    // A version git prints in a form we can't read is let through: the
    // init step still fails with its own error.
    const parsed = parseGitVersion(version.stdoutText);

    if (parsed && isOlderThan(parsed, MINIMUM_GIT_VERSION)) {
        return { ready: false, reason: 'git-too-old', version: parsed.join('.') };
    }

    for (const variable of [ 'GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT' ]) {
        // Captured, and never printed: it holds the user's email address.
        const ident = await runProcess({ command: 'git', args: [ 'var', variable ], cwd, captureStdout: true });

        if (ident.notFound) {
            return { ready: false, reason: 'git-missing' };
        }

        if (ident.exitCode !== 0) {
            return { ready: false, reason: 'identity-missing' };
        }
    }

    return { ready: true };
}

/**
 * Creates a repository in the directory with `main` as its first branch.
 * `--initial-branch` needs git 2.28 or later.
 * @param {Object} args
 * @param {string} args.directory - The project directory
 * @param {Function} [args.runProcess]
 * @param {{write: function(string): *}} [args.stdout] - Receives git's output
 * @param {{write: function(string): *}} [args.stderr] - Receives git's errors
 * @returns {Promise<void>}
 * @throws {Error} With `step: 'init'`
 */
export async function initRepository(args) {
    const { directory, runProcess = defaultRunProcess, stdout, stderr } = args ?? {};

    await runGit({ step: 'init', args: [ 'init', '--initial-branch=main' ], directory, runProcess, stdout, stderr });

    // A git template that holds a HEAD file (`init.templateDir`) makes git
    // ignore --initial-branch, so the branch is named again.
    await runGit({ step: 'init', args: [ 'symbolic-ref', 'HEAD', 'refs/heads/main' ], directory, runProcess, stdout, stderr });
}

/**
 * Stages every file and commits it.
 * @param {Object} args
 * @param {string} args.directory - The repository
 * @param {string} args.message - The commit message
 * @param {Function} [args.runProcess]
 * @param {{write: function(string): *}} [args.stdout]
 * @param {{write: function(string): *}} [args.stderr]
 * @returns {Promise<string>} The new commit's id
 * @throws {Error} With `step: 'add'` or `step: 'commit'`
 */
export async function commitAll(args) {
    const { directory, message, runProcess = defaultRunProcess, stdout, stderr } = args ?? {};
    const options = { directory, runProcess, stdout, stderr };

    await runGit({ step: 'add', args: [ 'add', '-A' ], ...options });
    await runGit({ step: 'commit', args: [ 'commit', '-m', message ], ...options });

    const { stdoutText } = await runGit({
        step: 'commit',
        args: [ 'rev-parse', 'HEAD' ],
        captureStdout: true,
        ...options,
    });

    return stdoutText.trim();
}

/**
 * Adds the repository URL as `origin`.
 * @param {Object} args
 * @param {string} args.directory - The repository
 * @param {string} args.url - The remote repository's URL
 * @param {Function} [args.runProcess]
 * @param {{write: function(string): *}} [args.stdout]
 * @param {{write: function(string): *}} [args.stderr]
 * @returns {Promise<void>}
 * @throws {Error} With `step: 'remote'`. Its message never holds credentials from the URL.
 */
export async function addRemote(args) {
    const { directory, url, runProcess = defaultRunProcess, stdout, stderr } = args ?? {};

    await runGit({
        step: 'remote',
        args: [ 'remote', 'add', 'origin', url ],
        label: `git remote add origin ${ redactUrl(url) }`,
        directory,
        runProcess,
        stdout,
        stderr,
    });
}

/**
 * Pushes `main` to `origin` and sets the upstream.
 *
 * Unless `interactive`, git and ssh may not ask for anything: git asks for
 * credentials and ssh for a passphrase or a host key on the terminal, not
 * on stdin, so a script or agent would hang. The push fails instead.
 * @param {Object} args
 * @param {string} args.directory - The repository
 * @param {boolean} [args.interactive=false] - A person is at the terminal and may be asked
 * @param {Object<string, string>} [args.env] - The environment to start from; defaults to this process's
 * @param {Function} [args.runProcess]
 * @param {{write: function(string): *}} [args.stdout]
 * @param {{write: function(string): *}} [args.stderr]
 * @returns {Promise<void>}
 * @throws {Error} With `step: 'push'`
 */
export async function pushMain(args) {
    const {
        directory,
        interactive = false,
        env = process.env,
        runProcess = defaultRunProcess,
        stdout,
        stderr,
    } = args ?? {};

    const pushEnv = interactive ? undefined : await createNoPromptEnv({ directory, env, runProcess });

    await runGit({
        step: 'push',
        args: [ 'push', '-u', 'origin', 'main' ],
        env: pushEnv,
        directory,
        runProcess,
        stdout,
        stderr,
    });
}

// GIT_TERMINAL_PROMPT=0 stops git's own prompts. ssh's are stopped with
// BatchMode, added to the ssh command the user configured, if any. A
// GIT_SSH_COMMAND or GIT_SSH the user set is theirs and is left alone.
async function createNoPromptEnv({ directory, env, runProcess }) {
    const noPromptEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };

    if (env.GIT_SSH_COMMAND || env.GIT_SSH) {
        return noPromptEnv;
    }

    const configured = await runProcess({
        command: 'git',
        args: [ 'config', '--get', 'core.sshCommand' ],
        cwd: directory,
        captureStdout: true,
    });

    const sshCommand = (!configured.notFound && configured.exitCode === 0 && configured.stdoutText.trim()) || 'ssh';

    noPromptEnv.GIT_SSH_COMMAND = `${ sshCommand } -o BatchMode=yes`;

    return noPromptEnv;
}

/**
 * A URL with its credentials replaced by `***`, for messages (SCAF-8).
 *
 * A password is always replaced. So is the user name of an http(s) URL,
 * which is often a token (`https://ghp_...@github.com/...`). The user name
 * of an ssh URL, such as `git` in `ssh://git@github.com/me/site.git`, is
 * no secret and is kept, so the URL still works. Text that isn't a URL,
 * such as `git@github.com:me/site.git`, holds no password and is returned
 * as it is.
 * @param {string} url
 * @returns {string}
 */
export function redactUrl(url) {
    let parsed;

    try {
        parsed = new URL(url);
    } catch {
        return url;
    }

    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';

    if (!parsed.password && !(isHttp && parsed.username)) {
        return url;
    }

    if (isHttp) {
        parsed.username = '***';
        parsed.password = '';
    } else {
        parsed.password = '***';
    }

    return parsed.href;
}

/**
 * Reads the version from `git --version` output, such as
 * `git version 2.39.3 (Apple Git-146)`.
 * @param {string} text
 * @returns {number[]|null} Its numbers, or null when there are none
 */
export function parseGitVersion(text) {
    const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text ?? '');

    if (!match) {
        return null;
    }

    return match.slice(1).filter((part) => part !== undefined).map(Number);
}

function isOlderThan(version, minimum) {
    for (let i = 0; i < minimum.length; i += 1) {
        const part = version[i] ?? 0;

        if (part !== minimum[i]) {
            return part < minimum[i];
        }
    }

    return false;
}

async function runGit(args) {
    const {
        step,
        args: gitArgs,
        label = `git ${ gitArgs.join(' ') }`,
        captureStdout = false,
        env,
        directory,
        runProcess,
        stdout,
        stderr,
    } = args;

    const call = { command: 'git', args: gitArgs, cwd: directory, captureStdout, stdout, stderr };

    if (env) {
        call.env = env;
    }

    const result = await runProcess(call);

    if (result.notFound) {
        throw createStepError(step, null, `${ label } failed: git was not found.`);
    }

    if (result.exitCode !== 0) {
        throw createStepError(step, result.exitCode, `${ label } failed with exit code ${ result.exitCode }.`);
    }

    return result;
}

function createStepError(step, exitCode, message) {
    const error = new Error(message);

    error.step = step;
    error.exitCode = exitCode;

    return error;
}
