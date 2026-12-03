import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe } from 'kixx-test';
import { assert, assertEqual } from '../../lib/vendor/kixx-assert/mod.js';

import { runProcess } from '../../lib/run-process.js';
import captureOutput from '../helpers/capture-output.js';


// A child process that does what the test tells it, after the caller has
// attached its listeners.
function makeFakeSpawn(behave) {
    const spawned = [];

    function spawn(command, args, options) {
        const child = new EventEmitter();

        child.stdout = new PassThrough();
        child.stderr = new PassThrough();

        spawned.push({ command, args, options });

        setTimeout(() => behave(child), 0);

        return child;
    }

    spawn.spawned = spawned;

    return spawn;
}

function exitWith(code, { stdout = '', stderr = '', signal = null } = {}) {
    return (child) => {
        child.stdout.end(stdout);
        child.stderr.end(stderr);
        child.emit('close', code, signal);
    };
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('runProcess', ({ it }) => {
    it('spawns the command with its arguments, cwd, env, and shell, reading no stdin', async () => {
        const spawn = makeFakeSpawn(exitWith(0));
        const env = { PATH: '/bin' };

        await runProcess({ command: 'git', args: [ 'init' ], cwd: '/projects/site', env, shell: true, spawn });

        const [ { command, args, options } ] = spawn.spawned;

        assertEqual('git', command);
        assertEqual('init', args.join(' '));
        assertEqual('/projects/site', options.cwd);
        assert(options.env === env, 'passes the env');
        assertEqual(true, options.shell);
        assertEqual('ignore,pipe,pipe', options.stdio.join(','));
    });

    it('does not use a shell unless asked', async () => {
        const spawn = makeFakeSpawn(exitWith(0));

        await runProcess({ command: 'git', cwd: '/', spawn });

        assertEqual(false, spawn.spawned[0].options.shell);
        assertEqual(0, spawn.spawned[0].args.length);
    });

    it('streams the child\'s output to the given streams', async () => {
        const spawn = makeFakeSpawn(exitWith(0, { stdout: 'out text\n', stderr: 'err text\n' }));
        const stdout = captureOutput();
        const stderr = captureOutput();

        const result = await runProcess({ command: 'npm', cwd: '/', stdout, stderr, spawn });

        assertEqual(0, result.exitCode);
        assertEqual('', result.stdoutText);
        assertEqual('out text\n', stdout.chunks.join(''));
        assertEqual('err text\n', stderr.chunks.join(''));
    });

    it('captures stdout instead of streaming it when asked', async () => {
        const spawn = makeFakeSpawn(exitWith(0, { stdout: 'abc123\n' }));
        const stdout = captureOutput();

        const result = await runProcess({ command: 'git', cwd: '/', captureStdout: true, stdout, spawn });

        assertEqual('abc123\n', result.stdoutText);
        assertEqual('', stdout.chunks.join(''));
    });

    it('captures stdout as its exact bytes when asked, across chunks', async () => {
        // 0xff and a lone 0xc3 are not UTF-8: decoding would replace them.
        const spawn = makeFakeSpawn((child) => {
            child.stdout.write(Uint8Array.of(0x61, 0xff, 0x00));
            child.stdout.end(Uint8Array.of(0xc3, 0x0a));
            child.stderr.end();
            child.emit('close', 0, null);
        });
        const stdout = captureOutput();

        const result = await runProcess({ command: 'git', cwd: '/', captureStdoutBytes: true, stdout, spawn });

        assertEqual(0, result.exitCode);
        assertEqual('', result.stdoutText);
        assertEqual('Uint8Array', Object.getPrototypeOf(result.stdoutBytes).constructor.name);
        assertEqual('97,255,0,195,10', Array.from(result.stdoutBytes).join(','));
        assertEqual('', stdout.chunks.join(''));
    });

    it('captures no bytes as an empty array', async () => {
        const spawn = makeFakeSpawn(exitWith(1));

        const result = await runProcess({ command: 'git', cwd: '/', captureStdoutBytes: true, spawn });

        assertEqual(1, result.exitCode);
        assertEqual(0, result.stdoutBytes.length);
    });

    it('adds no bytes to the result unless asked', async () => {
        const spawn = makeFakeSpawn(exitWith(0, { stdout: 'abc\n' }));

        const result = await runProcess({ command: 'git', cwd: '/', captureStdout: true, spawn });

        assert(!Object.hasOwn(result, 'stdoutBytes'), 'no stdoutBytes key');
    });

    it('still streams stderr as text while capturing bytes', async () => {
        const spawn = makeFakeSpawn(exitWith(128, { stdout: 'abc', stderr: 'fatal: no\n' }));
        const stderr = captureOutput();

        const result = await runProcess({ command: 'git', cwd: '/', captureStdoutBytes: true, stderr, spawn });

        assertEqual(128, result.exitCode);
        assertEqual('fatal: no\n', stderr.chunks.join(''));
        assertEqual('abc', new TextDecoder().decode(result.stdoutBytes));
    });

    it('drops output when no stream is given', async () => {
        const spawn = makeFakeSpawn(exitWith(0, { stdout: 'dropped\n', stderr: 'dropped\n' }));

        const result = await runProcess({ command: 'git', cwd: '/', spawn });

        assertEqual(0, result.exitCode);
    });

    it('resolves a non-zero exit code', async () => {
        const spawn = makeFakeSpawn(exitWith(128, { stderr: 'fatal\n' }));

        const result = await runProcess({ command: 'git', cwd: '/', spawn });

        assertEqual(128, result.exitCode);
    });

    it('resolves exit code 1 for a child killed by a signal', async () => {
        const spawn = makeFakeSpawn(exitWith(null, { signal: 'SIGTERM' }));

        const result = await runProcess({ command: 'git', cwd: '/', spawn });

        assertEqual(1, result.exitCode);
    });

    it('resolves notFound when the program does not exist', async () => {
        const spawn = makeFakeSpawn((child) => {
            child.emit('error', Object.assign(new Error('spawn npm ENOENT'), { code: 'ENOENT' }));
            child.emit('close', -2, null);
        });

        const result = await runProcess({ command: 'npm', cwd: '/', spawn });

        assertEqual(true, result.notFound);
        assertEqual(undefined, result.exitCode);
    });

    it('rejects for any other spawn error', async () => {
        const spawn = makeFakeSpawn((child) => {
            child.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
        });

        const caught = await catchAsyncError(() => runProcess({ command: 'git', cwd: '/', spawn }));

        assert(caught, 'expected an error');
        assertEqual('EACCES', caught.code);
    });

    it('rejects when spawn throws', async () => {
        const spawn = () => {
            throw new TypeError('bad arguments');
        };

        const caught = await catchAsyncError(() => runProcess({ command: 'git', cwd: '/', spawn }));

        assertEqual('TypeError', caught?.name);
    });

    // git is part of the development environment, so these run for real.
    it('runs a real program and captures its output', async () => {
        const result = await runProcess({ command: 'git', args: [ '--version' ], cwd: '.', captureStdout: true });

        assertEqual(0, result.exitCode);
        assert(result.stdoutText.startsWith('git version '), result.stdoutText);
    });

    it('runs a real program and captures its output as bytes', async () => {
        const result = await runProcess({ command: 'git', args: [ '--version' ], cwd: '.', captureStdoutBytes: true });

        assertEqual(0, result.exitCode);
        assertEqual('', result.stdoutText);
        assert(result.stdoutBytes instanceof Uint8Array, 'a Uint8Array');
        assert(new TextDecoder().decode(result.stdoutBytes).startsWith('git version '), 'git\'s version');
    });

    it('resolves notFound for a real program that does not exist', async () => {
        const result = await runProcess({ command: 'kixx-dev-no-such-program', cwd: '.' });

        assertEqual(true, result.notFound);
    });
});
