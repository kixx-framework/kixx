import RequestContext from './request-context.js';
import BaseContext from './base-context.js';
import deepFreeze from '../utils/deep-freeze.js';
import {
    assert,
    isFunction,
    isObjectNotNull,
    assertArray,
    assertNonEmptyString,
} from '../assertions/mod.js';


/**
 * @typedef {import('../logger/logger.js').default} Logger
 */

/**
 * @typedef {import('./app-runtime.js').default} AppRuntime
 */

/**
 * A migration a manifest declares, as the generated registry lists it. Core
 * only carries the list; the plugin that runs migrations defines what the
 * module must export.
 * @typedef {Object} DeclaredMigration
 * @property {string} owner - `kixx`, a plugin's name, or `app`
 * @property {string} id - The migration's id, such as `2026-12-17-add-index`
 * @property {Object} module - The migration module's namespace object
 */

/**
 * A background job a manifest declares, as the generated registry lists it.
 * Core only carries the list; the plugin that runs jobs defines what the
 * module must export.
 * @typedef {Object} DeclaredJob
 * @property {string} owner - `kixx`, a plugin's name, or `app`
 * @property {string} name - The job's name, such as `send-digest`
 * @property {Object} module - The job module's namespace object
 */

/**
 * Grants a manifest adds to a role, as the generated registry lists them.
 * Core only carries the list; the plugin that owns roles defines what a role
 * is and evaluates the grants.
 * @typedef {Object} DeclaredPermission
 * @property {string} owner - `kixx`, a plugin's name, or `app`
 * @property {string} role - The role's id, such as `developer`
 * @property {Array<{ action: (string|string[]), resource: string }>} grants
 */

/**
 * A link a manifest adds to the admin panel's navigation, as the generated
 * registry lists it. Core only carries the list; the plugin that hosts the
 * panel defines the groups and decides who sees an item.
 * @typedef {Object} DeclaredNavigationItem
 * @property {string} owner - A plugin's name, or `app`
 * @property {string} group - The navigation group's id
 * @property {string} label
 * @property {string} description
 * @property {string} path - Pathname relative to the panel's mount
 * @property {{ action: string, resource: string }} [permission] - What a user must be granted to see the item
 */


/**
 * Application-scoped context that owns the shared service and collection
 * registries and spawns a per-request RequestContext for each incoming request.
 *
 * One ApplicationContext exists for the lifetime of the process. It holds the
 * root logger, application config, environment, and runtime metadata, and
 * exposes registration and lookup helpers for services and collections. The
 * service and collection registries it owns are shared by reference with every
 * RequestContext it creates, so registrations made here are visible to later
 * requests.
 *
 * @extends BaseContext
 */
export default class ApplicationContext extends BaseContext {

    #services = new Map();
    #collections = new Map();
    #closed = false;
    #migrations;
    #jobs;
    #permissions;
    #adminPanel;

    /**
     * @param {Object} options
     * @param {Logger} options.logger - Root application logger shared with every request context.
     * @param {Object} [options.config] - Resolved application configuration shared with every request context.
     * @param {Object} options.env - Environment variables, secrets, and platform bindings.
     * @param {AppRuntime} options.runtime - Runtime metadata shared with every request context.
     * @param {DeclaredMigration[]} [options.migrations] - Declared migrations, sorted by id. Defaults to an empty list.
     * @param {DeclaredJob[]} [options.jobs] - Declared jobs, sorted by name. Defaults to an empty list.
     * @param {DeclaredPermission[]} [options.permissions] - Declared grants, in the registry's order. Defaults to an empty list.
     * @param {{ navigation: DeclaredNavigationItem[] }} [options.adminPanel] - What the manifests add to the admin panel. Defaults to an empty navigation list.
     * @throws {AssertionError} When options.migrations, options.jobs, options.permissions, or options.adminPanel.navigation is given and is not an array
     */
    constructor(options) {
        const {
            config,
            env,
            logger,
            runtime,
            migrations = [],
            jobs = [],
            permissions = [],
            adminPanel = { navigation: [] },
        } = options ?? {};

        super({ config, env, logger, runtime });

        assertArray(migrations, 'ApplicationContext: options.migrations');
        assertArray(jobs, 'ApplicationContext: options.jobs');
        assertArray(permissions, 'ApplicationContext: options.permissions');
        assertArray(adminPanel?.navigation, 'ApplicationContext: options.adminPanel.navigation');

        // Frozen one level deep only: each `module` is a module namespace,
        // which is already sealed and must not be walked.
        this.#migrations = Object.freeze(migrations.map((migration) => Object.freeze({ ...migration })));
        this.#jobs = Object.freeze(jobs.map((job) => Object.freeze({ ...job })));

        // Plain data all the way down, so each is copied and frozen whole.
        this.#permissions = deepFreeze(structuredClone(permissions));
        this.#adminPanel = deepFreeze({ navigation: structuredClone(adminPanel.navigation) });
    }

    /**
     * Every migration the installed manifests declare, sorted by id, as the
     * generated registry lists it. Frozen. Core never runs them.
     * @type {ReadonlyArray<DeclaredMigration>}
     */
    get migrations() {
        return this.#migrations;
    }

    /**
     * Every background job the installed manifests declare, sorted by name, as
     * the generated registry lists it. Frozen. Core never runs them.
     * @type {ReadonlyArray<DeclaredJob>}
     */
    get jobs() {
        return this.#jobs;
    }

    /**
     * Every grant the installed manifests add to a role: core's, then each
     * plugin's in lifecycle order, then the app's. Deeply frozen. Core never
     * evaluates them.
     * @type {ReadonlyArray<DeclaredPermission>}
     */
    get permissions() {
        return this.#permissions;
    }

    /**
     * What the installed manifests add to the admin panel. `navigation` holds
     * the items of the plugin that hosts the panel, then every other plugin's
     * in lifecycle order, then the app's. Deeply frozen. Core shows none.
     * @type {{ navigation: ReadonlyArray<DeclaredNavigationItem> }}
     */
    get adminPanel() {
        return this.#adminPanel;
    }

    /**
     * Registers a service instance for later retrieval via getService().
     * @param {string} name - Service identifier for lookup
     * @param {Object} service - Service instance to register
     * @returns {ApplicationContext} This context instance for method chaining
     * @throws {AssertionError} When name is not a non-empty string
     * @throws {AssertionError} When service is not a non-null object
     */
    registerService(name, service) {
        assertNonEmptyString(name, 'Service name must be a non-empty string');
        assert(isObjectNotNull(service), `Service "${ name }" must be a non-null object`);
        this.#services.set(name, service);
        return this;
    }

    /**
     * Returns a previously registered service.
     * @param {string} name - Service identifier (e.g. `kixx.Datastore`)
     * @returns {Object} The registered instance
     * @throws {AssertionError} When name is not a non-empty string
     * @throws {AssertionError} When no service is registered under `name`
     */
    getService(name) {
        assertNonEmptyString(name, 'Service name must be a non-empty string');
        assert(this.#services.has(name), `The service "${ name }" is not registered`);
        return this.#services.get(name);
    }

    /**
     * Reports whether a service is registered, so a caller can treat it as
     * optional. getService() asserts when the service is missing.
     * @param {string} name - Service identifier
     * @returns {boolean} True when a service is registered under `name`
     * @throws {AssertionError} When name is not a non-empty string
     */
    hasService(name) {
        assertNonEmptyString(name, 'Service name must be a non-empty string');
        return this.#services.has(name);
    }

    /**
     * Registers a collection instance for later retrieval via getCollection().
     * @param {string} name - Collection identifier for lookup
     * @param {Object} collection - Collection instance to register
     * @returns {ApplicationContext} This context instance for method chaining
     * @throws {AssertionError} When name is not a non-empty string
     * @throws {AssertionError} When collection is not a non-null object
     */
    registerCollection(name, collection) {
        assertNonEmptyString(name, 'Collection name must be a non-empty string');
        assert(isObjectNotNull(collection), `Collection "${ name }" must be a non-null object`);
        this.#collections.set(name, collection);
        return this;
    }

    /**
     * Returns a previously registered collection.
     * @param {string} name - Collection identifier (e.g. `app.User`)
     * @returns {Object} The registered instance
     * @throws {AssertionError} When name is not a non-empty string
     * @throws {AssertionError} When no collection is registered under `name`
     */
    getCollection(name) {
        assertNonEmptyString(name, 'Collection name must be a non-empty string');
        assert(this.#collections.has(name), `The collection "${ name }" is not registered`);
        return this.#collections.get(name);
    }

    /**
     * Creates a RequestContext for an individual request.
     *
     * The request context receives the request-scoped environment while sharing
     * the application runtime, config, logger, services, and collections. When
     * a request is provided, its `id` becomes the new context's requestId.
     *
     * @param {Object} env - Request-scoped environment variables, secrets, and bindings
     * @param {import('../http-router/server-request-interface.js').ServerRequestInterface} [request]
     *   Request being handled by the context
     * @returns {RequestContext} Context for handling one request
     */
    createRequestContext(env, request) {
        return new RequestContext({
            env,
            config: this.config,
            requestId: request?.id,
            runtime: this.runtime,
            services: this.#services,
            collections: this.#collections,
            logger: this.logger,
        });
    }

    /**
     * Creates a context for work that no request started, such as a wake()
     * hook or a background job.
     *
     * Like a request context it shares the application config, runtime,
     * services, and collections, and carries the given environment. It has no
     * request: `requestId` is undefined and `user` is null.
     *
     * @param {Object} env - Environment variables, secrets, and bindings for this work
     * @param {Object} [options]
     * @param {Logger} [options.logger] - Logger for this work. Defaults to the application's.
     * @returns {RequestContext}
     */
    createBackgroundContext(env, options) {
        const { logger = this.logger } = options ?? {};

        return new RequestContext({
            env,
            config: this.config,
            runtime: this.runtime,
            services: this.#services,
            collections: this.#collections,
            logger,
        });
    }

    /**
     * Closes registered services that expose a `close()` method, releasing
     * resources such as open database connections during process shutdown.
     *
     * Services are closed in reverse registration order (LIFO) so a service is
     * torn down before the services it was built on top of. Each close is
     * awaited and isolated: a failure is logged and the sweep continues, so one
     * throwing or stuck service cannot strand the others. Calling more than once
     * is a no-op.
     *
     * Only services are swept. Connection-owning stores register as services,
     * and each store's own `close()` is idempotent, so closing a wrapper service
     * and its underlying engine service in turn is safe.
     *
     * @async
     * @returns {Promise<void>}
     */
    async close() {
        if (this.#closed) {
            return;
        }
        this.#closed = true;

        // Reverse registration order so a service is torn down before the
        // services it depends on (e.g. a store wrapper before its engine).
        const entries = [ ...this.#services ].reverse();

        for (const [ name, service ] of entries) {
            if (!isFunction(service?.close)) {
                continue;
            }

            try {
                // Await each close so an async teardown (network flush, final
                // checkpoint) completes before the process exits.
                await service.close();
            } catch (cause) {
                // Isolate failures: one service that throws must not prevent the
                // remaining services from closing.
                this.logger.error('error closing service during shutdown', { name }, cause);
            }
        }
    }
}
