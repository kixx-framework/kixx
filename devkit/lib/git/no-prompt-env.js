/**
 * The environment for a git command that talks to a remote and must never
 * stop to ask for something.
 * @module git/no-prompt-env
 */

/**
 * Makes an environment in which git and ssh may not ask for anything. git
 * asks for credentials, and ssh for a passphrase or a host key, on the
 * terminal and not on stdin, so a script or an agent would hang. The
 * command fails instead.
 *
 * `GIT_TERMINAL_PROMPT=0` stops git's own prompts. ssh's are stopped with
 * `BatchMode`, added to the ssh command the user configured, if any. A
 * `GIT_SSH_COMMAND` or `GIT_SSH` the user set is theirs and is left alone.
 * @param {Object} args
 * @param {string} args.directory - The repository, whose config may name an ssh command
 * @param {Object<string, string>} args.env - The environment to start from
 * @param {Function} args.runProcess - `runProcess()` of `lib/run-process.js`
 * @returns {Promise<Object<string, string>>} A copy of `env` with the settings added
 */
export async function createNoPromptEnv({ directory, env, runProcess }) {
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
