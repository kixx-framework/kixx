import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import util from 'node:util';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';

import { runCommand } from '../../../../test-app/test/test-helpers/run-command.js';


// How the runtime this suite runs on takes a one-line script.
const EVALUATE = process.versions.deno ? [ 'eval' ] : [ '-e' ];

// A value the child gets in its environment and must never be seen again.
const SECRET = `secret-${ crypto.randomUUID() }`;


// Each case runs the current runtime with a one-line script: a real child
// process, on this machine, with no network.
describe('test-app/test/test-helpers/run-command.js', ({ before, after, it }) => {
    let directory;

    before(async () => {
        // The child reports its working directory with its links resolved.
        directory = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-run-command-')));
    });

    after(async () => {
        await fsp.rm(directory, { recursive: true, force: true });
    });

    function run(script, options = {}) {
        return runCommand({
            command: process.execPath,
            args: [ ...EVALUATE, script ],
            cwd: directory,
            env: { ...process.env, RUN_COMMAND_SECRET: SECRET },
            ...options,
        });
    }

    async function catchRejection(promise) {
        try {
            await promise;
        } catch (error) {
            return error;
        }

        return null;
    }

    it('resolves the exit code and both streams', async () => {
        const result = await run('console.log("to stdout"); console.error("to stderr"); process.exit(3);');

        assertEqual(3, result.exitCode);
        assertEqual('to stdout\n', result.stdout);
        assertEqual('to stderr\n', result.stderr);
    });

    it('resolves an exit code of 0 with empty streams', async () => {
        const result = await run('');

        assertEqual(0, result.exitCode);
        assertEqual('', result.stdout);
        assertEqual('', result.stderr);
    });

    it('runs the command in the directory given', async () => {
        const result = await run('console.log(process.cwd());');

        assertEqual(`${ directory }\n`, result.stdout);
    });

    it('gives the child the environment given, and returns none of it', async () => {
        const result = await run('console.log(process.env.RUN_COMMAND_SECRET.length);');

        assertEqual(`${ SECRET.length }\n`, result.stdout);
        assertEqual('exitCode,stderr,stdout', Object.keys(result).sort().join(','));
        assertFalsy(util.inspect(result).includes(SECRET));
    });

    it('gives the child the input given on stdin, and returns none of it', async () => {
        const script = 'let text = ""; process.stdin.setEncoding("utf8"); '
            + 'process.stdin.on("data", (chunk) => { text += chunk; }); '
            + 'process.stdin.on("end", () => { console.log(text === process.env.RUN_COMMAND_SECRET + "\\n"); });';

        const result = await run(script, { input: `${ SECRET }\n` });

        assertEqual('true\n', result.stdout);
        assertFalsy(util.inspect(result).includes(SECRET));
    });

    it('gives the child an empty stdin that is not a terminal when no input is given', async () => {
        const script = 'let length = 0; process.stdin.on("data", (chunk) => { length += chunk.length; }); '
            + 'process.stdin.on("end", () => { console.log(Boolean(process.stdin.isTTY), length); });';

        const result = await run(script);

        assertEqual('false 0\n', result.stdout);
    });

    it('resolves when the child exits without reading its input', async () => {
        const result = await run('process.exit(4);', { input: 'x'.repeat(1024 * 1024) });

        assertEqual(4, result.exitCode);
    });

    it('refuses input that is not a string, and shows no value in the message', () => {
        let error = null;

        try {
            runCommand({ command: process.execPath, cwd: directory, env: {}, input: [ SECRET ] });
        } catch (caught) {
            error = caught;
        }

        assert(error, 'expected a throw');
        assertMatches('input must be a string', error.message);
        assertFalsy(error.message.includes(SECRET));
    });

    it('gives the child nothing but the environment given', async () => {
        const result = await run('console.log(typeof process.env.RUN_COMMAND_SECRET);', { env: { PATH: process.env.PATH ?? '' } });

        assertEqual('undefined\n', result.stdout);
    });

    // The rejection comes from the child's own exit event, so the child has
    // ended when it arrives.
    it('kills the command at the timeout, and rejects with what it wrote', async () => {
        const started = Date.now();
        const error = await catchRejection(run('console.log("started"); setTimeout(() => {}, 60000);', { timeout: 1000 }));
        const elapsed = Date.now() - started;

        assert(error, 'expected a rejection');
        assertEqual('CommandTimedOut', error.code);
        assertMatches('did not exit within 1000 ms and was killed', error.message);
        assertMatches(process.execPath, error.message);
        assertEqual('started\n', error.stdout);
        assertEqual('', error.stderr);
        assert(elapsed >= 1000 && elapsed < 5000, `rejected after ${ elapsed } ms`);
        assertFalsy(util.inspect(error).includes(SECRET));
    });

    it('rejects with a clear message when the command does not exist', async () => {
        const command = path.join(directory, 'no-such-command');

        const error = await catchRejection(runCommand({
            command,
            cwd: directory,
            env: { ...process.env, RUN_COMMAND_SECRET: SECRET },
        }));

        assert(error, 'expected a rejection');
        assertEqual('CommandNotFound', error.code);
        assertMatches(`The command "${ command }" was not found`, error.message);
        assertFalsy(util.inspect(error).includes(SECRET));
    });

    it('rejects when a signal ends the command', async () => {
        const error = await catchRejection(run('process.kill(process.pid, "SIGKILL");'));

        assert(error, 'expected a rejection');
        assertMatches('was ended by the signal SIGKILL', error.message);
    });

    it('refuses a call with no environment, and shows no value in the message', () => {
        let error = null;

        try {
            runCommand({ command: process.execPath, cwd: directory, env: SECRET });
        } catch (caught) {
            error = caught;
        }

        assert(error, 'expected a throw');
        assertEqual('AssertionError', error.name);
        assertMatches('env must be a plain object', error.message);
        assertFalsy(error.message.includes(SECRET));
    });
}, { timeout: 10000 });
