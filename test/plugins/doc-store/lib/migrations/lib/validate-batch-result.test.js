import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import { validateBatchResult } from '../../../../../../plugins/doc-store/lib/migrations/lib/validate-batch-result.js';


function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('validateBatchResult', ({ it }) => {
    it('returns a valid result unchanged', () => {
        const done = { done: true, cursor: null, stats: { scanned: 1 } };
        const more = { done: false, cursor: 'b', stats: {} };

        assertEqual(done, validateBatchResult(done, null));
        assertEqual(more, validateBatchResult(more, 'a'));
    });

    it('rejects each contract violation', () => {
        const cases = [
            [ null, null, 'plain object' ],
            [ { done: 'yes', cursor: null, stats: {} }, null, 'done must be a boolean' ],
            [ { done: true, cursor: 'a', stats: {} }, null, 'cursor must be null' ],
            [ { done: false, cursor: '', stats: {} }, null, 'non-empty string' ],
            [ { done: false, cursor: 'a', stats: {} }, 'a', 'advance' ],
            [ { done: true, cursor: null, stats: { a: NaN } }, null, 'finite numbers' ],
            [ { done: true, cursor: null }, null, 'finite numbers' ],
        ];

        for (const [ result, input, matcher ] of cases) {
            const error = catchError(() => validateBatchResult(result, input));
            assertEqual('InvalidMigrationBatchResultError', error?.name, matcher);
            assertMatches(matcher, error.message);
        }
    });
});
