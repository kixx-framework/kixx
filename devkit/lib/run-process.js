/**
 * Runs one child process to completion: git, and the runtime's package
 * installer for `kixx-dev new`.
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
 *
 * `captureStdoutBytes` captures stdout undecoded, for output that must not
 * pass through a string: a path in `git ls-tree -z` output need not be UTF-8,
 * and decoding it would replace the bytes that show it.
 * @param {Object} args
 * @param {string} args.command - The program to run, found on the PATH
 * @param {string[]} [args.args] - Its arguments
 * @param {string} args.cwd - The directory to run it in
 * @param {Object<string, string>} [args.env] - Its environment; defaults to this process's
 * @param {boolean} [args.captureStdout=false] - Collect stdout as text instead of streaming it
 * @param {boolean} [args.captureStdoutBytes=false] - Collect stdout as bytes instead; `stdoutText` is then empty
 * @param {boolean} [args.shell=false] - Run through the platform shell. Windows needs it for `npm`, which is a `.cmd` file there.
 * @param {{write: function(string): *}} [args.stdout] - Receives the child's stdout when it is not captured
 * @param {{write: function(string): *}} [args.stderr] - Receives the child's stderr
 * @param {Function} [args.spawn] - `node:child_process` `spawn()`
 * @returns {Promise<{exitCode: number, stdoutText: string, stdoutBytes?: Uint8Array}|{notFound: true}>} `notFound` when the program does not exist; `stdoutBytes` only with `captureStdoutBytes`
 * @throws {Error} When the process can't be started for another reason
 */
export function runProcess(args) {
    const {
        command,
        args: commandArgs = [],
        cwd,
        env,
        captureStdout = false,
        captureStdoutBytes = false,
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

        const stdoutChunks = [];
        let stdoutText = '';
        let settled = false;

        const settle = (fn, value) => {
            if (!settled) {
                settled = true;
                fn(value);
            }
        };

        // With no encoding set, a stream emits its chunks as bytes.
        if (!captureStdoutBytes) {
            child.stdout.setEncoding('utf8');
        }

        child.stderr.setEncoding('utf8');

        child.stdout.on('data', (chunk) => {
            if (captureStdoutBytes) {
                stdoutChunks.push(chunk);
            } else if (captureStdout) {
                stdoutText += chunk;
            } else {
                stdout?.write(chunk);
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
            const result = { exitCode: code ?? 1, stdoutText };

            if (captureStdoutBytes) {
                result.stdoutBytes = joinChunks(stdoutChunks);
            }

            settle(resolve, result);
        });
    });
}

function joinChunks(chunks) {
    const bytes = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
    let offset = 0;

    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }

    return bytes;
}
