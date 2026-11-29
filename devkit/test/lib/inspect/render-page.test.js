import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { PageNotFoundError, renderPage } from '../../../lib/inspect/render-page.js';
import UsageError from '../../../lib/usage-error.js';
import { describeError } from '../../../lib/exit-codes.js';
import captureOutput from '../../helpers/capture-output.js';
import createFakeApplication, { makeProjectError } from '../../helpers/fake-application.js';


const PROJECT_DIRECTORY = path.resolve('/work/project');
const PROCESS_ENV = Object.freeze({ NODE_ENV: 'production', HOME: '/home/you' });

const CONTENT_PROBLEMS = makeProjectError('OperationalError', 'The page "/blog" can\'t be rendered', {
    code: 'ContentProblems',
    pathname: '/blog',
    problems: [ { code: 'template-syntax-error', filepath: 'pages/blog/page.html', message: 'Unclosed block' } ],
});

async function render(application, overrides) {
    const stderr = captureOutput();
    let page = null;
    let error = null;

    try {
        page = await renderPage({
            projectDirectory: PROJECT_DIRECTORY,
            loadApplication: application.loadApplication,
            path: '/',
            baseTemplate: 'default.html',
            environment: 'development',
            processEnv: PROCESS_ENV,
            stderr,
            ...overrides,
        });
    } catch (cause) {
        error = cause;
    }

    return { page, error, stderr: stderr.chunks.join('') };
}


describe('renderPage()', ({ it }) => {

    it('builds the app once with the project directory, the environment, and a capturing LoggerWriter', async () => {
        const application = createFakeApplication();

        await render(application);

        assertEqual(1, application.calls.loadApplication);
        assertEqual(1, application.calls.buildNodeApplication.length);

        const [ options ] = application.calls.buildNodeApplication;

        assertEqual('registry,app,baseDirectory,argv,processEnv', Object.keys(options).join(','));
        assertEqual(PROJECT_DIRECTORY, options.baseDirectory);
        assertEqual(application.app, options.app);
        assertEqual(PROCESS_ENV, options.processEnv);
        assertEqual('--environment,development,--port,0', options.argv.join(','));

        // The registry is a copy with the writer replaced by a subclass of
        // the project's own; the project's registry is left as it was.
        assert(options.registry !== application.registry, 'a copy of the registry');
        assert(options.registry.LoggerWriter !== application.registry.LoggerWriter, 'another LoggerWriter');
        assert(options.registry.LoggerWriter.prototype instanceof application.registry.LoggerWriter, 'a subclass');
        assertEqual(application.registry.plugins, options.registry.plugins);
    });

    it('always passes --environment and --port 0, and --dotenv when one is given', async () => {
        const application = createFakeApplication();
        const dotenv = path.resolve('/work/envs/.env.staging');

        await render(application, { environment: 'staging', dotenv });

        assertEqual(`--environment,staging,--port,0,--dotenv,${ dotenv }`, application.calls.buildNodeApplication[0].argv.join(','));
    });

    it('renders once with a URL, empty props, the base template, and no JSON response', async () => {
        const application = createFakeApplication();

        await render(application, { path: '/blog/first?draft=1', baseTemplate: 'wide.html' });

        assertEqual(1, application.calls.createRequestContext.length);
        assertEqual(application.env, application.calls.createRequestContext[0]);
        assertEqual(1, application.calls.renderPage.length);

        const [ { context, options } ] = application.calls.renderPage;

        assertEqual(true, context.isRequestContext);
        assertEqual('url,props,baseTemplateId,allowJsonResponse', Object.keys(options).join(','));
        assert(options.url instanceof URL, 'a URL');
        assertEqual('http://localhost/blog/first?draft=1', options.url.href);
        assertEqual('{}', JSON.stringify(options.props));
        assertEqual('wide.html', options.baseTemplateId);
        assertEqual(false, options.allowJsonResponse);
    });

    it('returns the pathname, the base template, and the HTML exactly as rendered', async () => {
        const html = '<!doctype html>\n<p>Hello</p>\n\n';
        const application = createFakeApplication({ render: () => html });

        const { page, error } = await render(application, { path: '/about?x=1' });

        assertEqual(null, error);
        assertEqual('pathname,baseTemplate,html', Object.keys(page).join(','));
        assertEqual('/about', page.pathname);
        assertEqual('default.html', page.baseTemplate);
        assertEqual(html, page.html);

        // Nothing of the environment it booted with.
        assert(!JSON.stringify(page).includes('never printed'));
    });

    it('stops, then closes, after a success, and never starts', async () => {
        const application = createFakeApplication();

        await render(application);

        assertEqual('build,renderPage,stop,close', application.events.join(','));
    });

    it('stops and closes after a ContentProblems failure, and lets it through unchanged', async () => {
        const application = createFakeApplication({
            render() {
                throw CONTENT_PROBLEMS;
            },
        });

        const { error, stderr } = await render(application, { path: '/blog' });

        assertEqual(CONTENT_PROBLEMS, error);
        assertEqual('build,renderPage,stop,close', application.events.join(','));
        assertEqual('', stderr);
    });

    it('stops and closes after a NotFoundError, and throws PageNotFoundError', async () => {
        const notFound = makeProjectError('NotFoundError', 'No page found for URL "http://localhost/nope?x=1"');

        const application = createFakeApplication({
            render() {
                throw notFound;
            },
        });

        const { error, stderr } = await render(application, { path: '/nope?x=1' });

        assert(error instanceof PageNotFoundError);
        assert(error instanceof UsageError);
        assertEqual('PageNotFoundError', error.code);
        assertEqual(notFound, error.cause);
        assertEqual('The project has no page at "/nope". Run "kixx-dev check" to list the pages.', error.message);
        assertEqual(2, describeError(error).exitCode);
        assertEqual('build,renderPage,stop,close', application.events.join(','));
        assertEqual('', stderr);
    });

    it('lets a NotFoundError that is not the page lookup through unchanged', async () => {
        const notFound = makeProjectError('NotFoundError', 'No document "posts/42"');

        const application = createFakeApplication({
            render() {
                throw notFound;
            },
        });

        const { error } = await render(application, { path: '/blog/42' });

        assertEqual(notFound, error);
        assertEqual('build,renderPage,stop,close', application.events.join(','));
    });

    it('stops and closes after an unexpected error, and writes the captured log lines to stderr', async () => {
        const defect = new TypeError('helper is not a function');

        const application = createFakeApplication({
            logLines: [ 'first line\n', 'second line' ],
            render() {
                throw defect;
            },
        });

        const { error, stderr } = await render(application);

        assertEqual(defect, error);
        assertEqual('build,renderPage,stop,close', application.events.join(','));
        assertEqual('first line\nsecond line\n', stderr);
    });

    it('drops the captured log lines after a success and after a failure the user can fix', async () => {
        const success = await render(createFakeApplication({ logLines: [ 'a line\n' ] }));

        const usage = await render(createFakeApplication({
            logLines: [ 'a line\n' ],
            servesWorkingTree: false,
        }));

        assertEqual('', success.stderr);
        assert(usage.error instanceof UsageError);
        assertEqual('', usage.stderr);
    });

    it('neither stops nor closes when the build step rejects', async () => {
        const missingSecret = makeProjectError('OperationalError', 'Missing required environment secrets: API_KEY.');
        const application = createFakeApplication({ buildError: missingSecret });

        const { error, stderr } = await render(application);

        assertEqual(missingSecret, error);
        assertEqual('build', application.events.join(','));
        assertEqual('', stderr);
    });

    it('writes the captured log lines when the build step fails unexpectedly', async () => {
        const defect = new Error('initialize() failed');
        const application = createFakeApplication({ buildError: defect, logLines: [ 'registered\n' ] });

        const { error, stderr } = await render(application);

        assertEqual(defect, error);
        assertEqual('registered\n', stderr);
    });

    it('refuses an environment that serves no working tree, after stopping and closing the app', async () => {
        const application = createFakeApplication({ servesWorkingTree: false });

        const { error } = await render(application, { environment: 'production' });

        assert(error instanceof UsageError);
        assertEqual('UsageError', error.code);
        assertMatches('working tree', error.message);
        assertMatches('"production" environment', error.message);
        assertEqual('build,stop,close', application.events.join(','));
        assertEqual(0, application.calls.renderPage.length);
    });

    it('says the config turned the working tree off when it did', async () => {
        const application = createFakeApplication({
            servesWorkingTree: false,
            config: { env: { CONTENT_STORE: { workingTree: false } } },
        });

        const { error } = await render(application);

        assert(error instanceof UsageError);
        assertMatches('the "development" environment sets CONTENT_STORE.workingTree to false', error.message);
        assert(!error.message.includes('--environment'), 'no advice to drop --environment');
    });

    it('refuses a path that does not start with one slash before anything is loaded', async () => {
        for (const pagePath of [ 'about', '', undefined, '//example.com/about', 'http://example.com/' ]) {
            const application = createFakeApplication();

            // eslint-disable-next-line no-await-in-loop
            const { error } = await render(application, { path: pagePath });

            assert(error instanceof UsageError, `"${ pagePath }"`);
            assertMatches('kixx-dev render /about', error.message);
            assertEqual(0, application.calls.loadApplication, `"${ pagePath }" loaded the app`);
        }
    });

    it('refuses a base template name that can\'t be one before anything is loaded', async () => {
        for (const baseTemplate of [ '', '../secrets.html', 'a/../../b.html', '/etc/passwd', 'a\\b.html' ]) {
            const application = createFakeApplication();

            // eslint-disable-next-line no-await-in-loop
            const { error } = await render(application, { baseTemplate });

            assert(error instanceof UsageError, `"${ baseTemplate }"`);
            assertMatches('--base-template', error.message);
            assertEqual(0, application.calls.loadApplication, `"${ baseTemplate }" loaded the app`);
        }
    });

    it('turns the renderer\'s two base template assertions into usage errors that name the option', async () => {
        const missing = makeProjectError(
            'AssertionError',
            'Base template "wide.html" does not exist (Expected undefined to be a Function)',
        );

        const invalid = makeProjectError(
            'AssertionError',
            'HyperviewService#renderPage options.baseTemplateId (Expected Boolean(false) to be truthy)',
        );

        for (const assertion of [ missing, invalid ]) {
            const application = createFakeApplication({
                render() {
                    throw assertion;
                },
            });

            // eslint-disable-next-line no-await-in-loop
            const { error, stderr } = await render(application, { baseTemplate: 'wide.html' });

            assert(error instanceof UsageError, assertion.message);
            assertMatches('--base-template', error.message);
            assertMatches('"wide.html"', error.message);
            assertEqual(assertion, error.cause);
            assertEqual('', stderr);
            assertEqual('build,renderPage,stop,close', application.events.join(','));
        }
    });

    it('lets any other assertion through as a defect', async () => {
        const other = makeProjectError('AssertionError', 'Base template "other.html" does not exist');
        const unrelated = makeProjectError('AssertionError', 'Partial template "x" does not exist in pages/');

        for (const assertion of [ other, unrelated ]) {
            const application = createFakeApplication({
                render() {
                    throw assertion;
                },
            });

            // eslint-disable-next-line no-await-in-loop
            const { error } = await render(application, { baseTemplate: 'wide.html' });

            assertEqual(assertion, error);
        }
    });

    it('still closes when stop() throws, and reports the shutdown failure', async () => {
        const stopError = new Error('stop failed');
        const application = createFakeApplication({ stopError });

        const { error, page } = await render(application);

        assertEqual(stopError, error);
        assertEqual(null, page);
        assertEqual('build,renderPage,stop,close', application.events.join(','));
    });

    it('never lets a shutdown failure hide the render\'s error', async () => {
        const application = createFakeApplication({
            stopError: new Error('stop failed'),
            closeError: new Error('close failed'),
            render() {
                throw CONTENT_PROBLEMS;
            },
        });

        const { error } = await render(application);

        assertEqual(CONTENT_PROBLEMS, error);
        assertEqual('build,renderPage,stop,close', application.events.join(','));
    });
});
