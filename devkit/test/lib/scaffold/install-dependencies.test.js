import { describe } from 'kixx-test';
import { assert, assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';

import { installDependencies } from '../../../lib/scaffold/install-dependencies.js';
import captureOutput from '../../helpers/capture-output.js';
import createFakeRunProcess from '../../helpers/fake-run-process.js';


const DIRECTORY = '/projects/my-site';
const DENO = '/usr/local/bin/deno';

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


// R8, OP4: new installs the project's dev dependencies with the runtime it
// runs on.
describe('installDependencies', ({ it }) => {
    it('runs npm install in the project under Node.js', async () => {
        const runProcess = createFakeRunProcess();

        const result = await installDependencies({ directory: DIRECTORY, isDeno: false, platform: 'linux', runProcess });

        assertEqual('npm install', result.command);

        const [ call ] = runProcess.calls;

        assertEqual('npm', call.command);
        assertEqual('install --no-audit --no-fund', call.args.join(' '));
        assertEqual(DIRECTORY, call.cwd);
        assertEqual(false, call.shell);
    });

    it('runs npm through a shell on Windows', async () => {
        const runProcess = createFakeRunProcess();

        await installDependencies({ directory: DIRECTORY, isDeno: false, platform: 'win32', runProcess });

        assertEqual(true, runProcess.calls[0].shell);
    });

    it('runs the Deno binary\'s install under Deno, with its default lockfile behavior', async () => {
        const runProcess = createFakeRunProcess();

        const result = await installDependencies({
            directory: DIRECTORY,
            isDeno: true,
            execPath: DENO,
            platform: 'win32',
            runProcess,
        });

        assertEqual('deno install', result.command);

        const [ call ] = runProcess.calls;

        assertEqual(DENO, call.command);
        assertEqual('install', call.args.join(' '));
        assertEqual(DIRECTORY, call.cwd);
        assertEqual(false, call.shell);
    });

    it('streams the installer\'s output to the given streams', async () => {
        const stdout = captureOutput();
        const stderr = captureOutput();
        const runProcess = createFakeRunProcess(() => ({ writeStdout: 'added 3 packages\n', writeStderr: 'warn\n' }));

        await installDependencies({ directory: DIRECTORY, isDeno: false, runProcess, stdout, stderr });

        assertEqual('added 3 packages\n', stdout.chunks.join(''));
        assertEqual('warn\n', stderr.chunks.join(''));
        assertEqual(undefined, runProcess.calls[0].captureStdout);
    });

    it('throws with step install and the exit code when the install fails', async () => {
        const runProcess = createFakeRunProcess(() => ({ exitCode: 1 }));

        const error = await catchAsyncError(() => installDependencies({ directory: DIRECTORY, isDeno: false, runProcess }));

        assertEqual('install', error.step);
        assertEqual(1, error.exitCode);
        assertEqual('npm install failed with exit code 1.', error.message);
    });

    it('throws with step install when npm is not found', async () => {
        const runProcess = createFakeRunProcess(() => ({ notFound: true }));

        const error = await catchAsyncError(() => installDependencies({ directory: DIRECTORY, isDeno: false, runProcess }));

        assertEqual('install', error.step);
        assertEqual(null, error.exitCode);
        assert(error.message.includes('npm was not found'), error.message);
    });

    it('throws with step install when deno install fails', async () => {
        const runProcess = createFakeRunProcess(() => ({ exitCode: 2 }));

        const error = await catchAsyncError(() => {
            return installDependencies({ directory: DIRECTORY, isDeno: true, execPath: DENO, runProcess });
        });

        assertEqual('install', error.step);
        assertEqual(2, error.exitCode);
        assertEqual('deno install failed with exit code 2.', error.message);
    });
});
