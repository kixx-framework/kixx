import { setImmediate } from 'node:timers';


/**
 * Timers that fire only when a test says so. Pass `setTimeout` and
 * `clearTimeout` to the code under test in place of the globals.
 */
export function createManualTimers() {
    const pending = [];
    const cleared = [];
    const waiting = [];

    return {
        pending,
        cleared,

        setTimeout(callback, ms) {
            const timer = {
                ms,
                unref() {},
                fire() {
                    pending.splice(pending.indexOf(timer), 1);
                    callback();
                },
            };

            pending.push(timer);

            const index = waiting.findIndex((waiter) => waiter.ms === ms);

            if (index !== -1) {
                waiting.splice(index, 1)[0].resolve(timer);
            }

            return timer;
        },

        clearTimeout(timer) {
            const index = pending.indexOf(timer);

            if (index !== -1) {
                pending.splice(index, 1);
                cleared.push(timer);
            }
        },

        // Resolves with a pending timer of the given delay, once there is one.
        next(ms) {
            const timer = pending.find((candidate) => candidate.ms === ms);

            return timer ? Promise.resolve(timer) : new Promise((resolve) => {
                waiting.push({ ms, resolve });
            });
        },
    };
}

/**
 * Resolves once every promise that can settle without a timer or I/O has.
 * It waits for no time to pass.
 * @returns {Promise<void>}
 */
export function settlePromises() {
    return new Promise((resolve) => {
        setImmediate(resolve);
    });
}
