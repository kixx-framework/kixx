import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import { checkPackageContents, JSR_LIMITS, parseDenoPublishDryRun, REQUIRED_FILES } from '../../tools/lib/package-contents.js';


// The shape of `deno publish --dry-run` on stderr, as Deno 2.9.8 writes it.
const DRY_RUN = [
    'Checking for slow types in the public API...',
    'warning[unanalyzable-dynamic-import]: unable to analyze dynamic import',
    '   --> /work/kixx/devkit/lib/project/load-project-tooling.js:167:19',
    '',
    'Simulating publish of @kixx/dev@7.0.0-alpha.0 with files:',
    '   file:///work/kixx/devkit/LICENSE (1.08KB)',
    '   file:///work/kixx/devkit/cli.js (1.11KB)',
    '   file:///work/kixx/devkit/payload/themes/2027/a%20b.css (235.4KB)',
    '   file:///work/kixx/devkit/kixx-dev.js (812B)',
    'Success Dry run complete',
    '',
].join('\n');

const COLORED = DRY_RUN
    .replace('warning[', '\u001b[1m\u001b[33mwarning\u001b[0m[')
    .replace('Success', '\u001b[32mSuccess\u001b[0m')
    .replace('file:///work/kixx/devkit/LICENSE', '\u001b[36mfile:///work/kixx/devkit/LICENSE\u001b[0m');

const DIGEST = 'a'.repeat(64);

function makeIndex(logicalPaths) {
    return { kixxVersion: '7.0.0-alpha.0', files: Object.fromEntries(logicalPaths.map((name) => [ name, DIGEST ])) };
}

// A small package that passes every rule.
function makePackage() {
    return {
        files: [
            'kixx-dev.js',
            'cli.js',
            'README.md',
            'LICENSE',
            'payload/index.json',
            'payload/kixx/plugin.json.payload',
            'payload/themes/2027/README.md.payload',
            'payload/skeleton/package.json.payload',
            'payload/skeleton/gitignore.payload',
            'payload/skeleton/test/generated-files.test.js.payload',
        ].map((path) => ({ path, size: 100 })),
        payloadIndex: makeIndex([
            'kixx/plugin.json',
            'themes/2027/README.md',
            'skeleton/package.json',
            'skeleton/gitignore',
            'skeleton/test/generated-files.test.js',
        ]),
    };
}

function without(files, path) {
    return files.filter((file) => file.path !== path);
}


describe('check-package-contents', ({ describe }) => {

    describe('parseDenoPublishDryRun()', ({ it }) => {

        it('reads the name, version, and absolute file paths', () => {
            const result = parseDenoPublishDryRun(DRY_RUN);

            assertEqual('@kixx/dev', result.name);
            assertEqual('7.0.0-alpha.0', result.version);
            assertEqual(JSON.stringify([
                '/work/kixx/devkit/LICENSE',
                '/work/kixx/devkit/cli.js',
                '/work/kixx/devkit/payload/themes/2027/a b.css',
                '/work/kixx/devkit/kixx-dev.js',
            ]), JSON.stringify(result.files));
        });

        it('strips color codes', () => {
            assertEqual(JSON.stringify(parseDenoPublishDryRun(DRY_RUN)), JSON.stringify(parseDenoPublishDryRun(COLORED)));
        });

        it('refuses output without the success line', () => {
            let error;

            try {
                parseDenoPublishDryRun(DRY_RUN.replace('Success Dry run complete', 'error: failed'));
            } catch (caught) {
                error = caught;
            }

            assert(error, 'refused');
            assertMatches('Success Dry run complete', error.message);
        });

        it('refuses output without the file list', () => {
            let error;

            try {
                parseDenoPublishDryRun('Success Dry run complete\n');
            } catch (caught) {
                error = caught;
            }

            assert(error, 'refused');
            assertMatches('Simulating publish', error.message);
        });

        it('skips blank lines in the file list', () => {
            const spaced = DRY_RUN.replace('(1.11KB)\n', '(1.11KB)\n\n');

            assertEqual(JSON.stringify(parseDenoPublishDryRun(DRY_RUN)), JSON.stringify(parseDenoPublishDryRun(spaced)));
        });

        it('refuses a file list holding a line that names no file', () => {
            let error;

            try {
                parseDenoPublishDryRun(DRY_RUN.replace('(1.11KB)\n', '(1.11KB)\nwarning: something\n'));
            } catch (caught) {
                error = caught;
            }

            assert(error, 'refused');
            assertMatches('warning: something', error.message);
        });

        it('refuses a success line only before the file list', () => {
            let error;

            try {
                parseDenoPublishDryRun(`Success Dry run complete\n${ DRY_RUN.replace('Success Dry run complete', '') }`);
            } catch (caught) {
                error = caught;
            }

            assert(error, 'refused');
            assertMatches('after its file list', error.message);
        });
    });

    describe('checkPackageContents()', ({ it }) => {

        it('passes a complete package (a staged skeleton test is not a package test)', () => {
            assertEqual('[]', JSON.stringify(checkPackageContents(makePackage())));
        });

        it('names a missing payload file by its package path', () => {
            const { files, payloadIndex } = makePackage();
            const problems = checkPackageContents({ files: without(files, 'payload/themes/2027/README.md.payload'), payloadIndex });

            assertEqual(1, problems.length);
            assertMatches('payload/themes/2027/README.md.payload (payload themes/2027/README.md)', problems[0]);
        });

        it('names a missing skeleton file from the index by its package path', () => {
            const { files, payloadIndex } = makePackage();
            const problems = checkPackageContents({
                files,
                payloadIndex: makeIndex([ ...Object.keys(payloadIndex.files), 'skeleton/app/app.js' ]),
            });

            assertEqual(1, problems.length);
            assertMatches('payload/skeleton/app/app.js.payload', problems[0]);
        });

        // JSR rewrites the import specifiers of published JavaScript, so a
        // payload file ships only under its staged name.
        it('refuses a file under payload/ that the index does not name', () => {
            const { files, payloadIndex } = makePackage();

            for (const path of [ 'payload/kixx/mod.js', 'payload/kixx/plugin.json', 'payload/stray.js.payload' ]) {
                const problems = checkPackageContents({ files: [ ...files, { path, size: 10 } ], payloadIndex });

                assertEqual(1, problems.length);
                assertMatches(`${ path } is under payload/ but is not a staged file`, problems[0]);
            }
        });

        it('refuses the skeleton source', () => {
            const { files, payloadIndex } = makePackage();
            const problems = checkPackageContents({
                files: [ ...files, { path: 'templates/project/run-linter.js', size: 10 } ],
                payloadIndex,
            });

            assertEqual(1, problems.length);
            assertMatches('templates/project/run-linter.js is skeleton source', problems[0]);
        });

        it('names each missing required file', () => {
            for (const required of REQUIRED_FILES) {
                const { files, payloadIndex } = makePackage();
                const problems = checkPackageContents({ files: without(files, required), payloadIndex });

                assert(problems.some((problem) => problem.startsWith(`${ required } is required`)), required);
            }
        });

        it('refuses a shipped test file', () => {
            const { files, payloadIndex } = makePackage();
            const problems = checkPackageContents({ files: [ ...files, { path: 'test/lib/run-cli.test.js', size: 10 } ], payloadIndex });

            assertEqual(1, problems.length);
            assertMatches('test/lib/run-cli.test.js is a test file', problems[0]);
        });

        it('refuses a file at JSR\'s size limit', () => {
            const { files, payloadIndex } = makePackage();
            const problems = checkPackageContents({ files: [ ...files, { path: 'lib/big.js', size: JSR_LIMITS.fileBytes } ], payloadIndex });

            assertEqual(1, problems.length);
            assertMatches('lib/big.js is 4000000 bytes', problems[0]);
        });

        it('refuses a package at JSR\'s total limit', () => {
            const { files, payloadIndex } = makePackage();
            const big = Array.from({ length: 6 }, (_, index) => ({ path: `lib/part-${ index }.js`, size: 3_500_000 }));
            const problems = checkPackageContents({ files: [ ...files, ...big ], payloadIndex });

            assertEqual(1, problems.length);
            assertMatches('the package is', problems[0]);
        });

        it('refuses a path that is too long', () => {
            const { files, payloadIndex } = makePackage();
            const longPath = `${ 'a/'.repeat(76) }b.js`;
            const problems = checkPackageContents({ files: [ ...files, { path: longPath, size: 1 } ], payloadIndex });

            assertEqual(1, problems.length);
            assertMatches('characters; JSR\'s limit is under 155', problems[0]);
        });

        it('refuses a file name that is too long', () => {
            const { files, payloadIndex } = makePackage();
            const problems = checkPackageContents({ files: [ ...files, { path: `lib/${ 'x'.repeat(92) }.js`, size: 1 } ], payloadIndex });

            assertEqual(1, problems.length);
            assertMatches('95-character file name', problems[0]);
        });
    });
});
