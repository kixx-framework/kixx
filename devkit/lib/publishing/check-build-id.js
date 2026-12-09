/**
 * The check of a build id before it is used, shared by every command that
 * takes or generates one.
 * @module publishing/check-build-id
 */

import UsageError from '../usage-error.js';


/**
 * The server's limit on the build id a Release records.
 * @type {number}
 */
export const MAX_BUILD_ID_LENGTH = 256;

// The words for the project's rule. Only these change if the rule does.
const BUILD_ID_CHARACTERS = 'A build id holds only letters, digits, "_", ".", and "-"';

/**
 * Refuses a build id the server can't record or can't start with.
 *
 * The project's own Kixx is the authority on what a build id may hold: it
 * is the rule its server checks `BUILD_ID` with when it starts. This holds
 * no character check of its own, only the length a Release can record.
 * @param {Object} args
 * @param {string} args.buildId
 * @param {string} [args.optionName='--build-id'] - What the messages call the value
 * @param {Object} args.tooling - What the project tooling loader resolved
 * @returns {Promise<void>}
 * @throws {UsageError} When the id is too long, or the project's rule refuses it
 */
export async function checkBuildId(args) {
    const { buildId, optionName = '--build-id', tooling } = args ?? {};

    if (buildId.length > MAX_BUILD_ID_LENGTH) {
        throw new UsageError(
            `The ${ optionName } value is ${ buildId.length } characters long, and the server records a build id of `
            + `at most ${ MAX_BUILD_ID_LENGTH }. Choose a shorter one. ${ BUILD_ID_CHARACTERS }.`,
        );
    }

    const { isValidBuildId } = await tooling.loadBuildId();

    if (!isValidBuildId(buildId)) {
        throw new UsageError(
            `The ${ optionName } value ${ JSON.stringify(buildId) } is not a build id. ${ BUILD_ID_CHARACTERS }, with `
            + 'no dot at the start and no two dots in a row. The server refuses to start with any other build '
            + 'id, so content staged under this one could never go live.',
        );
    }
}
