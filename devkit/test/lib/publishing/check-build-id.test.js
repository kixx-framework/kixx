import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { MAX_BUILD_ID_LENGTH, checkBuildId } from '../../../lib/publishing/check-build-id.js';


// The project's rule is the project's: this one refuses a space.
function makeTooling(calls) {
    return {
        async loadBuildId() {
            calls.push('loadBuildId');
            return { isValidBuildId: (value) => !value.includes(' ') };
        },
    };
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('publishing/check-build-id', ({ it }) => {
    it('accepts an id the project\'s rule accepts, up to the length a Release records', async () => {
        const calls = [];

        await checkBuildId({ buildId: 'build-1', tooling: makeTooling(calls) });
        await checkBuildId({ buildId: 'b'.repeat(MAX_BUILD_ID_LENGTH), tooling: makeTooling(calls) });

        assertEqual(256, MAX_BUILD_ID_LENGTH);
        assertEqual(2, calls.length);
    });

    it('refuses a longer id before it loads the project\'s rule', async () => {
        const calls = [];

        const error = await catchAsyncError(() => checkBuildId({ buildId: 'b'.repeat(257), tooling: makeTooling(calls) }));

        assertEqual('UsageError', error?.name);
        assertEqual(
            'The --build-id value is 257 characters long, and the server records a build id of at most 256. '
            + 'Choose a shorter one. A build id holds only letters, digits, "_", ".", and "-".',
            error.message,
        );
        assertEqual(0, calls.length);
    });

    it('refuses an id the project\'s rule refuses', async () => {
        const error = await catchAsyncError(() => checkBuildId({ buildId: 'a b', tooling: makeTooling([]) }));

        assertEqual('UsageError', error?.name);
        assertEqual(
            'The --build-id value "a b" is not a build id. A build id holds only letters, digits, "_", ".", and "-", '
            + 'with no dot at the start and no two dots in a row. The server refuses to start with any other build '
            + 'id, so content staged under this one could never go live.',
            error.message,
        );
    });

    it('names the value as the caller does', async () => {
        const error = await catchAsyncError(() => {
            return checkBuildId({ buildId: 'a b', optionName: 'generated build id', tooling: makeTooling([]) });
        });

        assertMatches('The generated build id value "a b" is not a build id.', error.message);
    });
});
