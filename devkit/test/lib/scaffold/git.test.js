import { describe } from 'kixx-test';
import { assert, assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';

import {
    addRemote,
    checkGitReady,
    commitAll,
    initRepository,
    parseGitVersion,
    pushMain,
    redactUrl,
} from '../../../lib/scaffold/git.js';
import captureOutput from '../../helpers/capture-output.js';
import createFakeRunProcess from '../../helpers/fake-run-process.js';


const DIRECTORY = '/projects/my-site';

function describeCalls(runProcess) {
    return runProcess.calls.map(({ command, args, cwd }) => `${ cwd }: ${ command } ${ args.join(' ') }`);
}

// Fails only the call whose arguments start with `prefix`.
function failOn(prefix, result) {
    return ({ args }) => (args.join(' ').startsWith(prefix) ? result : {});
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


// SCAF-6: new initializes git with an initial commit on main, and pushes
// it to a given repository.
describe('checkGitReady', ({ it }) => {
    it('is ready when git runs and both identities resolve, checking in cwd', async () => {
        const runProcess = createFakeRunProcess();

        const result = await checkGitReady({ cwd: '/projects', runProcess });

        assertEqual(true, result.ready);
        assertEqual(
            [
                '/projects: git --version',
                '/projects: git var GIT_AUTHOR_IDENT',
                '/projects: git var GIT_COMMITTER_IDENT',
            ].join('\n'),
            describeCalls(runProcess).join('\n'),
        );
    });

    it('captures what it runs, so an identity is never printed', async () => {
        const runProcess = createFakeRunProcess();

        await checkGitReady({ cwd: '/projects', runProcess });

        for (const call of runProcess.calls) {
            assertEqual(true, call.captureStdout);
            assertEqual(undefined, call.stdout);
            assertEqual(undefined, call.stderr);
        }
    });

    it('reports git-missing when git is not found', async () => {
        const runProcess = createFakeRunProcess(() => ({ notFound: true }));

        const result = await checkGitReady({ cwd: '/projects', runProcess });

        assertEqual(false, result.ready);
        assertEqual('git-missing', result.reason);
        assertEqual(1, runProcess.calls.length);
    });

    it('reports git-missing when git --version fails', async () => {
        const runProcess = createFakeRunProcess(failOn('--version', { exitCode: 1 }));

        assertEqual('git-missing', (await checkGitReady({ cwd: '/projects', runProcess })).reason);
    });

    it('reports git-too-old, with the version, below 2.28', async () => {
        const runProcess = createFakeRunProcess(failOn('--version', { stdoutText: 'git version 2.25.1\n' }));

        const result = await checkGitReady({ cwd: '/projects', runProcess });

        assertEqual(false, result.ready);
        assertEqual('git-too-old', result.reason);
        assertEqual('2.25.1', result.version);
        assertEqual(1, runProcess.calls.length);
    });

    it('is ready at 2.28 and later, and when the version can\'t be read', async () => {
        for (const stdoutText of [ 'git version 2.28.0\n', 'git version 2.39.3 (Apple Git-146)\n', 'git version 3.0\n', 'something else\n' ]) {
            const runProcess = createFakeRunProcess(failOn('--version', { stdoutText }));

            assertEqual(true, (await checkGitReady({ cwd: '/projects', runProcess })).ready, stdoutText);
        }
    });

    it('reports identity-missing when the author identity is not set', async () => {
        const runProcess = createFakeRunProcess(failOn('var GIT_AUTHOR_IDENT', { exitCode: 128 }));

        const result = await checkGitReady({ cwd: '/projects', runProcess });

        assertEqual(false, result.ready);
        assertEqual('identity-missing', result.reason);
    });

    it('reports identity-missing when only the committer identity is not set', async () => {
        const runProcess = createFakeRunProcess(failOn('var GIT_COMMITTER_IDENT', { exitCode: 128 }));

        assertEqual('identity-missing', (await checkGitReady({ cwd: '/projects', runProcess })).reason);
    });
});

describe('parseGitVersion', ({ it }) => {
    it('reads the numbers from git --version output', () => {
        assertEqual('2,39,3', parseGitVersion('git version 2.39.3 (Apple Git-146)\n').join(','));
        assertEqual('2,28', parseGitVersion('git version 2.28.windows.1').join(','));
        assertEqual(null, parseGitVersion(''));
    });
});

describe('initRepository', ({ it }) => {
    it('runs git init with main as the first branch, in the directory, streaming to the given streams', async () => {
        const stdout = captureOutput();
        const stderr = captureOutput();
        const runProcess = createFakeRunProcess(({ args }) => (args[0] === 'init' ? { writeStdout: 'Initialized empty Git repository\n' } : {}));

        await initRepository({ directory: DIRECTORY, runProcess, stdout, stderr });

        assertEqual(
            `${ DIRECTORY }: git init --initial-branch=main\n${ DIRECTORY }: git symbolic-ref HEAD refs/heads/main`,
            describeCalls(runProcess).join('\n'),
        );
        assertEqual('Initialized empty Git repository\n', stdout.chunks.join(''));
        assert(runProcess.calls[0].stderr === stderr, 'passes stderr');
    });

    it('throws with step init and the exit code when git init fails', async () => {
        const runProcess = createFakeRunProcess(() => ({ exitCode: 129 }));

        const error = await catchAsyncError(() => initRepository({ directory: DIRECTORY, runProcess }));

        assertEqual('init', error.step);
        assertEqual(129, error.exitCode);
        assertEqual('git init --initial-branch=main failed with exit code 129.', error.message);
    });

    it('throws with step init when git is not found', async () => {
        const runProcess = createFakeRunProcess(() => ({ notFound: true }));

        const error = await catchAsyncError(() => initRepository({ directory: DIRECTORY, runProcess }));

        assertEqual('init', error.step);
        assertEqual(null, error.exitCode);
        assert(error.message.includes('git was not found'), error.message);
    });
});

describe('commitAll', ({ it }) => {
    it('stages everything, commits with the message, and resolves the commit id', async () => {
        const runProcess = createFakeRunProcess(({ args }) => {
            return args[0] === 'rev-parse' ? { stdoutText: '0123456789abcdef0123456789abcdef01234567\n' } : {};
        });

        const commitId = await commitAll({ directory: DIRECTORY, message: 'Create my-site', runProcess });

        assertEqual('0123456789abcdef0123456789abcdef01234567', commitId);
        assertEqual(
            [
                `${ DIRECTORY }: git add -A`,
                `${ DIRECTORY }: git commit -m Create my-site`,
                `${ DIRECTORY }: git rev-parse HEAD`,
            ].join('\n'),
            describeCalls(runProcess).join('\n'),
        );

        // The message is one argument, never split by a shell.
        assertEqual('Create my-site', runProcess.calls[1].args[2]);
        assertEqual(true, runProcess.calls[2].captureStdout);
    });

    it('throws with step add when staging fails, and commits nothing', async () => {
        const runProcess = createFakeRunProcess(failOn('add', { exitCode: 128 }));

        const error = await catchAsyncError(() => commitAll({ directory: DIRECTORY, message: 'x', runProcess }));

        assertEqual('add', error.step);
        assertEqual(128, error.exitCode);
        assertEqual(1, runProcess.calls.length);
    });

    it('throws with step commit when the commit fails', async () => {
        const runProcess = createFakeRunProcess(failOn('commit', { exitCode: 1 }));

        const error = await catchAsyncError(() => commitAll({ directory: DIRECTORY, message: 'x', runProcess }));

        assertEqual('commit', error.step);
        assertEqual(1, error.exitCode);
        assertEqual(2, runProcess.calls.length);
    });
});

describe('addRemote', ({ it }) => {
    it('adds the URL as origin', async () => {
        const runProcess = createFakeRunProcess();
        const url = 'https://github.com/example/my-site.git';

        await addRemote({ directory: DIRECTORY, url, runProcess });

        assertEqual(`${ DIRECTORY }: git remote add origin ${ url }`, describeCalls(runProcess).join('\n'));
    });

    it('throws with step remote, and never puts credentials from the URL in the message', async () => {
        const runProcess = createFakeRunProcess(() => ({ exitCode: 3 }));
        const url = 'https://someone:ghp_secret@github.com/example/my-site.git';

        const error = await catchAsyncError(() => addRemote({ directory: DIRECTORY, url, runProcess }));

        assertEqual('remote', error.step);
        assertEqual(3, error.exitCode);
        assert(!error.message.includes('ghp_secret'), error.message);
        assert(!error.message.includes('someone'), error.message);
        assert(error.message.includes('github.com/example/my-site.git'), error.message);
    });
});

describe('pushMain', ({ it }) => {
    it('pushes main to origin and sets the upstream, streaming git\'s output', async () => {
        const stderr = captureOutput();
        const runProcess = createFakeRunProcess(() => ({ writeStderr: 'To github.com:example/my-site.git\n' }));

        await pushMain({ directory: DIRECTORY, interactive: true, runProcess, stderr });

        assertEqual(`${ DIRECTORY }: git push -u origin main`, describeCalls(runProcess).join('\n'));
        assertEqual('To github.com:example/my-site.git\n', stderr.chunks.join(''));
        assertEqual(undefined, runProcess.calls[0].env);
    });

    it('turns off git\'s and ssh\'s prompts unless interactive', async () => {
        const runProcess = createFakeRunProcess(failOn('config', { exitCode: 1 }));

        await pushMain({ directory: DIRECTORY, env: { PATH: '/bin' }, runProcess });

        const { env } = runProcess.calls.at(-1);

        assertEqual(`${ DIRECTORY }: git push -u origin main`, describeCalls(runProcess).at(-1));
        assertEqual('/bin', env.PATH);
        assertEqual('0', env.GIT_TERMINAL_PROMPT);
        assertEqual('ssh -o BatchMode=yes', env.GIT_SSH_COMMAND);
    });

    it('adds BatchMode to a configured core.sshCommand', async () => {
        const runProcess = createFakeRunProcess(failOn('config', { stdoutText: 'ssh -i ~/.ssh/deploy\n' }));

        await pushMain({ directory: DIRECTORY, env: {}, runProcess });

        assertEqual('ssh -i ~/.ssh/deploy -o BatchMode=yes', runProcess.calls.at(-1).env.GIT_SSH_COMMAND);
    });

    it('leaves a GIT_SSH_COMMAND the user set alone', async () => {
        const runProcess = createFakeRunProcess();

        await pushMain({ directory: DIRECTORY, env: { GIT_SSH_COMMAND: 'my-ssh' }, runProcess });

        assertEqual(1, runProcess.calls.length);
        assertEqual('my-ssh', runProcess.calls[0].env.GIT_SSH_COMMAND);
        assertEqual('0', runProcess.calls[0].env.GIT_TERMINAL_PROMPT);
    });

    it('throws with step push and the exit code when the push fails', async () => {
        const runProcess = createFakeRunProcess(({ args }) => (args[0] === 'push' ? { exitCode: 128 } : {}));

        const error = await catchAsyncError(() => pushMain({ directory: DIRECTORY, runProcess }));

        assertEqual('Error', error.name);
        assertEqual('push', error.step);
        assertEqual(128, error.exitCode);
    });
});

describe('redactUrl', ({ it }) => {
    it('replaces the user name and password of an http(s) URL', () => {
        assertEqual('https://***@github.com/a/b.git', redactUrl('https://me:token@github.com/a/b.git'));
        assertEqual('https://***@github.com/a/b.git', redactUrl('https://token@github.com/a/b.git'));
    });

    it('keeps the user name of an ssh URL, replacing only a password', () => {
        assertEqual('ssh://git@github.com/a/b.git', redactUrl('ssh://git@github.com/a/b.git'));
        assertEqual('ssh://git:***@github.com/a/b.git', redactUrl('ssh://git:secret@github.com/a/b.git'));
    });

    it('leaves a URL without credentials, and an scp-style address, as they are', () => {
        assertEqual('https://github.com/a/b.git', redactUrl('https://github.com/a/b.git'));
        assertEqual('git@github.com:a/b.git', redactUrl('git@github.com:a/b.git'));
    });
});
