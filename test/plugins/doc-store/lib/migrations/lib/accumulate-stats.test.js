import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { accumulateStats } from '../../../../../../plugins/doc-store/lib/migrations/lib/accumulate-stats.js';


function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('accumulateStats', ({ it }) => {
    it('adds batch counters to the previous ones without mutating either', () => {
        const previous = { scanned: 10, updated: 2 };
        const batch = { scanned: 5, skipped: 1 };

        const result = accumulateStats(previous, batch);

        assertEqual(JSON.stringify({ scanned: 15, updated: 2, skipped: 1 }), JSON.stringify(result));
        assertEqual(10, previous.scanned);
        assertEqual(undefined, batch.updated);
    });

    it('refuses anything but plain objects of finite numbers, and an infinite sum', () => {
        for (const [ previous, batch ] of [
            [ null, {} ],
            [ {}, [] ],
            [ { a: 'x' }, {} ],
            [ {}, { a: Infinity } ],
            [ { a: Number.MAX_VALUE }, { a: Number.MAX_VALUE } ],
        ]) {
            assertEqual('AssertionError', catchError(() => accumulateStats(previous, batch))?.name);
        }
    });
});
