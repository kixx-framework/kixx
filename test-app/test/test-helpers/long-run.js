// Starts a command that may outlast one test, for a test that runs a real
// deploy: the runner gives every test 10 seconds, and a deploy can take
// longer. One test starts the command, the next ones wait for it a few
// seconds each, and a last one reads how it ended. It is not a test file:
// the runner collects only `*.test.js`.
//
// The child gets exactly the environment it is given, and that environment
// may hold a secret. Nothing here prints it, returns it, or puts it in an
// error. Never pass a secret as an argument.
//
// The child is killed with `kill(pid, signal)` (`process.kill`), as
// lib/server-process.js does and for its reason.

import { assert, isNonEmptyString, isPlainObject } from 'kixx-assert';
import { SYSTEM_CLOCK } from '../../lib/server-process.js';


const DEFAULT_TIMEOUT_MS = 120000;


/**
 * @typedef {Object} LongRunOutcome
 * @property {number|null} exitCode - Null when a signal ended the command or it never started.
 * @property {string|null} signal
 * @property {boolean} timedOut - True when it was killed at its limit.
 * @property {boolean} stopped - True when stop() killed it.
 * @property {string|null} startFailure - Why it could not be started: an error code, never a message.
 * @property {string} stdout
 * @property {string} stderr
 * @property {number} milliseconds - From the start to the end.
 */

/**
 * @typedef {Object} LongRun
 * @property {function(number): Promise<boolean>} settled - Waits up to that many milliseconds. True once the command has ended.
 * @property {function(): (LongRunOutcome|null)} outcome - How it ended, or null while it runs.
 * @property {function(): Promise<LongRunOutcome>} stop - Kills it if it still runs, and resolves how it ended.
 */

/**
 * Starts a command and returns at once.
 *
 * @param {Object} options
 * @param {Function} options.spawn - `spawn` from `node:child_process`.
 * @param {function(number, string): void} options.kill - `process.kill`.
 * @param {import('../../lib/server-process.js').Clock} [options.clock]
 * @param {string} options.command
 * @param {string[]} [options.args]
 * @param {string} options.cwd
 * @param {Object<string, string>} options.env - The child's whole environment.
 * @param {number} [options.timeoutMs=120000] - The command is killed when it runs longer.
 * @returns {LongRun}
 * @throws {AssertionError} When an option is of the wrong type.
 */
export function startLongRun(options) {
    const {
        spawn,
        kill,
        clock = SYSTEM_CLOCK,
        command,
        args = [],
        cwd,
        env,
        timeoutMs = DEFAULT_TIMEOUT_MS,
    } = options ?? {};

    assert(typeof spawn === 'function', 'startLongRun: spawn must be a function');
    assert(typeof kill === 'function', 'startLongRun: kill must be a function');
    assert(isNonEmptyString(command), 'startLongRun: command must be a non-empty string');
    assert(Array.isArray(args) && args.every((arg) => typeof arg === 'string'), 'startLongRun: args must be an array of strings');
    assert(isNonEmptyString(cwd), 'startLongRun: cwd must be a non-empty string');
    // The message must not show a value.
    assert(isPlainObject(env), 'startLongRun: env must be a plain object');
    assert(Number.isInteger(timeoutMs) && timeoutMs > 0, 'startLongRun: timeoutMs must be a positive integer');

    const started = clock.now();

    let stdout = '';
    let stderr = '';
    let outcome = null;
    let timedOut = false;
    let stopped = false;
    let resolveEnded;

    const ended = new Promise((resolve) => {
        resolveEnded = resolve;
    });

    const child = spawn(command, args, { cwd, env, stdio: [ 'ignore', 'pipe', 'pipe' ] });

    const limit = clock.setTimeout(() => {
        timedOut = true;
        sendKill();
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (text) => {
        stdout += text;
    });

    child.stderr.on('data', (text) => {
        stderr += text;
    });

    // 'close' follows the exit once both streams have ended, so the output
    // is complete. A command that can't be started emits only 'error'.
    child.on('close', (code, signal) => {
        finish({ exitCode: Number.isInteger(code) ? code : null, signal: signal ?? null, startFailure: null });
    });

    child.on('error', (error) => {
        finish({ exitCode: null, signal: null, startFailure: error?.code ?? error?.name ?? 'unknown error' });
    });

    function finish(result) {
        if (outcome) {
            return;
        }

        clock.clearTimeout(limit);

        outcome = Object.freeze({
            ...result,
            timedOut,
            stopped,
            stdout,
            stderr,
            milliseconds: clock.now() - started,
        });

        resolveEnded(outcome);
    }

    function sendKill() {
        if (outcome || !Number.isInteger(child.pid)) {
            return;
        }

        try {
            kill(child.pid, 'SIGKILL');
        } catch (error) {
            // It ended a moment ago, and its 'close' is still to come.
            if (error.code !== 'ESRCH') {
                throw error;
            }
        }
    }

    return {
        settled(milliseconds) {
            assert(Number.isInteger(milliseconds) && milliseconds >= 0, 'LongRun#settled: milliseconds must be a non-negative integer');

            if (outcome) {
                return Promise.resolve(true);
            }

            return new Promise((resolve) => {
                const timer = clock.setTimeout(() => resolve(false), milliseconds);

                ended.then(() => {
                    clock.clearTimeout(timer);
                    resolve(true);
                });
            });
        },

        outcome: () => outcome,

        stop() {
            if (!outcome) {
                stopped = true;
                sendKill();
            }

            return ended;
        },
    };
}
