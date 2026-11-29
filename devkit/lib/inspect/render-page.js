/**
 * The render behind `kixx-dev render`: boots the project's app inside this
 * process with the project's own boot code, renders one page from the working
 * tree, and shuts the app down again. Nothing listens, no route handler runs,
 * and nothing is left running.
 * @module render-page
 */

import UsageError from '../usage-error.js';
import { getExitCodeForError } from '../exit-codes.js';
import { isNonEmptyString } from '../vendor/kixx-assert/mod.js';


// Never requested: a URL needs an origin, and the renderer reads the pathname.
const RENDER_ORIGIN = 'http://localhost';

const UNEXPECTED_ERROR_EXIT_CODE = 1;

// The assertion the project's renderer fails for an id it refuses.
const INVALID_BASE_TEMPLATE_MESSAGE = 'HyperviewService#renderPage options.baseTemplateId';


/**
 * Thrown when the working tree has no page for the path asked for.
 */
export class PageNotFoundError extends UsageError {}

/**
 * @typedef {Object} RenderedPage
 * @property {string} pathname - The pathname of the page that was rendered
 * @property {string} baseTemplate - The id of the base template it was rendered in
 * @property {string} html - The HTML, exactly as rendered
 */

/**
 * Renders one page of the project's working tree to HTML.
 *
 * The app is booted with a logger that writes to memory, so nothing reaches
 * the terminal. Its `register` and `initialize` hooks run; `start` never
 * does. Once the app is booted it is always stopped and closed, whatever
 * happens to the render. The captured log lines are dropped unless the
 * failure is unexpected: then they are written to `stderr`, for context.
 * @param {Object} args
 * @param {string} args.projectDirectory - Absolute path of the project
 * @param {function(): Promise<Object>} args.loadApplication - From the tooling loader: resolves `{ registry, app, buildNodeApplication }`
 * @param {string} args.path - The page's URL path, starting with `/`; a query string is allowed
 * @param {string} args.baseTemplate - Id of the base template, such as `default.html`
 * @param {string} args.environment - Application environment
 * @param {string} [args.dotenv] - Absolute path of a dotenv file
 * @param {Object} args.processEnv - The process environment the app reads beside its dotenv files
 * @param {{write: function(string): *}} args.stderr - Receives the captured log lines of an unexpected failure
 * @returns {Promise<RenderedPage>}
 * @throws {UsageError} For a path or base template that can't be one, a base template that doesn't exist, and an
 *     environment that does not serve the working tree
 * @throws {PageNotFoundError} When there is no page for the path
 * @throws {Error} The project's `OperationalError` for content problems, a missing secret, or unreadable config
 */
export async function renderPage(args) {
    const {
        projectDirectory,
        loadApplication,
        path,
        baseTemplate,
        environment,
        dotenv,
        processEnv,
        stderr,
    } = args;

    const url = parsePagePath(path);

    assertBaseTemplateName(baseTemplate);

    const { registry, app, buildNodeApplication } = await loadApplication();

    const logLines = [];

    // Nothing listens, so the port is fixed: a PORT in the shell or the
    // dotenv file that the server would refuse can't fail the render.
    const argv = [ '--environment', environment, '--port', '0' ];

    if (isNonEmptyString(dotenv)) {
        argv.push('--dotenv', dotenv);
    }

    let application;

    try {
        application = await buildNodeApplication({
            registry: captureLogs(registry, logLines),
            app,
            baseDirectory: projectDirectory,
            argv,
            processEnv,
        });
    } catch (error) {
        // The build step has closed what it opened.
        writeLogsForDefect(error, logLines, stderr);
        throw error;
    }

    let hypertext;
    let failure = null;

    try {
        hypertext = await renderWorkingTreePage(application, { url, baseTemplate, environment });
    } catch (error) {
        failure = { error: describeRenderFailure(error, { url, baseTemplate }) };
    }

    // Both steps run whatever the render did, and a failure of the shutdown
    // never hides the render's own.
    for (const shutdownStep of [ () => application.stop(), () => application.appContext.close() ]) {
        try {
            // eslint-disable-next-line no-await-in-loop
            await shutdownStep();
        } catch (error) {
            failure ??= { error };
        }
    }

    if (failure) {
        writeLogsForDefect(failure.error, logLines, stderr);
        throw failure.error;
    }

    return { pathname: url.pathname, baseTemplate, html: hypertext };
}

async function renderWorkingTreePage(application, options) {
    const { appContext, env, config, servesWorkingTree } = application;
    const { url, baseTemplate, environment } = options;

    if (servesWorkingTree !== true) {
        throw makeNoWorkingTreeError(environment, config);
    }

    const context = appContext.createRequestContext(env);

    // An anonymous first visit: no props, since no route handler ran to make
    // any, and always HTML.
    const result = await appContext.getService('HyperviewService').renderPage(context, {
        url,
        props: {},
        baseTemplateId: baseTemplate,
        allowJsonResponse: false,
    });

    return result.hypertext;
}

// Turns the failures a person can fix into usage errors. The classes are the
// project's, so they are matched by name and message, never with instanceof.
function describeRenderFailure(error, options) {
    const { url, baseTemplate } = options;

    // Only the renderer's own lookup. A NotFoundError from a data source or
    // a helper is about something else, so it goes through unchanged.
    if (error?.name === 'NotFoundError' && error.message === `No page found for URL "${ url.href }"`) {
        return new PageNotFoundError(
            `The project has no page at "${ url.pathname }". Run "kixx-dev check" to list the pages.`,
            { cause: error },
        );
    }

    if (error?.name === 'AssertionError' && isNonEmptyString(error.message)) {
        if (error.message.startsWith(`Base template "${ baseTemplate }" does not exist`)) {
            return new UsageError(
                `The base template "${ baseTemplate }" does not exist. Pass the name of a file in the `
                + 'project\'s templates/base/ directory with --base-template.',
                { cause: error },
            );
        }

        if (error.message.startsWith(INVALID_BASE_TEMPLATE_MESSAGE)) {
            return makeInvalidBaseTemplateError(baseTemplate, error);
        }
    }

    return error;
}

function makeNoWorkingTreeError(environment, config) {
    if (config?.env?.CONTENT_STORE?.workingTree === false) {
        return new UsageError(
            `"kixx-dev render" shows the project's working tree, and the config of the "${ environment }" `
            + 'environment sets CONTENT_STORE.workingTree to false. Remove that setting to render.',
        );
    }

    return new UsageError(
        `"kixx-dev render" shows the project's working tree, which the "${ environment }" environment `
        + 'does not serve. Only the development environment serves it. Run it without --environment.',
    );
}

function parsePagePath(path) {
    if (!isNonEmptyString(path) || !path.startsWith('/')) {
        throw new UsageError(
            `The page path must start with "/" (got "${ path }"). `
            + 'For example: kixx-dev render /about',
        );
    }

    let url;

    try {
        url = new URL(path, RENDER_ORIGIN);
    } catch (cause) {
        throw new UsageError(`The page path "${ path }" is not a valid URL path.`, { cause });
    }

    // "//host/page" would name another host, not a page of this project.
    if (url.origin !== RENDER_ORIGIN) {
        throw new UsageError(
            `The page path must start with one "/" (got "${ path }"). `
            + 'For example: kixx-dev render /about',
        );
    }

    return url;
}

// What can be checked before the app is booted. The project's renderer owns
// the rest of the rule.
function assertBaseTemplateName(baseTemplate) {
    const isSafe = isNonEmptyString(baseTemplate)
        && !baseTemplate.startsWith('/')
        && !baseTemplate.includes('\\')
        && !baseTemplate.split('/').includes('..');

    if (!isSafe) {
        throw makeInvalidBaseTemplateError(baseTemplate);
    }
}

function makeInvalidBaseTemplateError(baseTemplate, cause) {
    return new UsageError(
        `The --base-template value "${ baseTemplate }" is not a base template name. `
        + 'Pass the name of a file in the project\'s templates/base/ directory, such as default.html.',
        { cause },
    );
}

// The registry with a LoggerWriter that keeps every line in memory. It
// subclasses the project's own writer, so the logger gets what it expects.
function captureLogs(registry, logLines) {
    const sink = {
        write(line) {
            logLines.push(String(line));
            return true;
        },
    };

    class CapturingLoggerWriter extends registry.LoggerWriter {
        constructor() {
            super({ stdout: sink, stderr: sink });
        }
    }

    return { ...registry, LoggerWriter: CapturingLoggerWriter };
}

function writeLogsForDefect(error, logLines, stderr) {
    if (getExitCodeForError(error) !== UNEXPECTED_ERROR_EXIT_CODE) {
        return;
    }

    for (const line of logLines) {
        stderr.write(line.endsWith('\n') ? line : `${ line }\n`);
    }
}
