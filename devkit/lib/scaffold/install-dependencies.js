/**
 * Installs a new project's dev dependencies with the runtime `kixx-dev` runs
 * on (R8, OP4): `npm install` under Node.js, `deno install` under Deno. Both
 * write `node_modules/`, from which the project's runners import kixx-test
 * and kixx-linting.
 * @module scaffold/install-dependencies
 */

import process from 'node:process';
import { runProcess as defaultRunProcess } from '../run-process.js';


/**
 * @param {Object} args
 * @param {string} args.directory - The project directory, holding `package.json`
 * @param {boolean} [args.isDeno] - Defaults to whether this process is Deno
 * @param {string} [args.execPath] - The Deno binary; defaults to `process.execPath`
 * @param {string} [args.platform] - Defaults to `process.platform`. On Windows `npm` runs through a shell, which is not tested here.
 * @param {Function} [args.runProcess]
 * @param {{write: function(string): *}} [args.stdout] - Receives the installer's output
 * @param {{write: function(string): *}} [args.stderr] - Receives the installer's errors
 * @returns {Promise<{command: 'npm install'|'deno install'}>} What ran
 * @throws {Error} With `step: 'install'` and `exitCode` when the installer fails or does not exist
 */
export async function installDependencies(args) {
    const {
        directory,
        isDeno = Boolean(process.versions.deno),
        execPath = process.execPath,
        platform = process.platform,
        runProcess = defaultRunProcess,
        stdout,
        stderr,
    } = args ?? {};

    // `deno.lock` is git-ignored in a project, so `deno install` keeps its
    // default and writes one.
    const invocation = isDeno
        ? { label: 'deno install', command: execPath, args: [ 'install' ], shell: false }
        : { label: 'npm install', command: 'npm', args: [ 'install', '--no-audit', '--no-fund' ], shell: platform === 'win32' };

    const result = await runProcess({
        command: invocation.command,
        args: invocation.args,
        cwd: directory,
        shell: invocation.shell,
        stdout,
        stderr,
    });

    if (result.notFound) {
        throw createInstallError(null, `${ invocation.label } failed: ${ invocation.command } was not found.`);
    }

    if (result.exitCode !== 0) {
        throw createInstallError(result.exitCode, `${ invocation.label } failed with exit code ${ result.exitCode }.`);
    }

    return { command: invocation.label };
}

function createInstallError(exitCode, message) {
    const error = new Error(message);

    error.step = 'install';
    error.exitCode = exitCode;

    return error;
}
