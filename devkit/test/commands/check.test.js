import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../lib/vendor/kixx-assert/mod.js';
import CheckCommand from '../../commands/check.js';
import runCli from '../../lib/run-cli.js';
import { acceptsDirectory, requiresProject } from '../../lib/command-positionals.js';
import captureOutput from '../helpers/capture-output.js';
import { withTemporaryDirectory, writeProjectMarker } from '../helpers/temporary-project.js';


const PROJECT_DIRECTORY = path.resolve('/work/project');

const PROBLEM = Object.freeze({
    code: 'template-syntax-error',
    filepath: 'pages/blog/page.html',
    message: 'Failed to close block',
    page: '/blog',
});

const BASE_TEMPLATE_PROBLEM = Object.freeze({
    code: 'template-syntax-error',
    filepath: 'templates/base/default.html',
    message: 'Unexpected token',
});

const CLEAN = Object.freeze({
    report: { problems: [], pages: [], unmatchedFiles: [ 'templates/README.md' ] },
    graph: { pages: [ { pathname: '/' }, { pathname: '/blog' } ] },
});

const BROKEN = Object.freeze({
    report: {
        problems: [ PROBLEM, BASE_TEMPLATE_PROBLEM ],
        pages: [ { pathname: '/blog', problems: [ PROBLEM ] } ],
        unmatchedFiles: [],
    },
    graph: { pages: [ { pathname: '/' }, { pathname: '/blog' } ] },
});

// What the loader resolves. The check loads no app code: both loaders throw.
function makeTooling(compilation) {
    return Object.freeze({
        tooling: {
            async compileProjectContent() {
                return compilation;
            },
        },
        createProjectFileSystem() {
            return {};
        },
        createFileSystemContentSource() {
            return {};
        },
        loadVirtualHosts() {
            throw new Error('check called loadVirtualHosts()');
        },
        loadApplication() {
            throw new Error('check called loadApplication()');
        },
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

// The real runner and the real command, in a directory marked as a project,
// with a fake loader.
async function runCheck(compilation, flags = []) {
    return await withTemporaryDirectory(async (directory) => {
        await writeProjectMarker(directory);

        const stdout = captureOutput();
        const stderr = captureOutput();

        const code = await runCli({
            argv: [ 'check', ...flags ],
            cwd: directory,
            homeDirectory: directory,
            stdout,
            stderr,
            commands: { check: CheckCommand },
            groups: {},
            // The marker's version, so no upgrade notice is written.
            version: '7.0.0',
            loadProjectTooling: async () => makeTooling(compilation),
        });

        return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };
    });
}


describe('check command', ({ it }) => {

    it('declares that it needs the project\'s tooling, and nothing else', () => {
        assertEqual(true, CheckCommand.requiresTooling);
        assertEqual(true, requiresProject(CheckCommand));
        assertEqual(true, acceptsDirectory(CheckCommand));
        assertEqual(undefined, CheckCommand.options);
        assertEqual(undefined, CheckCommand.positionals);
    });

    it('returns the report and lists the pages when there is no problem', async () => {
        const output = captureOutput();
        const command = new CheckCommand({ projectDirectory: PROJECT_DIRECTORY, tooling: makeTooling(CLEAN), output });

        const data = await command.run({}, {});

        assertEqual(0, data.problemCount);
        assertEqual('/,/blog', data.pages.map((page) => page.pathname).join(','));
        assertEqual('templates/README.md', data.unmatchedFiles.join(','));

        const text = output.chunks.join('');

        assertMatches('2 pages:\n  /\n  /blog\n', text);
        assertMatches('  templates/README.md\n', text);
        assertMatches(/\nNo problems found\.\n$/, text);
    });

    // Unmatched files are information: CLEAN has one.
    it('never fails for unmatched files alone', async () => {
        const { code } = await runCheck(CLEAN);

        assertEqual(0, code);
    });

    it('throws ContentCheckFailed with the full report as data when there is a problem', async () => {
        const output = captureOutput();
        const command = new CheckCommand({ projectDirectory: PROJECT_DIRECTORY, tooling: makeTooling(BROKEN), output });

        const error = await catchRejection(command.run({}, {}));

        assertEqual('ContentCheckFailed', error?.code);
        assertEqual(2, error.problems.length);
        assertEqual('problemCount,problems,pages,unmatchedFiles', Object.keys(error.data).join(','));
        assertEqual(2, error.data.problemCount);

        // A page's problem is in its page; a base template's is only in problems.
        const blog = error.data.pages.find((page) => page.pathname === '/blog');

        assertEqual(1, blog.problems.length);
        assertEqual('pages/blog/page.html', blog.problems[0].filepath);
        assert(error.data.problems.some((problem) => problem.filepath === 'templates/base/default.html'));

        // The report was printed before the failure.
        assertMatches('templates/base/default.html\n  template-syntax-error: Unexpected token\n', output.chunks.join(''));
        assertMatches(/\n2 problems found\.\n$/, output.chunks.join(''));
    });

    it('writes one success envelope and exits 0 under --json', async () => {
        const { code, stdout, stderr } = await runCheck(CLEAN, [ '--json' ]);
        const envelope = JSON.parse(stdout);

        assertEqual(0, code);
        assertMatches(/^[^\n]+\n$/, stdout);
        assertEqual('ok,command,data', Object.keys(envelope).join(','));
        assertEqual(true, envelope.ok);
        assertEqual('check', envelope.command);
        assertEqual(0, envelope.data.problemCount);
        assertEqual(2, envelope.data.pages.length);

        // The human text moved to stderr.
        assertMatches('No problems found.', stderr);
    });

    it('writes a failure envelope with the same report as data and exits 10 under --json', async () => {
        const { code, stdout } = await runCheck(BROKEN, [ '--json' ]);
        const envelope = JSON.parse(stdout);

        assertEqual(10, code);
        assertMatches(/^[^\n]+\n$/, stdout);
        assertEqual('ok,command,error,data', Object.keys(envelope).join(','));
        assertEqual(false, envelope.ok);
        assertEqual('ContentCheckFailed', envelope.error.code);
        assertEqual(10, envelope.error.exitCode);
        assertEqual(JSON.stringify([ PROBLEM, BASE_TEMPLATE_PROBLEM ]), JSON.stringify(envelope.error.problems));
        assertEqual(2, envelope.data.problemCount);
        assertEqual(JSON.stringify(envelope.error.problems), JSON.stringify(envelope.data.problems));
        assertEqual('/,/blog', envelope.data.pages.map((page) => page.pathname).join(','));
    });

    it('prints the report to stdout and one message to stderr, with no stack, in text mode', async () => {
        const { code, stdout, stderr } = await runCheck(BROKEN);

        assertEqual(10, code);
        assertMatches('2 pages:', stdout);
        assertMatches('pages/blog/page.html\n  template-syntax-error: Failed to close block\n', stdout);
        assertEqual('Content check failed: 2 problems. Fix them and run "kixx-dev check" again.\n', stderr);
    });
});
