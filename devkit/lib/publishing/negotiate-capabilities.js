/**
 * Publishing API capability negotiation.
 * @module publishing/negotiate-capabilities
 */

import { assert, isPlainObject } from '../vendor/kixx-assert/mod.js';
import UsageError from '../usage-error.js';
import { UnsupportedProjectVersionError } from '../project/project-version.js';

/**
 * The build assignment protocol this client speaks: the shape of the build
 * write that `PublishingAPIClient#assignBuild()` sends. Every write declares
 * an `intent`, quotes the build's `assignmentId` as its precondition, and
 * names the commit and the code it comes from.
 *
 * It must equal the protocol version of the Kixx the server runs. There is
 * no fallback to another version: bump it with the client.
 * @type {number}
 * @readonly
 */
export const BUILD_ASSIGNMENT_PROTOCOL_VERSION = 4;

/**
 * A server this client can't publish to: its protocol, its content contract,
 * or its addressing format differs.
 *
 * A usage failure, because the fix is the user's: upgrade the deployed app's
 * Kixx, or use the `kixx-dev` that matches it.
 *
 * `differences` holds one sentence for each value that differs, for a caller
 * that words the failure itself.
 */
export class UnsupportedServerError extends UsageError {
    constructor(message, options) {
        super(message, options);

        this.differences = Object.freeze([ ...(options?.differences ?? []) ]);
    }
}

/**
 * @typedef {Object} ExpectedContract
 * @property {number} contentContractVersion - The Release manifest contract the project's content compiler writes
 * @property {number} addressingFormat - The addressing format the project's content compiler hashes with
 */

/**
 * Reads the two contract values the project's own Kixx writes, for
 * `negotiateCapabilities()`. The devkit holds neither.
 *
 * They are constants of the project's `kixx/tooling/mod.js`, so the loader
 * can't require them as it requires functions: they are checked here, where
 * they are first used.
 * @param {Object} tooling - What the project tooling loader resolved; its `tooling` is the project's `kixx/tooling/mod.js`
 * @returns {ExpectedContract}
 * @throws {UnsupportedProjectVersionError} When the project's tooling lacks either constant
 */
export function readContentContract(tooling) {
    const core = tooling?.tooling;

    return {
        contentContractVersion: readConstant(core, 'CONTENT_CONTRACT_VERSION'),
        addressingFormat: readConstant(core, 'ADDRESSING_FORMAT'),
    };
}

/**
 * Reads the server's capabilities and refuses a server this client can't
 * publish to.
 *
 * The content contract and the addressing format describe what the project's
 * own content compiler writes, so the caller passes them in from the
 * project's Kixx. The build assignment protocol describes the requests this
 * client sends, so it is pinned here.
 *
 * Call this before the first write of any kind: an object upload, a Release,
 * or a build assignment. The client remembers the answer, so calling it
 * again costs no request.
 * @param {Object} client - Publishing API client
 * @param {ExpectedContract} expected - What the project's Kixx writes
 * @returns {Promise<Object>} What the server reported, with its limits
 * @throws {UnsupportedServerError} When one of the three values differs
 */
export default async function negotiateCapabilities(client, expected) {
    assert(isPlainObject(expected), 'negotiateCapabilities() requires the expected contract versions');

    const { contentContractVersion, addressingFormat } = expected;

    assert(
        Number.isInteger(contentContractVersion),
        'negotiateCapabilities() expected.contentContractVersion must be an integer',
    );
    assert(
        Number.isInteger(addressingFormat),
        'negotiateCapabilities() expected.addressingFormat must be an integer',
    );

    const capabilities = await client.discover();
    const differences = [];

    if (capabilities.buildAssignmentProtocolVersion !== BUILD_ASSIGNMENT_PROTOCOL_VERSION) {
        differences.push(
            `Build assignment protocol: the server reports ${ describe(capabilities.buildAssignmentProtocolVersion) }, `
            + `and this kixx-dev speaks ${ BUILD_ASSIGNMENT_PROTOCOL_VERSION }.`,
        );
    }

    if (capabilities.contentContractVersion !== contentContractVersion) {
        differences.push(
            `Content contract: the server reports ${ describe(capabilities.contentContractVersion) }, `
            + `and this project's Kixx writes ${ contentContractVersion }.`,
        );
    }

    if (capabilities.addressingFormat !== addressingFormat) {
        differences.push(
            `Addressing format: the server reports ${ describe(capabilities.addressingFormat) }, `
            + `and this project's Kixx writes ${ addressingFormat }.`,
        );
    }

    // Every difference at once: a server on another version often differs in
    // more than one, and one command at a time is a slow way to learn them.
    if (differences.length > 0) {
        throw new UnsupportedServerError(
            'The deployed app and this project don\'t agree on the Publishing API, so nothing was sent.\n'
            + `${ differences.map((difference) => `- ${ difference }`).join('\n') }\n`
            + 'Upgrade the deployed app\'s Kixx, or use the kixx-dev that matches it.',
            { differences },
        );
    }

    return capabilities;
}

function describe(value) {
    return value === undefined ? 'none' : JSON.stringify(value);
}

function readConstant(core, name) {
    const value = core?.[name];

    if (!Number.isInteger(value)) {
        throw new UnsupportedProjectVersionError(
            `The project's kixx/tooling/mod.js does not export ${ name } as an integer, which this kixx-dev `
            + 'needs to publish. Upgrade the project\'s Kixx, or install an older kixx-dev.',
        );
    }

    return value;
}
