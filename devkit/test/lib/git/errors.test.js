import { describe } from 'kixx-test';
import { assert, assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    CommitNotPushedError,
    GitFetchFailedError,
    LiveCommitNotContainedError,
    WorkingTreeDirtyError,
} from '../../../lib/git/errors.js';
import * as errors from '../../../lib/git/errors.js';
import UsageError from '../../../lib/usage-error.js';
import { EXIT_CODE_BY_ERROR_CODE } from '../../../lib/exit-codes.js';


// Each class with the `code` its instances carry.
const CLASSES = Object.freeze([
    [ WorkingTreeDirtyError, 'WorkingTreeDirty' ],
    [ CommitNotPushedError, 'CommitNotPushed' ],
    [ LiveCommitNotContainedError, 'LiveCommitNotContained' ],
    [ GitFetchFailedError, 'GitFetchFailedError' ],
]);


describe('git/errors', ({ it }) => {

    it('exports the four classes and nothing else', () => {
        assertEqual(
            'CommitNotPushedError,GitFetchFailedError,LiveCommitNotContainedError,WorkingTreeDirtyError',
            Object.keys(errors).sort().join(','),
        );
    });

    it('gives each of the three refusals a row of the exit-code table', () => {
        assertEqual(15, EXIT_CODE_BY_ERROR_CODE[WorkingTreeDirtyError.code]);
        assertEqual(16, EXIT_CODE_BY_ERROR_CODE[CommitNotPushedError.code]);
        assertEqual(17, EXIT_CODE_BY_ERROR_CODE[LiveCommitNotContainedError.code]);
    });

    it('gives a failed fetch no row, so it exits 2', () => {
        assert(!Object.hasOwn(EXIT_CODE_BY_ERROR_CODE, new GitFetchFailedError('No network.').code), 'no row');
    });

    for (const [ GitError, code ] of CLASSES) {
        it(`makes a ${ GitError.name } a UsageError with its name and code`, () => {
            const error = new GitError('Refused.');

            assert(error instanceof UsageError, 'a UsageError');
            assertEqual(GitError.name, error.name);
            assertEqual(code, error.code);
            assertEqual('Refused.', error.message);
            assert(!Object.hasOwn(error, 'cause'), 'no cause');
            assert(!Object.hasOwn(error, 'data'), 'no data');
        });

        it(`keeps the cause and the data of a ${ GitError.name }`, () => {
            const cause = new Error('git said no');
            const data = { branch: 'main' };
            const error = new GitError('Refused.', { cause, data });

            assertEqual(cause, error.cause);
            assertEqual(data, error.data);
        });

        it(`leaves out data that is not a plain object from a ${ GitError.name }`, () => {
            for (const data of [ undefined, null, 'text', 7, [ 1 ], new Map() ]) {
                assert(!Object.hasOwn(new GitError('Refused.', { data }), 'data'), `data ${ String(data) }`);
            }
        });
    }
});
