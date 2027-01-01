import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import WakeHooks from '../../../../../../kixx/adapters/cloudflare/server/lib/wake-hooks.js';


const RETRY_INTERVAL_MS = 60000;


// Hooks over a clock the test moves and a wait that is over at once. The
// context each hook is given is the environment it was created from.
function makeWakeHooks(modules, options) {
    const clock = { now: 0 };
    const waits = [];
    const logEntries = [];

    const wakeHooks = new WakeHooks(Object.assign({
        lifecycleModules: Object.entries(modules),
        now: () => clock.now,
        wait(milliseconds) {
            waits.push(milliseconds);
            return Promise.resolve();
        },
        logger: {
            error(message, info, error) {
                logEntries.push({ message, info, error });
            },
        },
        createContext: (env) => ({ env }),
    }, options));

    return { wakeHooks, clock, waits, logEntries };
}

// A lifecycle module whose wake() counts its calls and then runs `fn`.
function makeModule(fn = () => {}) {
    const module = {
        contexts: [],
        wake(context) {
            module.contexts.push(context);
            return fn(module.contexts.length);
        },
    };

    return module;
}

function makeDeferred() {
    let resolve;
    const promise = new Promise((resolver) => {
        resolve = resolver;
    });

    return { promise, resolve };
}

// Lets everything that is already settled run.
function nextTurn() {
    return new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}


describe('WakeHooks', ({ it }) => {
    it('returns null, and reads no clock, when no module exports wake()', () => {
        let reads = 0;
        const { wakeHooks, waits } = makeWakeHooks(
            { first: { register() {} }, second: undefined, app: {} },
            { now: () => (reads += 1) },
        );

        assertEqual(null, wakeHooks.runDue({}));
        assertEqual(0, reads);
        assertEqual(0, waits.length);
    });

    it('calls every hook with a context of its own over the given environment', async () => {
        const first = makeModule();
        const second = makeModule();
        const { wakeHooks } = makeWakeHooks({ first, second });
        const env = { NAME: 'value' };

        await wakeHooks.runDue(env);

        assertEqual(env, first.contexts[0].env);
        assertEqual(env, second.contexts[0].env);
        assert(first.contexts[0] !== second.contexts[0], 'expected a context for each hook');
    });

    it('calls no hook before the wait of one turn is over', async () => {
        const turn = makeDeferred();
        const waits = [];
        const module = makeModule();
        const { wakeHooks } = makeWakeHooks({ module }, {
            wait(milliseconds) {
                waits.push(milliseconds);
                return turn.promise;
            },
        });

        const waking = wakeHooks.runDue({});
        await Promise.resolve();

        assertEqual('0', waits.join(','));
        assertEqual(0, module.contexts.length);

        turn.resolve();
        await waking;

        assertEqual(1, module.contexts.length);
    });

    it('makes one attempt for calls that arrive together', async () => {
        const module = makeModule();
        const { wakeHooks } = makeWakeHooks({ module });

        const waking = wakeHooks.runDue({});

        assertEqual(null, wakeHooks.runDue({}));
        assertEqual(null, wakeHooks.runDue({}));

        await waking;

        assertEqual(1, module.contexts.length);
    });

    it('never runs a hook again once it resolved', async () => {
        const module = makeModule(() => Promise.resolve());
        const { wakeHooks, clock } = makeWakeHooks({ module });

        await wakeHooks.runDue({});
        clock.now += RETRY_INTERVAL_MS * 10;

        assertEqual(null, wakeHooks.runDue({}));
        assertEqual(1, module.contexts.length);
    });

    it('logs a hook that throws or rejects by name, runs the others, and never rejects', async () => {
        const thrown = new Error('threw');
        const rejected = new Error('rejected');
        const healthy = makeModule();

        const { wakeHooks, logEntries } = makeWakeHooks({
            throws: makeModule(() => {
                throw thrown;
            }),
            rejects: makeModule(() => Promise.reject(rejected)),
            healthy,
        });

        await wakeHooks.runDue({});

        assertEqual(1, healthy.contexts.length);
        assertEqual(2, logEntries.length);

        const byName = new Map(logEntries.map((entry) => [ entry.info.name, entry ]));

        assertEqual(thrown, byName.get('throws').error);
        assertEqual(rejected, byName.get('rejects').error);
        assertEqual('error waking plugin', byName.get('throws').message);
    });

    it('tries only the failed hook again, 60 seconds after its attempt began', async () => {
        const healthy = makeModule();
        const failing = makeModule((attempt) => {
            if (attempt === 1) {
                throw new Error('not yet');
            }
        });
        const { wakeHooks, clock } = makeWakeHooks({ healthy, failing });

        await wakeHooks.runDue({});

        clock.now = RETRY_INTERVAL_MS - 1;
        assertEqual(null, wakeHooks.runDue({}));

        clock.now = RETRY_INTERVAL_MS;
        await wakeHooks.runDue({ second: true });

        assertEqual(1, healthy.contexts.length);
        assertEqual(2, failing.contexts.length);
        assertEqual(true, failing.contexts[1].env.second);

        clock.now += RETRY_INTERVAL_MS;
        assertEqual(null, wakeHooks.runDue({}));
    });

    it('tries a hook that never settled again after 60 seconds, and holds up no other', async () => {
        const healthy = makeModule();
        const stuck = makeModule((attempt) => (attempt === 1 ? new Promise(() => {}) : null));
        const { wakeHooks, clock } = makeWakeHooks({ stuck, healthy });

        // The platform cuts this one off; nothing may wait for it.
        wakeHooks.runDue({});
        await nextTurn();

        assertEqual(1, stuck.contexts.length);
        assertEqual(1, healthy.contexts.length);

        clock.now = RETRY_INTERVAL_MS - 1;
        assertEqual(null, wakeHooks.runDue({}));

        clock.now = RETRY_INTERVAL_MS;
        await wakeHooks.runDue({});

        assertEqual(2, stuck.contexts.length);
        assertEqual(1, healthy.contexts.length);
    });

    it('logs a context or a wait that fails, and tries again later', async () => {
        const module = makeModule();
        let failure = new Error('no context');
        const { wakeHooks, clock, logEntries } = makeWakeHooks({ module }, {
            createContext(env) {
                if (failure) {
                    throw failure;
                }
                return { env };
            },
        });

        await wakeHooks.runDue({});

        assertEqual(failure, logEntries[0].error);
        assertEqual(0, module.contexts.length);

        failure = null;
        clock.now = RETRY_INTERVAL_MS;
        await wakeHooks.runDue({});

        assertEqual(1, module.contexts.length);

        const broken = makeWakeHooks({ module }, { wait: () => Promise.reject(new Error('no scheduler')) });

        await broken.wakeHooks.runDue({});

        assertEqual('no scheduler', broken.logEntries[0].error.message);
        assertEqual(1, module.contexts.length);
    });
});
