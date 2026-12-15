import process from 'node:process';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';


const RUNNER = fileURLToPath(new URL('../run-tests.js', import.meta.url));
const TEST_ROOT = fileURLToPath(new URL('./', import.meta.url));
const TEST_V6 = fileURLToPath(new URL('../test-v6', import.meta.url));
const TEST_APP = fileURLToPath(new URL('../test-app', import.meta.url));
const FIXTURE_DIRECTORY = fileURLToPath(new URL('./fixtures/run-tests', import.meta.url));
const FIXTURE_FILE = fileURLToPath(new URL('./fixtures/run-tests/example.slow.test.js', import.meta.url));
const FIXTURE_LISTED = 'test/fixtures/run-tests/example.slow.test.js';
const ALL_COMMAND = 'Run every test with: node run-tests.js --all';
const TIMEOUT = 10000;


describe('run-tests.js', ({ it }) => {

    // Only invocations that fail before any test file is imported are
    // exercised: a nested run of real tests would recurse into this file.
    it('rejects a pathname outside the test root', async () => {
        const { code, stderr } = await runRunner([ TEST_V6 ]);

        assertEqual(1, code);
        assertMatches('Test pathname is outside the test root.', stderr);
        assertMatches('Usage: node run-tests.js', stderr);
    }, { timeout: TIMEOUT });

    it('rejects an unknown flag with the usage text', async () => {
        const { code, stderr } = await runRunner([ '--everything' ]);

        assertEqual(1, code);
        assertMatches('--all', stderr);
        assertMatches('--list', stderr);
    }, { timeout: TIMEOUT });

    // The integration suite has its own runner and needs a running target.
    it('rejects the integration suite in test-app/', async () => {
        const { code, stderr } = await runRunner([ TEST_APP ]);

        assertEqual(1, code);
        assertMatches('Test pathname is outside the test root.', stderr);
    }, { timeout: TIMEOUT });

    it('fails when the selection holds no test files', async () => {
        const { code, stderr } = await runRunner([ '--skip', TEST_ROOT ]);

        assertEqual(1, code);
        assertMatches('No test files found under', stderr);
    }, { timeout: TIMEOUT });

    // The rest select through --list, which imports nothing, so no run nests.
    it('leaves slow files out of a run with no pathname, and says so', async () => {
        const { code, stdout } = await runRunner([ '--list' ]);

        assertEqual(0, code);
        assertMatches('test/run-tests.test.js', stdout);
        assertEqual(false, listedFiles(stdout).includes(FIXTURE_LISTED));
        // The count grows with the repository's own slow files.
        assertMatches(/Left out \d+ slow test files?:/, stdout);
        assertMatches(`  ${ FIXTURE_LISTED }`, stdout);
        assertMatches(ALL_COMMAND, stdout);
    }, { timeout: TIMEOUT });

    it('lists slow files with --all, and prints no notice', async () => {
        const { code, stdout } = await runRunner([ '--list', '--all' ]);

        assertEqual(0, code);
        assert(listedFiles(stdout).includes(FIXTURE_LISTED));
        assertEqual(false, stdout.includes('Left out'));
        assertEqual(false, stdout.includes(ALL_COMMAND));
    }, { timeout: TIMEOUT });

    it('runs slow files under a named directory', async () => {
        const { code, stdout } = await runRunner([ '--list', FIXTURE_DIRECTORY ]);

        assertEqual(0, code);
        assertEqual(FIXTURE_LISTED, stdout.trim());
    }, { timeout: TIMEOUT });

    it('runs a named slow file', async () => {
        const { code, stdout } = await runRunner([ '--list', FIXTURE_FILE ]);

        assertEqual(0, code);
        assertEqual(FIXTURE_LISTED, stdout.trim());
    }, { timeout: TIMEOUT });

    it('applies --skip before the slow-file rule', async () => {
        const { code, stdout } = await runRunner([ '--list', '--all', '--skip', FIXTURE_DIRECTORY ]);

        assertEqual(0, code);
        assertEqual(false, listedFiles(stdout).includes(FIXTURE_LISTED));
        assertEqual(false, stdout.includes('Left out'));
    }, { timeout: TIMEOUT });
});


// The file list ends at the first blank line, where the notice begins.
function listedFiles(stdout) {
    return stdout.split(/\r?\n\r?\n/)[0].split(/\r?\n/).filter(Boolean);
}


function runRunner(args) {
    const runtimeArgs = process.versions.deno ? [ 'run', '-A' ] : [];

    return new Promise((resolve) => {
        execFile(process.execPath, [ ...runtimeArgs, RUNNER, ...args ], (error, stdout, stderr) => {
            resolve({ code: error ? error.code : 0, stdout, stderr });
        });
    });
}
