import Logger from '../logger/logger.js';
import ApplicationContext from './application-context.js';
import AppRuntime from './app-runtime.js';
import { assertDeclaredSecrets } from '../config/secrets-manifest.js';
import {
    assert,
    assertArray,
    assertFunction,
    isFunction,
    isUndefined,
} from '../assertions/mod.js';


/**
 * @typedef {import('../logger/logger.js').default} Logger
 */

/**
 * @typedef {import('../config/secrets-manifest.js').SecretsManifest} SecretsManifest
 */

/**
 * A lifecycle module. Every hook is optional, and each but wake() receives
 * the ApplicationContext as its first argument.
 * @typedef {Object} PluginModule
 * @property {Function} [register] - Constructs the adapter and registers it. Must not call context.getService().
 * @property {Function} [initialize] - Wires up dependencies between already-registered services.
 * @property {Function} [start] - Begins long-running work, such as a job loop. Also receives `{ onUnexpectedError }`, a function to call with an error the work can't recover from. May be async.
 * @property {Function} [stop] - Ends long-running work. Must be safe when start() never ran, failed, or is still pending. Requests may still be in flight. May be async.
 * @property {Function} [wake] - Runs once per Cloudflare isolate, after a request's response is built. Receives a background RequestContext, not the ApplicationContext. Only a Cloudflare Worker calls it. Must be safe to run many times. May be async.
 */

/**
 * @typedef {import('./application-context.js').DeclaredMigration} DeclaredMigration
 */

/**
 * @typedef {import('./application-context.js').DeclaredJob} DeclaredJob
 */

/**
 * @typedef {import('./application-context.js').DeclaredPermission} DeclaredPermission
 */

/**
 * @typedef {import('./application-context.js').DeclaredNavigationItem} DeclaredNavigationItem
 */

/**
 * @typedef {Object} BootedApplication
 * @property {ApplicationContext} appContext
 * @property {Logger} logger
 * @property {function(Object=): Promise<void>} start - Runs the start() hooks. See bootApplication().
 * @property {function(): Promise<void>} stop - Runs the stop() hooks. See bootApplication().
 */

/**
 * Builds the ApplicationContext and runs the plugin lifecycle shared by every
 * entry point: check the declared secrets, construct the runtime and logger,
 * register every plugin before initializing any of them, run the application's
 * own register/initialize hooks last, then finalize the logger.
 *
 * This function is the composition step every platform entry point shares. It
 * does not construct a router or translate requests, because that behavior
 * legitimately differs per platform and stays in the entry point.
 *
 * It is synchronous and calls neither start() nor stop(). It returns them for
 * a server that hosts long-running work to call:
 *
 * - `start({ onUnexpectedError })` calls start() on each plugin that exports
 *   it, in the order of `options.plugins`, then on the app, awaiting each
 *   before the next. When a hook throws or rejects, it stops there and rejects
 *   with that error, without calling stop(); the caller decides what follows.
 *   Once stop() has been called it runs no further hook, and resolves.
 *   A second call rejects with an AssertionError.
 * - `stop()` calls stop() on each module that exports it, in reverse: the app
 *   first, then the plugins from last to first. It runs whether or not start()
 *   ran. Each hook is awaited and isolated: a failure is logged and the sweep
 *   continues. A second call does nothing. It does not close services; call
 *   `appContext.close()` afterwards.
 *
 * @param {Object} options
 * @param {Object} options.env - Environment variables, secrets, and platform bindings.
 * @param {Object} options.config - Resolved application configuration.
 * @param {Function} options.LoggerWriter - Platform logger writer constructor.
 * @param {Map<string, PluginModule>} options.plugins - Lifecycle modules, in the order they run.
 * @param {PluginModule} options.app - The application's own lifecycle hooks.
 * @param {SecretsManifest} [options.secrets] - Declared secret names. When given, every name required in config.environment must be set in options.env.
 * @param {function(ApplicationContext): void} [options.onBootError] - Called with the ApplicationContext when a register() or initialize() hook, or the template helper check, throws, before the error is rethrown. A caller that must release what the hooks opened closes it there, or after the throw.
 * @param {DeclaredMigration[]} [options.migrations] - Declared migrations, sorted by id: the generated registry's `migrations` export. The ApplicationContext exposes them as `migrations`; core does nothing else with them. Defaults to an empty list.
 * @param {DeclaredJob[]} [options.jobs] - Declared jobs, sorted by name: the generated registry's `jobs` export. The ApplicationContext exposes them as `jobs`; core does nothing else with them, and reports nothing when no installed plugin runs them. Defaults to an empty list.
 * @param {DeclaredPermission[]} [options.permissions] - Declared grants: the generated registry's `permissions` export. The ApplicationContext exposes them as `permissions`; core does nothing else with them, and reports nothing when no installed plugin reads them. Defaults to an empty list.
 * @param {{ navigation: DeclaredNavigationItem[] }} [options.adminPanel] - What the manifests add to the admin panel: the generated registry's `adminPanel` export. The ApplicationContext exposes it as `adminPanel`; core does nothing else with it, and reports nothing when no installed plugin hosts a panel. Defaults to an empty navigation list.
 * @param {string[]} [options.templateHelpers] - Declared template helper names. When given, HyperviewService must be a registered service: after the app's initialize(), it logs a warning for each difference between these names and the helpers registered. A difference never fails boot.
 * @returns {BootedApplication}
 * @throws {OperationalError} When options.secrets is given and a required secret is missing from options.env
 * @throws {AssertionError} When options.migrations, options.jobs, options.permissions, or options.adminPanel.navigation is given and is not an array
 */
export function bootApplication(options) {
    const {
        env,
        config,
        LoggerWriter,
        plugins,
        app,
        secrets,
        templateHelpers,
        migrations = [],
        jobs = [],
        permissions = [],
        adminPanel = { navigation: [] },
        onBootError,
    } = options ?? {};

    assertArray(migrations, 'bootApplication: options.migrations');
    assertArray(jobs, 'bootApplication: options.jobs');
    assertArray(permissions, 'bootApplication: options.permissions');
    assertArray(adminPanel?.navigation, 'bootApplication: options.adminPanel.navigation');

    // Check before anything is built, so a deployment that lacks a secret
    // opens no store and writes no log before it fails.
    if (!isUndefined(secrets)) {
        assertDeclaredSecrets(env, secrets, { environment: config.environment });
    }

    // BUILD_ID identifies a single deploy rather than an environment, so it stays
    // an environment variable while the application name and log level do not.
    // An empty BUILD_ID (`BUILD_ID=` in a dotenv file) counts as missing, so the
    // server boots and answers 503 rather than failing.
    const runtime = new AppRuntime({
        build: { id: env.BUILD_ID === '' ? undefined : env.BUILD_ID },
        server: { name: config.name },
    });

    // A project may leave out the LOGGER block or its level. The Logger then
    // defaults to INFO. An invalid level still fails boot.
    const logger = new Logger({
        name: config.name,
        level: config.env.LOGGER?.level,
        writer: new LoggerWriter(),
    });

    const appContext = new ApplicationContext({
        env,
        config,
        runtime,
        logger,
        migrations,
        jobs,
        permissions,
        adminPanel,
    });

    try {
        registerAndInitialize({ appContext, plugins, app, templateHelpers });
    } catch (error) {
        // A hook may have opened a store before another threw. Boot is
        // synchronous, so the caller closes it.
        if (isFunction(onBootError)) {
            onBootError(appContext);
        }
        throw error;
    }

    // Finalize the logger to prevent creating infinite child loggers.
    // This must be done *after* the plugins have been registered and initialized.
    logger.finalize();

    // Fixed at boot, so start() and stop() see the modules that were registered
    // even if the caller changes its Map afterwards.
    const lifecycleModules = [ ...plugins.entries(), [ 'app', app ] ];

    let hasStarted = false;
    let hasStopped = false;

    async function start(startOptions) {
        const { onUnexpectedError = () => {} } = startOptions ?? {};

        assert(!hasStarted, 'start() has already been called');
        assertFunction(onUnexpectedError, 'start: options.onUnexpectedError');

        hasStarted = true;

        for (const [ , lifecycleModule ] of lifecycleModules) {
            // A shutdown can begin while a hook is awaited. Its stop() sweep
            // covers every module, so nothing started after it would be stopped.
            if (hasStopped) {
                return;
            }

            if (isFunction(lifecycleModule?.start)) {
                await lifecycleModule.start(appContext, { onUnexpectedError });
            }
        }
    }

    async function stop() {
        if (hasStopped) {
            return;
        }
        hasStopped = true;

        // Reverse order, so a module stops before the modules it was built on.
        for (const [ name, lifecycleModule ] of lifecycleModules.slice().reverse()) {
            if (!isFunction(lifecycleModule?.stop)) {
                continue;
            }

            try {
                await lifecycleModule.stop(appContext);
            } catch (cause) {
                // Isolate failures: one module that throws must not keep the
                // rest from stopping, or the services from closing afterwards.
                logger.error('error stopping plugin during shutdown', { name }, cause);
            }
        }
    }

    return {
        appContext,
        logger,
        start,
        stop,
    };
}

function registerAndInitialize({ appContext, plugins, app, templateHelpers }) {
    // Register all plugins before calling initialize() on each, so registry
    // order between plugins is irrelevant.
    for (const plugin of plugins.values()) {
        if (isFunction(plugin?.register)) {
            plugin.register(appContext);
        }
    }

    for (const plugin of plugins.values()) {
        if (isFunction(plugin?.initialize)) {
            plugin.initialize(appContext);
        }
    }

    if (isFunction(app.register)) {
        app.register(appContext);
    }

    if (isFunction(app.initialize)) {
        app.initialize(appContext);
    }

    // Checked after every initialize(), which is where plugins and the app
    // register their helpers.
    if (!isUndefined(templateHelpers)) {
        appContext.getService('HyperviewService').reportTemplateHelperDifferences(templateHelpers);
    }
}
