import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../lib/vendor/kixx-assert/mod.js';
import RenderCommand from '../../commands/render.js';
import runCli from '../../lib/run-cli.js';
import { acceptsDirectory, requiresProject } from '../../lib/command-positionals.js';
import captureOutput from '../helpers/capture-output.js';
import createFakeApplication, { makeProjectError } from '../helpers/fake-application.js';
import { withTemporaryDirectory, writeProjectMarker } from '../helpers/temporary-project.js';


const PROJECT_DIRECTORY = path.resolve('/work/project');
const CWD = path.resolve('/work/project/pages');
const HTML = '<!doctype html>\n<h1>Home</h1>\n';

// An app that logs at DEBUG while it boots, as the skeleton's does.
const LOG_LINES = Object.freeze([ '{"level":"debug","message":"registered"}\n', '{"level":"info","message":"ready"}\n' ]);

function makeTooling(application) {
    return Object.freeze({
        tooling: {},
        loadApplication: application.loadApplication,
        loadVirtualHosts() {
            throw new Error('render called loadVirtualHosts()');
        },
        createProjectFileSystem() {
            throw new Error('render reads no project file itself');
        },
        createFileSystemContentSource() {
            throw new Error('render compiles no content itself');
        },
    });
}

function makeCommand(application, args) {
    const output = captureOutput();
    const stderr = captureOutput();

    const command = new RenderCommand({
        projectDirectory: PROJECT_DIRECTORY,
        tooling: makeTooling(application),
        cwd: CWD,
        output,
        stderr,
        env: { HOME: '/home/you' },
        ...args,
    });

    return { command, output, stderr };
}

// A renderer that fails with the error.
function throwing(error) {
    return () => {
        throw error;
    };
}

// The real runner and the real command, in a directory marked as a project,
// with a fake loader.
async function runRender(application, argv) {
    return await withTemporaryDirectory(async (directory) => {
        await writeProjectMarker(directory);

        const stdout = captureOutput();
        const stderr = captureOutput();

        const code = await runCli({
            argv: [ 'render', ...argv ],
            cwd: directory,
            homeDirectory: directory,
            stdout,
            stderr,
            commands: { render: RenderCommand },
            groups: {},
            // The marker's version, so no upgrade notice is written.
            version: '7.0.0',
            loadProjectTooling: async () => makeTooling(application),
        });

        return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };
    });
}


describe('render command', ({ it }) => {

    it('declares the path, three options, and that it needs the project\'s tooling', () => {
        assertEqual(true, RenderCommand.requiresTooling);
        assertEqual(true, requiresProject(RenderCommand));
        assertEqual(true, acceptsDirectory(RenderCommand));
        assertEqual('path', RenderCommand.positionals.map(({ name }) => name).join(','));
        assertEqual('base-template,environment,dotenv', Object.keys(RenderCommand.options).join(','));
        assertEqual('e', RenderCommand.options.environment.short);
        assert(Object.values(RenderCommand.options).every((option) => option.type === 'string'));
    });

    it('writes exactly the HTML and returns the pathname, the base template, and the HTML', async () => {
        const application = createFakeApplication({ render: () => HTML });
        const { command, output, stderr } = makeCommand(application);

        const data = await command.run({}, { path: '/' });

        assertEqual(HTML, output.chunks.join(''));
        assertEqual('', stderr.chunks.join(''));
        assertEqual('pathname,baseTemplate,html', Object.keys(data).join(','));
        assertEqual('/', data.pathname);
        assertEqual('default.html', data.baseTemplate);
        assertEqual(HTML, data.html);
    });

    it('defaults to the development environment and default.html, with the injected environment', async () => {
        const application = createFakeApplication();
        const env = { NODE_ENV: 'production' };
        const { command } = makeCommand(application, { env });

        await command.run({}, { path: '/' });

        const [ options ] = application.calls.buildNodeApplication;

        // NODE_ENV in the shell never picks the environment.
        assertEqual('--environment,development,--port,0', options.argv.join(','));
        assertEqual(env, options.processEnv);
        assertEqual(PROJECT_DIRECTORY, options.baseDirectory);
        assertEqual('default.html', application.calls.renderPage[0].options.baseTemplateId);
    });

    it('passes the options on, with --dotenv resolved against the working directory', async () => {
        const application = createFakeApplication();
        const { command } = makeCommand(application);

        await command.run(
            { 'base-template': 'wide.html', 'environment': 'staging', 'dotenv': '../.env.staging' },
            { path: '/about' },
        );

        const [ options ] = application.calls.buildNodeApplication;

        assertEqual(
            `--environment,staging,--port,0,--dotenv,${ path.resolve(CWD, '../.env.staging') }`,
            options.argv.join(','),
        );
        assertEqual('wide.html', application.calls.renderPage[0].options.baseTemplateId);
    });

    it('writes nothing when the render fails', async () => {
        const application = createFakeApplication({
            render() {
                throw makeProjectError('NotFoundError', 'No page found for URL "http://localhost/nope"');
            },
        });

        const { command, output } = makeCommand(application);
        let error = null;

        try {
            await command.run({}, { path: '/nope' });
        } catch (cause) {
            error = cause;
        }

        assertEqual('PageNotFoundError', error?.code);
        assertEqual(0, output.chunks.length);
    });

    it('prints the HTML on stdout and nothing on stderr in text mode, even when the app logs', async () => {
        const application = createFakeApplication({ render: () => HTML, logLines: LOG_LINES });

        const { code, stdout, stderr } = await runRender(application, [ '/' ]);

        assertEqual(0, code);
        assertEqual(HTML, stdout);
        assertEqual('', stderr);
    });

    it('writes exactly one envelope line to stdout for a success under --json', async () => {
        const application = createFakeApplication({ render: () => HTML, logLines: LOG_LINES });

        const { code, stdout, stderr } = await runRender(application, [ '/', '--json' ]);
        const envelope = JSON.parse(stdout);

        assertEqual(0, code);
        assertMatches(/^[^\n]+\n$/, stdout);
        assertEqual(true, envelope.ok);
        assertEqual('render', envelope.command);
        assertEqual(HTML, envelope.data.html);
        assertEqual('/', envelope.data.pathname);
        assertEqual('default.html', envelope.data.baseTemplate);

        // The HTML is the command's human text, so it moved to stderr.
        assertEqual(HTML, stderr);
    });

    it('writes exactly one envelope line to stdout for each failure under --json', async () => {
        const contentProblems = makeProjectError('OperationalError', 'The page "/" can\'t be rendered', {
            code: 'ContentProblems',
            pathname: '/',
            problems: [ { code: 'template-syntax-error', filepath: 'pages/page.html', message: 'Unclosed block' } ],
        });

        const cases = [
            { spec: { render: throwing(contentProblems) }, code: 'ContentProblems', exitCode: 2 },
            { spec: { render: throwing(makeProjectError('NotFoundError', 'No page found for URL "http://localhost/"')) }, code: 'PageNotFoundError', exitCode: 2 },
            { spec: { servesWorkingTree: false }, code: 'UsageError', exitCode: 2 },
            { spec: { buildError: makeProjectError('OperationalError', 'Missing required environment secrets: X.') }, code: 'OperationalError', exitCode: 2 },
            { spec: { render: throwing(new TypeError('a defect')) }, code: 'UnexpectedError', exitCode: 1 },
        ];

        for (const { spec, code, exitCode } of cases) {
            const application = createFakeApplication({ ...spec, logLines: LOG_LINES });

            // eslint-disable-next-line no-await-in-loop
            const result = await runRender(application, [ '/', '--json' ]);
            const envelope = JSON.parse(result.stdout);

            assertEqual(exitCode, result.code, code);
            assertMatches(/^[^\n]+\n$/, result.stdout, code);
            assertEqual(false, envelope.ok);
            assertEqual(code, envelope.error.code);

            // Captured log lines reach stderr only beside a defect's stack.
            assertEqual(exitCode === 1, result.stderr.includes('"message":"registered"'), code);
        }

        // The content failure carries the page and its problems.
        const result = await runRender(createFakeApplication(cases[0].spec), [ '/', '--json' ]);
        const { error } = JSON.parse(result.stdout);

        assertEqual('/', error.pathname);
        assertEqual('pages/page.html', error.problems[0].filepath);
    });

    it('prints a ContentProblems failure with its problems and no stack in text mode', async () => {
        const application = createFakeApplication({
            render() {
                throw makeProjectError('OperationalError', 'The page "/" can\'t be rendered', {
                    code: 'ContentProblems',
                    pathname: '/',
                    problems: [ { code: 'template-syntax-error', filepath: 'pages/page.html', message: 'Unclosed block' } ],
                });
            },
        });

        const { code, stdout, stderr } = await runRender(application, [ '/' ]);

        assertEqual(2, code);
        assertEqual('', stdout);
        assertEqual(
            'The page "/" can\'t be rendered\n\npages/page.html\n  template-syntax-error: Unclosed block\n',
            stderr,
        );
    });

    it('needs a path', async () => {
        const application = createFakeApplication();

        const { code, stdout } = await runRender(application, [ '--json' ]);

        assertEqual(2, code);
        assertMatches('<path>', JSON.parse(stdout).error.message);
        assertEqual(0, application.calls.loadApplication);
    });
});
