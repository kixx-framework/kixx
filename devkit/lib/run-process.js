/**
 * Runs one child process to completion: git, and the runtime's package
 * installer, for `kixx-dev new`.
 *
 * This and `lib/devserver/app-process.js` are the only modules that import
 * `node:child_process` (`test/import-hygiene.test.js`). Everything else that
 * runs a process takes `runProcess` as an argument, so a test passes a fake.
 * @module run-process
 */

import { spawn as defaultSpawn } from 'node:child_process';


/**
 * Runs a command and resolves when it exits. A non-zero exit resolves too:
 * the caller decides what it means.
 *
 * The child's stdout is either captured or streamed to `stdout`, and its
 * stderr is streamed to `stderr`. A stream left out drops that output. The
 * child reads no stdin.
 * @param {Object} args
 * @param {string} args.command - The program to run, found on the PATH
 * @param {string[]} [args.args] - Its arguments
 * @param {string} args.cwd - The directory to run it in
 * @param {Object<string, string>} [args.env] - Its environment; defaults to this process's
 * @param {boolean} [args.captureStdout=false] - Collect stdout as text instead of streaming it
 * @param {boolean} [args.shell=false] - Run through the platform shell. Windows needs it for `npm`, which is a `.cmd` file there.
 * @param {{write: function(string): *}} [args.stdout] - Receives the child's stdout when it is not captured
 * @param {{write: function(string): *}} [args.stderr] - Receives the child's stderr
 * @param {Function} [args.spawn] - `node:child_process` `spawn()`
 * @returns {Promise<{exitCode: number, stdoutText: string}|{notFound: true}>} `notFound` when the program does not exist
 * @throws {Error} When the process can't be started for another reason
 */
export function runProcess(args) {
    const {
        command,
        args: commandArgs = [],
        cwd,
        env,
        captureStdout = false,
        shell = false,
        stdout,
        stderr,
        spawn = defaultSpawn,
    } = args ?? {};

    return new Promise((resolve, reject) => {
        let child;

        try {
            child = spawn(command, commandArgs, {
                cwd,
                env,
                shell,
                stdio: [ 'ignore', 'pipe', 'pipe' ],
            });
        } catch (cause) {
            reject(cause);
            return;
        }

        let stdoutText = '';
        let settled = false;

        const settle = (fn, value) => {
            if (!settled) {
                settled = true;
                fn(value);
            }
        };

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');

        child.stdout.on('data', (text) => {
            if (captureStdout) {
                stdoutText += text;
            } else {
                stdout?.write(text);
            }
        });

        child.stderr.on('data', (text) => {
            stderr?.write(text);
        });

        child.on('error', (cause) => {
            if (cause.code === 'ENOENT') {
                settle(resolve, { notFound: true });
            } else {
                settle(reject, cause);
            }
        });

        // 'close' waits for the pipes to drain, so all output is in.
        // A child killed by a signal has no exit code.
        child.on('close', (code) => {
            settle(resolve, { exitCode: code ?? 1, stdoutText });
        });
    });
}
