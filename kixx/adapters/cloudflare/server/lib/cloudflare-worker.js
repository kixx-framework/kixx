import { readConfig } from '../../../../config/read-config.js';
import HttpRouter from '../../../../http-router/http-router.js';
import ServerResponse from '../../../../http-router/server-response.js';
import { bootApplication } from '../../../../context/boot-application.js';
import TraceLogger from '../../../../logger/trace-logger.js';
import { assert, assertFunction, isObjectNotNull } from '../../../../assertions/mod.js';
import WakeHooks from './wake-hooks.js';


/**
 * @typedef {Object} WorkerRegistry
 * @property {Function} LoggerWriter - Logger writer class for Cloudflare
 * @property {Function} ServerRequest - Server request class for Cloudflare
 * @property {Map<string, Object>} plugins - Lifecycle modules, in the order they run
 * @property {Object} configDefaults - Config defaults, merged under the selected environment's config
 * @property {{ required: string[], optional: string[], requiredOutsideDevelopment: string[] }} secrets - Every declared secret name
 * @property {string[]} [templateHelpers] - Every declared template helper name; when given, boot warns about each difference from the helpers registered
 * @property {Array<{ owner: string, id: string, module: Object }>} [migrations] - Every declared migration, sorted by id; the app context exposes them
 * @property {Array<{ owner: string, name: string, module: Object }>} [jobs] - Every declared background job, sorted by name; the app context exposes them
 * @property {Array<{ owner: string, role: string, grants: Object[] }>} [permissions] - Every grant a manifest adds to a role; the app context exposes them
 * @property {{ navigation: Object[] }} [adminPanel] - What the manifests add to the admin panel, but for its routes; the app context exposes it
 */

/**
 * @typedef {Object} Worker
 * @property {function(Request, Object, { waitUntil: Function }): Promise<Response>} fetch - The Worker's fetch handler
 */


/**
 * Boots the application and returns the Worker's fetch handler. A Cloudflare
 * entry point calls it once, at module scope, and exports the result by
 * default.
 *
 * Booting happens here, during the Worker's startup: the config section for
 * `env.ENVIRONMENT` (or `development`) is read with the registry's defaults
 * under it, every declared secret is checked, and each lifecycle module is
 * registered and initialized. A failure throws, which fails the startup. A
 * Worker has no process lifetime, so start() and stop() hooks are never
 * called.
 *
 * Instead, a lifecycle module may export wake(). It runs once per isolate:
 * after a request's response is built, through `waitUntil()`, with a
 * background context over that request's environment. A hook that fails is
 * logged and tried again by a later request, at most once a minute.
 *
 * The returned `fetch()` never throws. A request the router can't answer gets
 * a JSON:API 500, and the error is reported to the runtime through
 * `waitUntil()`.
 *
 * @param {Object} options
 * @param {Object} options.env - The module-scope environment the entry point imports from the Workers runtime
 * @param {Object} options.sourceConfig - The project's Cloudflare config, with an `environments` section
 * @param {WorkerRegistry} options.registry - The exports of the project's Cloudflare registry module
 * @param {Array<Object>} options.virtualHosts - Virtual host specifications for the router
 * @param {Object} options.app - The application's own lifecycle hooks
 * @param {function(number): Promise<void>} [options.wait] - Resolves after a number of milliseconds; defaults to the Workers scheduler
 * @param {function(): number} [options.now] - The current time in milliseconds; defaults to `Date.now()`
 * @returns {Worker}
 * @throws {OperationalError} When the config has no section for the environment, or a declared secret is missing
 */
export function createWorker(options) {
    const {
        env,
        sourceConfig,
        registry,
        virtualHosts,
        app,
        // The Workers scheduler is looked up when it is used, so this module
        // also loads where that global doesn't exist.
        wait = (milliseconds) => scheduler.wait(milliseconds),
        now = () => Date.now(),
    } = options ?? {};

    assert(isObjectNotNull(env), 'createWorker: options.env must be an object');
    assert(isObjectNotNull(registry), 'createWorker: options.registry must be a registry module');
    assertFunction(registry.ServerRequest, 'createWorker: options.registry.ServerRequest');
    assertFunction(wait, 'createWorker: options.wait');
    assertFunction(now, 'createWorker: options.now');

    const { ServerRequest } = registry;

    // ENVIRONMENT selects which section of the source config is loaded, so it is
    // the one setting which cannot itself come from the config.
    const environment = env.ENVIRONMENT || 'development';
    const config = readConfig(sourceConfig, environment, { defaults: registry.configDefaults });

    const { appContext, logger } = bootApplication({
        env,
        config,
        LoggerWriter: registry.LoggerWriter,
        plugins: registry.plugins,
        app,
        secrets: registry.secrets,
        templateHelpers: registry.templateHelpers,
        // A registry generated before one of these existed has no such export.
        migrations: registry.migrations ?? [],
        jobs: registry.jobs ?? [],
        permissions: registry.permissions ?? [],
        adminPanel: registry.adminPanel ?? { navigation: [] },
    });

    const wakeHooks = new WakeHooks({
        lifecycleModules: [ ...registry.plugins.entries(), [ 'app', app ] ],
        now,
        wait,
        logger,
        createContext: (requestEnvironment) => appContext.createBackgroundContext(requestEnvironment),
    });

    const router = new HttpRouter(virtualHosts);

    // Key on `expected`, not `httpError`: a bug is fatal even when it carries an
    // HTTP status code. Expected HTTP errors (404, 422, ...) are routine and not logged.
    router.on('error', ({ error, requestId }) => {
        if (!error.expected) {
            logger.error('unexpected error while routing request', { requestId }, error);
        } else if (!error.httpError) {
            logger.warn('operational error while routing request', { requestId }, error);
        }
    });

    // Wakes the isolate once the response is built, whether or not the request
    // succeeded, so a hook never delays or changes what the client gets.
    async function handleFetch(nativeRequest, requestEnvironment, cloudflare) {
        const response = await respond(nativeRequest, requestEnvironment, cloudflare);
        const waking = wakeHooks.runDue(requestEnvironment);

        if (waking) {
            cloudflare.waitUntil(waking);
        }

        return response;
    }

    // requestEnvironment is the per-request env binding snapshot provided by the Workers runtime.
    // It may differ from the module-level `env` used at startup (e.g. in tail worker configurations).
    async function respond(nativeRequest, requestEnvironment, cloudflare) {
        const trace = new TraceLogger(logger, 'http-fetch');
        let pathname;

        try {
            const request = new ServerRequest(nativeRequest);
            pathname = request.url.pathname;
            const requestContext = appContext.createRequestContext(requestEnvironment, request);

            const response = await router.handleRequest(requestContext, request, new ServerResponse());

            trace.ok({ pathname });

            return new Response(response.body, {
                status: response.status,
                headers: response.headers,
            });
        } catch (error) {
            logger.error('worker fetch error', null, error);

            // Report the failure to the Workers runtime without throwing out of fetch(). A
            // throw here would discard the response below and serve Cloudflare's own error
            // page instead, but simply returning a 500 would leave the invocation recorded
            // as a success: no exception event.
            // Rejecting a waitUntil() promise gives us both — the platform records the
            // exception with its stack, and the client still gets our response.
            cloudflare.waitUntil(waitToThrow(wait, 1000, error));

            // Last resort: the routing pipeline could not turn this error into a response.
            // mapErrorToJsonError() redacts the message of any error which is not a
            // public-safe HttpError, so nothing internal leaks.
            const payload = {
                errors: [ HttpRouter.mapErrorToJsonError(error) ],
            };

            trace.error({ pathname });

            return new Response(JSON.stringify(payload, null, 4), {
                status: 500,
                headers: {
                    'content-type': 'application/vnd.api+json',
                    // This response bypasses the router, which otherwise enforces the cache policy.
                    'cache-control': 'no-store',
                },
            });
        }
    }

    return { fetch: handleFetch };
}

async function waitToThrow(wait, milliseconds, error) {
    await wait(milliseconds);
    throw error;
}
