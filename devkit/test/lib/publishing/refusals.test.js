import { describe } from 'kixx-test';
import { assert, assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    BuildCodeMismatchError,
    BuildCodeUnknownError,
    BuildNotFoundError,
    BuildPointerConflictError,
    CodeFingerprintMismatchError,
    DeployKeyRejectedError,
    ServerOverloadedError,
    ServerUnreachableError,
} from '../../../lib/publishing/refusals.js';
import * as refusals from '../../../lib/publishing/refusals.js';
import UsageError from '../../../lib/usage-error.js';
import { EXIT_CODE_BY_ERROR_CODE } from '../../../lib/exit-codes.js';


// Each class with the `code` its instances carry.
const CLASSES = Object.freeze([
    [ CodeFingerprintMismatchError, 'CodeFingerprintMismatch' ],
    [ BuildCodeUnknownError, 'BuildCodeUnknown' ],
    [ BuildCodeMismatchError, 'BuildCodeMismatch' ],
    [ BuildNotFoundError, 'BuildNotFound' ],
    [ DeployKeyRejectedError, 'DeployKeyRejectedError' ],
    [ ServerUnreachableError, 'ServerUnreachableError' ],
    [ ServerOverloadedError, 'ServerOverloadedError' ],
    [ BuildPointerConflictError, 'BuildPointerConflictError' ],
]);


describe('publishing/refusals', ({ it }) => {

    it('exports the eight classes and nothing else', () => {
        assertEqual(
            CLASSES.map(([ RefusalError ]) => RefusalError.name).sort().join(','),
            Object.keys(refusals).sort().join(','),
        );
    });

    it('gives each of the four gate refusals a row of the exit-code table', () => {
        assertEqual(18, EXIT_CODE_BY_ERROR_CODE[CodeFingerprintMismatchError.code]);
        assertEqual(19, EXIT_CODE_BY_ERROR_CODE[BuildCodeUnknownError.code]);
        assertEqual(20, EXIT_CODE_BY_ERROR_CODE[BuildCodeMismatchError.code]);
        assertEqual(21, EXIT_CODE_BY_ERROR_CODE[BuildNotFoundError.code]);
    });

    it('gives the other four no row, so they exit 2', () => {
        const plain = [ DeployKeyRejectedError, ServerUnreachableError, ServerOverloadedError, BuildPointerConflictError ];

        for (const PlainError of plain) {
            assert(!Object.hasOwn(EXIT_CODE_BY_ERROR_CODE, new PlainError('No.').code), PlainError.name);
        }
    });

    for (const [ RefusalError, code ] of CLASSES) {
        it(`makes a ${ RefusalError.name } a UsageError with its name and code`, () => {
            const error = new RefusalError('Refused.');

            assert(error instanceof UsageError, 'a UsageError');
            assertEqual(RefusalError.name, error.name);
            assertEqual(code, error.code);
            assertEqual('Refused.', error.message);
            assert(!Object.hasOwn(error, 'cause'), 'no cause');
            assert(!Object.hasOwn(error, 'data'), 'no data');
        });

        it(`keeps the cause and the data of a ${ RefusalError.name }`, () => {
            const cause = new Error('the server said no');
            const data = { buildId: 'build-1' };
            const error = new RefusalError('Refused.', { cause, data });

            assertEqual(cause, error.cause);
            assertEqual(data, error.data);
        });

        it(`leaves out data that is not a plain object from a ${ RefusalError.name }`, () => {
            for (const data of [ undefined, null, 'text', 7, [ 1 ], new Map() ]) {
                assert(!Object.hasOwn(new RefusalError('Refused.', { data }), 'data'), `data ${ String(data) }`);
            }
        });
    }
});
