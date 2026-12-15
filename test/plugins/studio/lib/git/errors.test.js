import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { GitError } from '../../../../../plugins/studio/lib/git/errors.js';


describe('git/errors GitError', ({ it }) => {

    it('exposes name, code, message, data and cause', () => {
        const cause = new Error('underlying');
        const error = new GitError('ParseError', 'bad bytes', {
            data: { reason: 'adler32-mismatch' },
            cause,
        });

        assertEqual('GitError', error.name);
        assertEqual('ParseError', error.code);
        assertEqual('bad bytes', error.message);
        assertEqual('adler32-mismatch', error.data.reason);
        assertEqual(cause, error.cause);
    });

    it('defaults data to an empty object and has no cause', () => {
        const error = new GitError('NotFound', 'missing');

        assertEqual(0, Object.keys(error.data).length);
        assertEqual(false, 'cause' in error);
    });

    it('captures a stack trace', () => {
        const error = new GitError('Conflict', 'lost race');

        assert(typeof error.stack === 'string');
    });
});
