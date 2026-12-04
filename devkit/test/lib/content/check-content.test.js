import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    ContentCheckFailedError,
    buildCheckReport,
    checkContent,
    formatCheckReport,
} from '../../../lib/content/check-content.js';
import UsageError from '../../../lib/usage-error.js';
import { describeError } from '../../../lib/exit-codes.js';


const PROJECT_DIRECTORY = path.resolve('/work/project');

const SYNTAX_PROBLEM = Object.freeze({
    code: 'template-syntax-error',
    filepath: 'pages/blog/page.html',
    message: 'Failed to close block',
    line: 4,
    page: '/blog',
});

const ASSET_PROBLEM = Object.freeze({
    code: 'asset-too-large',
    filepath: 'static-assets/big.png',
    message: 'The asset is too large',
});

// What the loader resolves, with a compiler that returns the compilation it
// is given and records its calls.
function makeTooling(compilation) {
    const calls = [];

    const tooling = Object.freeze({
        tooling: {
            async compileProjectContent(options) {
                calls.push(options);
                return compilation;
            },
        },
        createProjectFileSystem(projectDirectory) {
            return { fileSystemRoot: projectDirectory };
        },
        createFileSystemContentSource(projectDirectory) {
            return { sourceRoot: projectDirectory };
        },
        loadVirtualHosts() {
            throw new Error('the check loads no app code');
        },
        loadApplication() {
            throw new Error('the check loads no app code');
        },
    });

    return { tooling, calls };
}

function makeCompilation(spec) {
    const { problems = [], reportPages = [], graphPages = [], unmatchedFiles = [] } = spec ?? {};

    return {
        // Never part of the report.
        objects: new Map([ [ 'abc', { bytes: 'secret page text' } ] ]),
        release: { id: 'release-1' },
        report: { problems, pages: reportPages, unmatchedFiles },
        graph: {
            pages: graphPages.map((pathname) => ({ pathname, owner: 'app', templateFile: 'x' })),
            globalPartials: [],
            baseTemplates: [],
        },
    };
}


describe('checkContent()', ({ it }) => {

    it('compiles the working tree with the project\'s file system and content source', async () => {
        const { tooling, calls } = makeTooling(makeCompilation());

        await checkContent({ projectDirectory: PROJECT_DIRECTORY, tooling });

        assertEqual(1, calls.length);
        assertEqual('fileSystem,source', Object.keys(calls[0]).join(','));
        assertEqual(PROJECT_DIRECTORY, calls[0].fileSystem.fileSystemRoot);
        assertEqual(PROJECT_DIRECTORY, calls[0].source.sourceRoot);
    });

    it('reports every page of the graph, sorted, with no problems', async () => {
        const { tooling } = makeTooling(makeCompilation({
            graphPages: [ '/blog', '/', '/about' ],
            unmatchedFiles: [ 'templates/README.md' ],
        }));

        const report = await checkContent({ projectDirectory: PROJECT_DIRECTORY, tooling });

        assertEqual('problemCount,problems,pages,unmatchedFiles', Object.keys(report).join(','));
        assertEqual(0, report.problemCount);
        assertEqual(0, report.problems.length);
        assertEqual('/,/about,/blog', report.pages.map((page) => page.pathname).join(','));
        assertEqual('pathname,problems', Object.keys(report.pages[0]).join(','));
        assert(report.pages.every((page) => page.problems.length === 0), 'a clean page has no problems');
        assertEqual('templates/README.md', report.unmatchedFiles.join(','));
    });

    it('carries a page\'s problems in pages, and every problem in problems', async () => {
        const { tooling } = makeTooling(makeCompilation({
            problems: [ SYNTAX_PROBLEM, ASSET_PROBLEM ],
            reportPages: [ { pathname: '/blog', problems: [ SYNTAX_PROBLEM ] } ],
            graphPages: [ '/', '/blog' ],
        }));

        const report = await checkContent({ projectDirectory: PROJECT_DIRECTORY, tooling });

        assertEqual(2, report.problemCount);
        assertEqual(JSON.stringify([ SYNTAX_PROBLEM, ASSET_PROBLEM ]), JSON.stringify(report.problems));

        const [ home, blog ] = report.pages;

        assertEqual('/', home.pathname);
        assertEqual(0, home.problems.length);
        assertEqual('/blog', blog.pathname);
        assertEqual(JSON.stringify([ SYNTAX_PROBLEM ]), JSON.stringify(blog.problems));

        // The asset's problem belongs to no page.
        assert(!report.pages.some((page) => page.problems.some((problem) => problem.code === 'asset-too-large')));
    });

    it('lists a page that only the report names', async () => {
        const { tooling } = makeTooling(makeCompilation({
            problems: [ SYNTAX_PROBLEM ],
            reportPages: [ { pathname: '/blog', problems: [ SYNTAX_PROBLEM ] } ],
            graphPages: [ '/' ],
        }));

        const report = await checkContent({ projectDirectory: PROJECT_DIRECTORY, tooling });

        assertEqual('/,/blog', report.pages.map((page) => page.pathname).join(','));
        assertEqual(1, report.pages[1].problems.length);
    });

    it('returns a JSON-safe copy, without the objects or the release', async () => {
        const compilation = makeCompilation({
            problems: [ SYNTAX_PROBLEM ],
            reportPages: [ { pathname: '/blog', problems: [ SYNTAX_PROBLEM ] } ],
            graphPages: [ '/blog' ],
            unmatchedFiles: [ 'pages/notes.txt' ],
        });

        const { tooling } = makeTooling(compilation);
        const report = await checkContent({ projectDirectory: PROJECT_DIRECTORY, tooling });
        const json = JSON.stringify(report);

        assertEqual(json, JSON.stringify(JSON.parse(json)));
        assert(!json.includes('secret page text'), 'holds an object\'s bytes');
        assert(!json.includes('release-1'), 'holds the release');
        assert(report.problems !== compilation.report.problems, 'a copy');
        assert(report.problems[0] !== SYNTAX_PROBLEM, 'a copy of each problem');
        assert(report.unmatchedFiles !== compilation.report.unmatchedFiles, 'a copy');
    });

    it('lets the compiler\'s error through', async () => {
        const failure = new Error('Invalid app manifest app/app.json');
        failure.name = 'ValidationError';

        const tooling = {
            tooling: {
                async compileProjectContent() {
                    throw failure;
                },
            },
            createProjectFileSystem() {
                return {};
            },
            createFileSystemContentSource() {
                return {};
            },
        };

        let thrown = null;

        try {
            await checkContent({ projectDirectory: PROJECT_DIRECTORY, tooling });
        } catch (error) {
            thrown = error;
        }

        assertEqual(failure, thrown);
    });
});

describe('buildCheckReport()', ({ it }) => {

    it('builds the report checkContent() resolves, from a compilation the caller has', async () => {
        const compilation = makeCompilation({
            problems: [ SYNTAX_PROBLEM, ASSET_PROBLEM ],
            reportPages: [ { pathname: '/blog', problems: [ SYNTAX_PROBLEM ] } ],
            graphPages: [ '/', '/blog' ],
            unmatchedFiles: [ 'templates/README.md' ],
        });

        const { tooling, calls } = makeTooling(compilation);
        const checked = await checkContent({ projectDirectory: PROJECT_DIRECTORY, tooling });

        const report = buildCheckReport(compilation);

        assertEqual(JSON.stringify(checked), JSON.stringify(report));
        assertEqual(1, calls.length, 'compiles nothing itself');
    });

    it('reports a compilation with no report and no graph as empty', () => {
        const report = buildCheckReport({ objects: [], release: null });

        assertEqual(
            JSON.stringify({ problemCount: 0, problems: [], pages: [], unmatchedFiles: [] }),
            JSON.stringify(report),
        );
    });
});

describe('formatCheckReport()', ({ it }) => {

    it('lists the pages and says there are no problems', () => {
        const lines = formatCheckReport({
            problemCount: 0,
            problems: [],
            pages: [ { pathname: '/', problems: [] }, { pathname: '/about', problems: [] } ],
            unmatchedFiles: [],
        });

        assertEqual('2 pages:\n  /\n  /about\n\nNo problems found.', lines.join('\n'));
    });

    it('says when there is no page', () => {
        const lines = formatCheckReport({ problemCount: 0, problems: [], pages: [], unmatchedFiles: [] });

        assertEqual('No pages.\n\nNo problems found.', lines.join('\n'));
    });

    it('puts the unmatched files under a heading that says they are information, and the problems last', () => {
        const lines = formatCheckReport({
            problemCount: 2,
            problems: [ SYNTAX_PROBLEM, ASSET_PROBLEM ],
            pages: [ { pathname: '/blog', problems: [ SYNTAX_PROBLEM ] } ],
            unmatchedFiles: [ 'templates/README.md' ],
        });

        assertEqual([
            '1 page:',
            '  /blog  (1 problem)',
            '',
            '1 file matches no content rule (information, not a problem):',
            '  templates/README.md',
            '',
            'pages/blog/page.html',
            '  template-syntax-error: Failed to close block',
            'static-assets/big.png',
            '  asset-too-large: The asset is too large',
            '',
            '2 problems found.',
        ].join('\n'), lines.join('\n'));
    });
});

describe('ContentCheckFailedError', ({ it }) => {

    const report = Object.freeze({
        problemCount: 2,
        problems: [ SYNTAX_PROBLEM, ASSET_PROBLEM ],
        pages: [],
        unmatchedFiles: [],
    });

    it('is a usage error with the table\'s code, the problems, and the report as data', () => {
        const error = new ContentCheckFailedError(report);

        assert(error instanceof UsageError);
        assertEqual('ContentCheckFailed', error.code);
        assertEqual('ContentCheckFailedError', error.name);
        assertEqual(report.problems, error.problems);
        assertEqual(report, error.data);
        assertEqual('Content check failed: 2 problems. Fix them and run "kixx-dev check" again.', error.message);
    });

    it('counts one problem as one', () => {
        const error = new ContentCheckFailedError({ ...report, problemCount: 1, problems: [ SYNTAX_PROBLEM ] });

        assertMatches('1 problem. Fix it and run', error.message);
    });

    it('maps to exit 10 with its problems', () => {
        const described = describeError(new ContentCheckFailedError(report));

        assertEqual('ContentCheckFailed', described.code);
        assertEqual(10, described.exitCode);
        assertEqual(2, described.problems.length);
    });
});
