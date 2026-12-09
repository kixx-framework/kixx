import fs from 'node:fs';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';


const RUNNER = fileURLToPath(new URL('../../test-app/run-tests.js', import.meta.url));
const INTEGRATION_TEST_ROOT = fileURLToPath(new URL('../../test-app/test', import.meta.url));
const TIMEOUT = 10000;


describe('test-app/run-tests.js', ({ it }) => {

    // The runner starts its run when it is imported, so its targets are read
    // from its source. The Cloudflare address is the test app's Worker on
    // the operator's test account.
    it('names the test app\'s Worker as the Cloudflare target', () => {
        const source = fs.readFileSync(RUNNER, 'utf8');
        const targets = source.slice(source.indexOf('const NAMED_TARGET_BASE_URLS'));

        assertMatches("[ 'cloudflare', 'https://kixx-test-app.kixx.workers.dev/' ],", targets.slice(0, targets.indexOf(']);')));
    });

    // Only invocations that fail before any test file is imported are
    // exercised, so nothing here ever contacts a target.
    it('requires a base URL', async () => {
        const { code, stderr } = await runRunner([]);

        assertEqual(1, code);
        assertMatches('INTEGRATION_TESTS_BASE_URL', stderr);
        assertMatches('Usage: node test-app/run-tests.js', stderr);
    }, { timeout: TIMEOUT });

    it('rejects the root credential options, which no longer exist', async () => {
        const { code, stderr } = await runRunner([ '--username', 'x' ]);

        assertEqual(1, code);
        assertMatches("Unknown option '--username'", stderr);
    }, { timeout: TIMEOUT });

    it('fails when the selection holds no test files', async () => {
        const { code, stderr } = await runRunner([
            '--base-url',
            'http://127.0.0.1:9/',
            '--skip',
            INTEGRATION_TEST_ROOT,
        ]);

        assertEqual(1, code);
        assertMatches('No test files found under', stderr);
    }, { timeout: TIMEOUT });

    // With the whole suite skipped, the runner fails only after it has
    // resolved its target: an unknown option, or no base URL, fails first.
    it('takes --deno as a named target', async () => {
        const { code, stderr } = await runRunner([ '--deno', '--skip', INTEGRATION_TEST_ROOT ]);

        assertEqual(1, code);
        assertMatches('No test files found under', stderr);
    }, { timeout: TIMEOUT });

    it('refuses two target options, and names --deno among them', async () => {
        const { code, stderr } = await runRunner([ '--deno', '--nodejs' ]);

        assertEqual(1, code);
        assertMatches('--base-url, --local, --cloudflare, --nodejs, or --deno', stderr);
    }, { timeout: TIMEOUT });
});


function runRunner(args) {
    const runtimeArgs = process.versions.deno ? [ 'run', '-A' ] : [];

    // A target set in the developer's shell must not reach the child: these
    // cases are about what the runner does when it is given none.
    const env = Object.fromEntries(
        Object.entries(process.env).filter(([ name ]) => !name.startsWith('INTEGRATION_TESTS_')),
    );

    return new Promise((resolve) => {
        execFile(process.execPath, [ ...runtimeArgs, RUNNER, ...args ], { env }, (error, stdout, stderr) => {
            resolve({ code: error ? error.code : 0, stdout, stderr });
        });
    });
}
