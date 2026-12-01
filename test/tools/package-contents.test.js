import process from 'node:process';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import { REQUIRED_FILES, REQUIRED_PREFIX, checkPackageContents } from '../../tools/lib/package-contents.js';


const CLI = fileURLToPath(new URL('../../tools/check-package-contents.js', import.meta.url));
const VERSION = '7.0.0-alpha.0';
// Not a README.md: the JSR check is a substring match, and a nested
// README.md would hide a missing top-level one.
const THEME_FILE = `${ REQUIRED_PREFIX }pages/page.json`;

function makePack({ name = 'kixx-dev', version = VERSION, omit = null, sizes = {} } = {}) {
    const paths = [ ...REQUIRED_FILES, THEME_FILE, 'package.json' ].filter((filePath) => filePath !== omit);
    const files = paths.map((filePath) => ({ path: filePath, size: sizes[filePath] || 100, mode: 420 }));
    const unpackedSize = files.reduce((total, file) => total + file.size, 0);
    return [ { name, version, files, unpackedSize } ];
}

function makeJsrText({ omit = null } = {}) {
    return [ ...REQUIRED_FILES, THEME_FILE ]
        .filter((filePath) => filePath !== omit)
        .map((filePath) => `   file:///home/runner/work/kixx/kixx/devkit/${ filePath }`)
        .join('\n');
}


describe('checkPackageContents (CLI-1)', ({ it }) => {

    it('passes a complete package and reports its size', () => {
        const { problems, report } = checkPackageContents({ pack: makePack(), jsrText: makeJsrText(), version: VERSION });

        assertEqual(0, problems.length, problems.join('; '));
        assert(report.some((line) => line.startsWith('npm: 10 files, 1000 bytes')), report.join('\n'));
        assert(report.some((line) => line.startsWith('npm: largest file')), 'reports the largest file');
        assert(report.some((line) => line.startsWith('jsr: found kixx-dev.js')), 'reports the JSR paths');
    });

    it('skips the JSR half without JSR text', () => {
        const { problems, report } = checkPackageContents({ pack: makePack(), version: VERSION });

        assertEqual(0, problems.length);
        assert(!report.some((line) => line.startsWith('jsr:')), 'no JSR report');
    });

    it('reports each required file missing from the npm list', () => {
        for (const filePath of [ ...REQUIRED_FILES, THEME_FILE ]) {
            const { problems } = checkPackageContents({ pack: makePack({ omit: filePath }), version: VERSION });
            assertEqual(1, problems.length, filePath);
            assert(problems[0].includes(filePath === THEME_FILE ? REQUIRED_PREFIX : filePath), problems[0]);
        }
    });

    it('reports each required file missing from the JSR dry run', () => {
        for (const filePath of [ ...REQUIRED_FILES, THEME_FILE ]) {
            const { problems } = checkPackageContents({ pack: makePack(), jsrText: makeJsrText({ omit: filePath }), version: VERSION });
            assertEqual(1, problems.length, filePath);
            assert(problems[0].startsWith('the JSR dry run'), problems[0]);
        }
    });

    it('reports a wrong name or version', () => {
        const { problems } = checkPackageContents({ pack: makePack({ name: 'create-kixx', version: '7.0.0' }), version: VERSION });

        assertEqual(2, problems.length);
        assert(problems[0].includes('"create-kixx"'), problems[0]);
        assert(problems[1].includes('"7.0.0"'), problems[1]);
    });

    it('reports a total over the limit', () => {
        const { problems } = checkPackageContents({ pack: makePack(), version: VERSION, maxTotalBytes: 999 });

        assertEqual(1, problems.length);
        assert(problems[0].includes('unpacks to 1000 bytes'), problems[0]);
    });

    it('reports a file over the limit', () => {
        const pack = makePack({ sizes: { 'payload/index.json': 3 * 1024 * 1024 } });
        const { problems } = checkPackageContents({ pack, version: VERSION });

        assertEqual(1, problems.length);
        assert(problems[0].startsWith('payload/index.json is 3145728 bytes'), problems[0]);
    });

    it('refuses input that is not one package', () => {
        const { problems } = checkPackageContents({ pack: [], version: VERSION });
        assertEqual(1, problems.length);
    });
});


describe('check-package-contents.js usage', ({ it }) => {

    it('exits 2 without --npm', async () => {
        const code = await new Promise((resolve) => {
            // Deno needs its run subcommand; the usage check reads no file.
            const runtimeArgs = typeof globalThis.Deno === 'undefined' ? [] : [ 'run' ];
            execFile(process.execPath, [ ...runtimeArgs, CLI, '--jsr', 'x.txt' ], (error) => resolve(error ? error.code : 0));
        });

        assertEqual(2, code);
    }, { timeout: 10000 });
});
