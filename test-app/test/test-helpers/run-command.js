// Runs a command to its end as a child process, for a test that drives a
// command line tool: `kixx-dev`, or git. It is not a test file: the runner
// collects only `*.test.js`.
//
// The child gets exactly the environment it is given, and that environment
// may hold a secret. Nothing here prints it, returns it, or puts it in an
// error.

import { spawn } from 'node:child_process';
import { assert, isNonEmptyString, isPlainObject } from 'kixx-assert';


// Well inside the runner's 10-second ceiling for a test.
const DEFAULT_TIMEOUT_MS = 5000;


/**
 * Runs a command and resolves when it has exited, whatever its exit code:
 * the caller decides what a code means. The child reads no stdin.
 *
 * It rejects when the command can't be started, when a signal ends it, and
 * when it is still running at the timeout. Then it kills the child, and
 * rejects once the child has ended. A rejection names the command and its
 * arguments, so never pass a secret as an argument. The error of a timeout
 * also has `stdout` and `stderr`: what the child wrote before it was killed.
 *
 * @param {Object} options
 * @param {string} options.command - The program to run: a path, or a name found on the PATH
 * @param {string[]} [options.args] - Its arguments
 * @param {string} options.cwd - The directory to run it in
 * @param {Object<string, string>} options.env - The child's whole environment. Nothing is added to it.
 * @param {number} [options.timeout=5000] - Milliseconds the child may run
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 * @throws {AssertionError} When an option is of the wrong type
 */
export function runCommand(options) {
    const {
        command,
        args = [],
        cwd,
        env,
        timeout = DEFAULT_TIMEOUT_MS,
    } = options ?? {};

    assert(isNonEmptyString(command), 'runCommand: command must be a non-empty string');
    assert(
        Array.isArray(args) && args.every((arg) => typeof arg === 'string'),
        'runCommand: args must be an array of strings',
    );
    assert(isNonEmptyString(cwd), 'runCommand: cwd must be a non-empty string');
    // The message must not show a value.
    assert(isPlainObject(env), 'runCommand: env must be a plain object');
    assert(Number.isInteger(timeout) && timeout > 0, 'runCommand: timeout must be a positive integer');

    const commandLine = [ command, ...args ].join(' ');

    return new Promise((resolve, reject) => {
        let child;

        try {
            child = spawn(command, args, { cwd, env, stdio: [ 'ignore', 'pipe', 'pipe' ] });
        } catch (cause) {
            reject(describeStartFailure(cause, command, cwd));
            return;
        }

        let stdout = '';
        let stderr = '';
        let settled = false;
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeout);

        const settle = (fn, value) => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                fn(value);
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

        // A command that can't be started emits only 'error'.
        child.on('error', (cause) => {
            settle(reject, describeStartFailure(cause, command, cwd));
        });

        // The killed child has ended. Its streams are let go: a process it
        // started may still hold them open, and nothing here waits for that
        // one.
        child.on('exit', () => {
            if (!timedOut) {
                return;
            }

            child.stdout.destroy();
            child.stderr.destroy();

            const error = new Error(`The command did not exit within ${ timeout } ms and was killed: ${ commandLine }`);

            error.code = 'CommandTimedOut';
            error.stdout = stdout;
            error.stderr = stderr;

            settle(reject, error);
        });

        // 'close' follows the exit once both streams have ended, so the
        // output is complete.
        child.on('close', (code, signal) => {
            if (Number.isInteger(code)) {
                settle(resolve, { exitCode: code, stdout, stderr });
            } else {
                settle(reject, new Error(`The command was ended by the signal ${ signal }: ${ commandLine }`));
            }
        });
    });
}


// A new error, so nothing of the spawn options travels with it. A missing
// working directory is reported as ENOENT too, as a missing command is.
function describeStartFailure(cause, command, cwd) {
    const error = cause?.code === 'ENOENT'
        ? new Error(`The command "${ command }" was not found, or its working directory does not exist: ${ cwd }`)
        : new Error(`The command "${ command }" could not be started (${ cause?.code ?? cause?.name ?? 'unknown error' })`);

    error.code = cause?.code === 'ENOENT' ? 'CommandNotFound' : 'CommandNotStarted';

    return error;
}
