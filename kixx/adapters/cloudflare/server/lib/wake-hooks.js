import { assertArray, assertFunction, isFunction } from '../../../../assertions/mod.js';


// How long after an attempt starts another request may try the hook again.
// The platform cuts off waitUntil() work after 30 seconds, so an attempt that
// is still unresolved by then is dead.
const RETRY_INTERVAL_MS = 60000;


/**
 * Runs the lifecycle modules' wake() hooks, each until it succeeds once in
 * this isolate.
 *
 * Each hook has its own state: done, or the time from which it may run. The
 * time moves on when an attempt starts, not when it fails, and that one rule
 * covers three cases. Requests that arrive together make one attempt, a hook
 * that keeps failing is tried at most once a minute, and an attempt the
 * platform cut off is tried again.
 *
 * No promise is kept between calls: Workers forbids one request from waiting
 * on another's work.
 */
export default class WakeHooks {

    #hooks;
    #now;
    #wait;
    #logger;
    #createContext;

    /**
     * @param {Object} options
     * @param {Array<[string, Object]>} options.lifecycleModules - Module name and lifecycle module pairs; a module without a wake() is ignored
     * @param {function(): number} options.now - The current time in milliseconds
     * @param {function(number): Promise<void>} options.wait - Resolves after a number of milliseconds
     * @param {import('../../../../logger/logger.js').default} options.logger
     * @param {function(Object): import('../../../../context/request-context.js').default} options.createContext - Creates a background context over a request's environment
     */
    constructor(options) {
        const {
            lifecycleModules,
            now,
            wait,
            logger,
            createContext,
        } = options ?? {};

        assertArray(lifecycleModules, 'WakeHooks: options.lifecycleModules');
        assertFunction(now, 'WakeHooks: options.now');
        assertFunction(wait, 'WakeHooks: options.wait');
        assertFunction(createContext, 'WakeHooks: options.createContext');

        this.#now = now;
        this.#wait = wait;
        this.#logger = logger;
        this.#createContext = createContext;

        this.#hooks = lifecycleModules
            .filter(([ , lifecycleModule ]) => isFunction(lifecycleModule?.wake))
            .map(([ name, lifecycleModule ]) => ({ name, lifecycleModule, isDone: false, mayRunFrom: -Infinity }));
    }

    /**
     * Starts one attempt of every hook that is due.
     *
     * The hooks are claimed before this returns, and called one turn later, so
     * a hook's synchronous work can't delay a response that is ready.
     * @param {Object} env - The environment of the request that is waking the isolate
     * @returns {Promise<void>|null} A promise for waitUntil(), which never rejects, or null when no hook is due
     */
    runDue(env) {
        // The usual case after the first request, so it doesn't read the clock.
        const pending = this.#hooks.filter((hook) => !hook.isDone);

        if (pending.length === 0) {
            return null;
        }

        const time = this.#now();
        const due = pending.filter((hook) => time >= hook.mayRunFrom);

        if (due.length === 0) {
            return null;
        }

        for (const hook of due) {
            hook.mayRunFrom = time + RETRY_INTERVAL_MS;
        }

        return this.#runAfterResponse(due, env);
    }

    async #runAfterResponse(hooks, env) {
        try {
            await this.#wait(0);
        } catch (cause) {
            this.#logger.error('error waiting to wake plugins', null, cause);
            return;
        }

        await Promise.all(hooks.map((hook) => this.#runHook(hook, env)));
    }

    async #runHook(hook, env) {
        try {
            await hook.lifecycleModule.wake(this.#createContext(env));
            hook.isDone = true;
        } catch (cause) {
            // Isolate failures: one module that throws must not affect the rest.
            this.#logger.error('error waking plugin', { name: hook.name }, cause);
        }
    }
}
