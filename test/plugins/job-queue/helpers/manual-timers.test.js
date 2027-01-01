import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { createManualTimers, settlePromises } from './manual-timers.js';


describe('createManualTimers()', ({ it }) => {
    it('fires a timer once, only when the test does', () => {
        const timers = createManualTimers();
        let calls = 0;

        const timer = timers.setTimeout(() => {
            calls += 1;
        }, 50);

        assertEqual(0, calls);
        assertEqual(timer, timers.pending[0]);

        timer.fire();

        assertEqual(1, calls);
        assertEqual(0, timers.pending.length);
        assertEqual(0, timers.cleared.length);
    });

    it('records a cleared timer, and ignores one that has fired', () => {
        const timers = createManualTimers();
        const first = timers.setTimeout(() => {}, 50);
        const second = timers.setTimeout(() => {}, 60);

        first.fire();
        timers.clearTimeout(first);
        timers.clearTimeout(second);

        assertEqual(0, timers.pending.length);
        assertEqual(1, timers.cleared.length);
        assertEqual(second, timers.cleared[0]);
    });

    it('resolves next() with a timer of the given delay, set before or after', async () => {
        const timers = createManualTimers();
        const before = timers.setTimeout(() => {}, 50);
        const waiting = timers.next(60);

        assertEqual(before, await timers.next(50));

        const after = timers.setTimeout(() => {}, 60);

        assertEqual(after, await waiting);
    });
});

describe('settlePromises()', ({ it }) => {
    it('resolves after a chain of settled promises', async () => {
        let steps = 0;

        const chain = (async () => {
            for (let i = 0; i < 100; i += 1) {
                await null;
                steps += 1;
            }
        })();

        await settlePromises();

        assertEqual(100, steps);
        await chain;
    });
});
