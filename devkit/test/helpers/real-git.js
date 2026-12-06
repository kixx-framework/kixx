// For a test that runs the real git binary on repositories it builds under a
// temporary directory. Use only file:// or path remotes, and give the test
// a timeout above the default.
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';


/**
 * The environment for every git process of a test: a commit identity of the
 * test's own (a CI runner has none), and no system or user config, so the
 * result doesn't depend on the machine.
 *
 * No git here tidies a repository in the background after a fetch: that
 * process would still be writing while the test removes its directory.
 *
 * @param {string} directory - The test's temporary directory; the config file is written there
 * @returns {Promise<Object<string, string>>}
 */
export async function createGitEnvironment(directory) {
    const globalConfig = path.join(directory, 'gitconfig');

    await fsp.writeFile(globalConfig, '[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n');

    return {
        ...process.env,
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Kixx Test',
        GIT_AUTHOR_EMAIL: 'test@kixx.invalid',
        GIT_COMMITTER_NAME: 'Kixx Test',
        GIT_COMMITTER_EMAIL: 'test@kixx.invalid',
    };
}

/**
 * Runs git to set a test up.
 *
 * @param {string[]} args - git's arguments
 * @param {string} cwd - Where to run it
 * @param {Object<string, string>} env - What `createGitEnvironment()` resolved
 * @param {string} [input] - Written to git's stdin
 * @returns {Promise<string>} Its trimmed stdout; rejects with its stderr when it exits non-zero
 */
export function runGit(args, cwd, env, input) {
    return new Promise((resolve, reject) => {
        const child = spawn('git', args, { cwd, env, stdio: [ 'pipe', 'pipe', 'pipe' ] });
        let stdout = '';
        let stderr = '';

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (text) => {
            stdout += text;
        });
        child.stderr.on('data', (text) => {
            stderr += text;
        });

        child.on('error', reject);
        child.on('close', (code) => {
            if (code === 0) {
                resolve(stdout.trim());
            } else {
                reject(new Error(`git ${ args.join(' ') } exited with code ${ code }: ${ stderr }`));
            }
        });

        // Most git commands never read stdin, so git can exit before this
        // write lands, and the write then fails with EPIPE. Without a listener
        // that error would crash the whole test run. Git's exit code and
        // stderr still decide whether the call failed.
        child.stdin.on('error', () => {});
        child.stdin.end(input ?? '');
    });
}
