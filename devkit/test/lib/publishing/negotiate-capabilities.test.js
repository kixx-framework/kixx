import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';

import { getExitCodeForError } from '../../../lib/exit-codes.js';
import UsageError from '../../../lib/usage-error.js';

import * as negotiateCapabilitiesModule from '../../../lib/publishing/negotiate-capabilities.js';
import negotiateCapabilities, {
    BUILD_ASSIGNMENT_PROTOCOL_VERSION,
    readContentContract,
} from '../../../lib/publishing/negotiate-capabilities.js';


// What the project's Kixx writes; the caller passes it in.
const EXPECTED = Object.freeze({ contentContractVersion: 2, addressingFormat: 4 });


describe('publishing/negotiate-capabilities', ({ it }) => {
    it('accepts a server serving format 4 and assignment protocol 4', async () => {
        const client = makeClient();

        const capabilities = await negotiateCapabilities(client, EXPECTED);

        assertEqual(1, client.discoveryCount);
        assertEqual(4, capabilities.addressingFormat);
        assertEqual(26_214_400, capabilities.limits.maxObjectBytes);
    });

    it('pins only the protocol of the requests this client sends', () => {
        assertEqual(4, BUILD_ASSIGNMENT_PROTOCOL_VERSION);
        // The one value among the exports. The content contract and the
        // addressing format are read from the project.
        assertEqual(
            'BUILD_ASSIGNMENT_PROTOCOL_VERSION,UnsupportedServerError,default,readContentContract',
            Object.keys(negotiateCapabilitiesModule).toSorted().join(','),
        );
    });

    it('reads the contract the project\'s Kixx writes from its tooling', () => {
        const expected = readContentContract({
            tooling: { CONTENT_CONTRACT_VERSION: 3, ADDRESSING_FORMAT: 5, compileProjectContent() {} },
        });

        assertEqual(JSON.stringify({ contentContractVersion: 3, addressingFormat: 5 }), JSON.stringify(expected));
    });

    it('refuses a project whose tooling lacks a contract constant, as an unsupported project version', () => {
        for (const [ core, name ] of [
            [ { ADDRESSING_FORMAT: 4 }, 'CONTENT_CONTRACT_VERSION' ],
            [ { CONTENT_CONTRACT_VERSION: 2 }, 'ADDRESSING_FORMAT' ],
            [ { CONTENT_CONTRACT_VERSION: '2', ADDRESSING_FORMAT: 4 }, 'CONTENT_CONTRACT_VERSION' ],
            [ { CONTENT_CONTRACT_VERSION: 2, ADDRESSING_FORMAT: 4.5 }, 'ADDRESSING_FORMAT' ],
            [ undefined, 'CONTENT_CONTRACT_VERSION' ],
        ]) {
            const caught = catchError(() => readContentContract({ tooling: core }));

            assertEqual('UnsupportedProjectVersion', caught?.code, name);
            assertEqual(3, getExitCodeForError(caught));
            assertMatches(`kixx/tooling/mod.js does not export ${ name } as an integer`, caught.message);
            assertMatches('Upgrade the project\'s Kixx', caught.message);
        }
    });

    it('compares the server with the versions it is given', async () => {
        const expected = { contentContractVersion: 3, addressingFormat: 5 };

        const accepted = await negotiateCapabilities(
            makeClient({ contentContractVersion: 3, addressingFormat: 5 }),
            expected,
        );
        const caught = await catchAsyncError(() => negotiateCapabilities(makeClient(), expected));

        assertEqual(5, accepted.addressingFormat);
        assertMatches('- Content contract: the server reports 2, and this project\'s Kixx writes 3.', caught.message);
        assertMatches('- Addressing format: the server reports 4, and this project\'s Kixx writes 5.', caught.message);
        assertNotMatches('Build assignment protocol', caught.message);
    });

    it('requires the expected versions before any request', async () => {
        for (const expected of [
            undefined,
            {},
            { contentContractVersion: 2 },
            { addressingFormat: 4 },
            { contentContractVersion: '2', addressingFormat: 4 },
        ]) {
            const client = makeClient();
            const caught = await catchAsyncError(() => negotiateCapabilities(client, expected));

            assertEqual('AssertionError', caught?.name);
            assertEqual(0, client.discoveryCount);
        }
    });

    it('ignores capabilities it does not recognize', async () => {
        const client = makeClient({ somethingNewer: 'ignored' });

        const capabilities = await negotiateCapabilities(client, EXPECTED);

        assertEqual('ignored', capabilities.somethingNewer);
    });

    it('rejects a mismatched content contract', async () => {
        const client = makeClient({ contentContractVersion: 1 });

        const caught = await catchAsyncError(() => negotiateCapabilities(client, EXPECTED));

        assertEqual('UnsupportedServerError', caught.name);
        assertEqual(
            'Content contract: the server reports 1, and this project\'s Kixx writes 2.',
            caught.differences.join('\n'),
        );
        assert(Object.isFrozen(caught.differences), 'the differences are frozen');
        assertEqual(
            [
                'The deployed app and this project don\'t agree on the Publishing API, so nothing was sent.',
                '- Content contract: the server reports 1, and this project\'s Kixx writes 2.',
                'Upgrade the deployed app\'s Kixx, or use the kixx-dev that matches it.',
            ].join('\n'),
            caught.message,
        );
    });

    it('rejects a mismatched addressing format', async () => {
        const client = makeClient({ addressingFormat: 3 });

        const caught = await catchAsyncError(() => negotiateCapabilities(client, EXPECTED));

        assertEqual('UnsupportedServerError', caught.name);
        assertMatches('- Addressing format: the server reports 3, and this project\'s Kixx writes 4.', caught.message);
        assertNotMatches('Content contract', caught.message);
        assertNotMatches('Build assignment protocol', caught.message);
    });

    it('reports an absent assignment protocol version as none', async () => {
        const client = makeClient({ buildAssignmentProtocolVersion: undefined });

        const caught = await catchAsyncError(() => negotiateCapabilities(client, EXPECTED));

        assertEqual('UnsupportedServerError', caught.name);
        assertMatches('- Build assignment protocol: the server reports none, and this kixx-dev speaks 4.', caught.message);
    });

    it('rejects an assignment protocol version this client does not speak', async () => {
        const client = makeClient({ buildAssignmentProtocolVersion: 3 });

        const caught = await catchAsyncError(() => negotiateCapabilities(client, EXPECTED));

        assertEqual('UnsupportedServerError', caught.name);
        assertMatches('- Build assignment protocol: the server reports 3, and this kixx-dev speaks 4.', caught.message);
        assertNotMatches('Content contract', caught.message);
        assertNotMatches('Addressing format', caught.message);
    });

    it('reports every mismatch at once', async () => {
        const client = makeClient({
            contentContractVersion: 1,
            addressingFormat: 3,
            buildAssignmentProtocolVersion: undefined,
        });

        const caught = await catchAsyncError(() => negotiateCapabilities(client, EXPECTED));

        assertEqual(
            [
                'The deployed app and this project don\'t agree on the Publishing API, so nothing was sent.',
                '- Build assignment protocol: the server reports none, and this kixx-dev speaks 4.',
                '- Content contract: the server reports 1, and this project\'s Kixx writes 2.',
                '- Addressing format: the server reports 3, and this project\'s Kixx writes 4.',
                'Upgrade the deployed app\'s Kixx, or use the kixx-dev that matches it.',
            ].join('\n'),
            caught.message,
        );
    });

    it('reports a server it can\'t publish to as a usage error that exits 2 and says what to do', async () => {
        const client = makeClient({ addressingFormat: 3 });

        const caught = await catchAsyncError(() => negotiateCapabilities(client, EXPECTED));

        // Printed without a stack: the fix is the user's, not this tool's.
        assert(caught instanceof UsageError);
        assertEqual('UnsupportedServerError', caught.code);
        assertEqual(2, getExitCodeForError(caught));
        assertMatches('Upgrade the deployed app\'s Kixx, or use the kixx-dev that matches it.', caught.message);
    });

    // The v6 text named a development server and commands this version
    // doesn't have.
    it('names no command and no development-only caveat', async () => {
        const client = makeClient({
            contentContractVersion: 1,
            addressingFormat: 3,
            buildAssignmentProtocolVersion: 2,
        });

        const { message } = await catchAsyncError(() => negotiateCapabilities(client, EXPECTED));

        assertNotMatches(/development/i, message);
        assertNotMatches(/legacy|v6|deployment/i, message);
        assertNotMatches(/kixx-dev [a-z]/, message.replace('kixx-dev speaks', '').replace('kixx-dev that matches', ''));
    });

    it('propagates a discovery failure unchanged', async () => {
        const failure = new Error('network down');
        const client = {
            discoveryCount: 0,
            discover() {
                return Promise.reject(failure);
            },
        };

        const caught = await catchAsyncError(() => negotiateCapabilities(client, EXPECTED));

        assertEqual(failure, caught);
    });
});

function makeClient(overrides) {
    const capabilities = {
        runningBuildId: 'production',
        contentContractVersion: 2,
        addressingFormat: 4,
        buildAssignmentProtocolVersion: 4,
        limits: {
            maxObjectBytes: 26_214_400,
            maxObjectStatusIds: 100,
            maxManifestEntries: 10_000,
        },
        ...overrides,
    };

    return {
        discoveryCount: 0,
        async discover() {
            this.discoveryCount += 1;
            return await Promise.resolve(capabilities);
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

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}
