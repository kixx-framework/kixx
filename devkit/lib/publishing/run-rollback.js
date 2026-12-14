/**
 * The emergency rollback behind `kixx-dev release assign`: it points the
 * build the server runs back at a Release that build served before.
 *
 * A rollback moves one pointer. It compiles nothing, uploads nothing, and
 * reads nothing from the working tree or the git repository: the commit it
 * records is the one the Release was last live with on that build, taken
 * from the build's own history, and the code fingerprint it sends is the
 * build's own record. So it goes back only to a Release the running build
 * has served, which the server's history shows already passed that build's
 * code check.
 * @module publishing/run-rollback
 */

import formatTable from '../format-table.js';
import { wrapText } from '../text-wrap.js';
import UsageError from '../usage-error.js';
import { assert, isNonEmptyString, isObjectNotNull, isString } from '../vendor/kixx-assert/mod.js';
import {
    createBuildCodeUnknownError,
    createBuildNotFoundError,
    describeAssignmentFailure,
} from './build-refusals.js';
import negotiateCapabilities, { readContentContract } from './negotiate-capabilities.js';
import translateApiError from './translate-api-error.js';


/**
 * The search for the Release in a build's history reads at most this many
 * pages of Activations, newest first: a rollback is an emergency command,
 * and must answer in seconds.
 * @type {number}
 * @readonly
 */
export const ROLLBACK_SEARCH_PAGES = 10;

/**
 * The server's largest page.
 * @type {number}
 * @readonly
 */
export const ROLLBACK_SEARCH_PAGE_SIZE = 100;

/**
 * What a rollback leaves for its user to do. Printed after every rollback,
 * and returned with its result.
 * @type {string}
 * @readonly
 */
export const ROLLBACK_WARNING = 'The site now serves an older Release than the branch holds, so git is ahead of '
    + 'the site. The next publish from the branch puts the newer content back. To make the rollback last, revert '
    + 'the change in git, push, and publish.';

const SHORT_ID_LENGTH = 12;

/**
 * @typedef {Object} RollbackResult
 * @property {string} environment - The environment's name
 * @property {string} origin - Its site origin
 * @property {string} buildId - The build the server runs
 * @property {string} releaseId - The Release the build serves now
 * @property {string} previousReleaseId - The Release it served when the command started; the same one when `unchanged`
 * @property {string} assignmentId - The build's assignment now
 * @property {string|null} sourceRevision - The commit sent with the write, which the build now records as its live commit: the one the Release was last made live with on this build. Null when `unchanged`: nothing was sent.
 * @property {string|null} codeFingerprint - The code fingerprint sent with the write: the build's own record. Null when `unchanged`.
 * @property {boolean} unchanged - True when the build already served the Release, so nothing was written
 */

/**
 * Points the running build back at a Release it served before, or refuses.
 *
 * In order: the server speaks this client's protocol; it runs a build; the
 * build has a Release and its code recorded; the build's history holds an
 * Activation that made this Release live, with a commit. Then the one write,
 * which sends that commit and the build's own code fingerprint, with the
 * reason `rollback`. A build that already serves the Release is left as it
 * is: no history is read and nothing is written.
 *
 * It runs no git command and makes no ancestry check: a rollback goes
 * backwards.
 * @param {Object} args
 * @param {Object} args.tooling - What the project tooling loader resolved
 * @param {{name: string, origin: string}} args.environment - From `resolveEnvironment()`, with an origin
 * @param {Object} args.client - A `PublishingAPIClient` for the environment
 * @param {string} args.releaseId - The Release to go back to
 * @param {'environment-variable'|'secrets-file'} [args.deployKeySource] - Where the deploy key was read from, for the message of a refused key. Never the key.
 * @returns {Promise<RollbackResult>}
 * @throws {UsageError} A refusal, or another failure the user can fix; see `docs/error-handling.md`
 * @throws {PublishingApiError} An answer of the server no check accounts for: a defect
 */
export default async function runRollback(args) {
    const { tooling, environment, client, releaseId, deployKeySource } = args ?? {};

    // The project's module namespace, so not a plain object.
    assert(isObjectNotNull(tooling?.tooling), 'runRollback() requires the project\'s tooling');
    assert(
        isNonEmptyString(environment?.name) && isNonEmptyString(environment?.origin),
        'runRollback() requires an environment with a name and an origin',
    );
    assert(client, 'runRollback() requires a Publishing API client');
    assert(isString(releaseId), 'runRollback() releaseId must be a string');

    const { name, origin } = environment;

    // What a refusal's message calls the server.
    const site = `the "${ name }" environment at ${ origin }`;

    const translate = (error, forBuildId) => {
        return translateApiError(error, { environment: name, origin, buildId: forBuildId, deployKeySource });
    };

    const ask = async (request, forBuildId) => {
        try {
            return await request();
        } catch (error) {
            throw translate(error, forBuildId);
        }
    };

    // 1. Something to look for, before any request. What a Release id looks
    // like is the project's own Kixx's rule, and this holds no copy of it:
    // an id that names no Release ends at the search of step 4, like one
    // the build never served.
    if (releaseId.trim() === '') {
        throw new UsageError(
            `Name the Release to go back to by its id. "kixx-dev release list -e ${ name }" shows each Release `
            + 'with its id.',
        );
    }

    const capabilities = await ask(() => negotiateCapabilities(client, readContentContract(tooling)));

    // 2. The build the server runs, and what it serves.
    const buildId = capabilities.runningBuildId ?? null;

    if (buildId === null) {
        throw new UsageError(
            `${ capitalize(site) } reports no running build: the server was started without BUILD_ID, so there is `
            + `no build to roll back. Stage content for a build with "kixx-dev publish -e ${ name } --build-id <id>", `
            + 'then start the server with BUILD_ID=<id>.',
        );
    }

    const build = await ask(() => client.getBuild(buildId), buildId);
    const refusal = { site, environment: name, buildId, rollback: true };

    if (build === null) {
        throw createBuildNotFoundError(refusal);
    }

    if (!build.code) {
        throw createBuildCodeUnknownError(refusal);
    }

    const result = {
        environment: name,
        origin,
        buildId,
        releaseId,
        previousReleaseId: build.releaseId,
        assignmentId: build.assignmentId,
        sourceRevision: null,
        codeFingerprint: null,
        unchanged: true,
    };

    // 3. Already live: nothing to read, and nothing to write.
    if (build.releaseId === releaseId) {
        return result;
    }

    // 4. The last time this build changed to the Release. The store writes
    // an Activation only when a build changes to another Release, so the
    // newest one that ends at this Release is the last time it became live
    // here, and its commit passed this build's code check then.
    const activation = await ask(() => findLastActivationOf({ client, buildId, releaseId }), buildId);

    if (activation === null) {
        throw new UsageError(
            `Build "${ buildId }" in ${ site } has never served a Release with the id ${ JSON.stringify(releaseId) }, `
            + `so "release assign" can't go back to it. "kixx-dev release list -e ${ name }" shows what the build has `
            + 'served. A rollback can\'t go back past a code deploy: to bring back other content, restore it in '
            + `git, push, and publish it with "kixx-dev publish -e ${ name }", or on Cloudflare, when the commit `
            + `changes code too, with "kixx-dev deploy -e ${ name }".`,
        );
    }

    const { sourceRevision } = activation;

    // Outside development the server requires a commit with every write.
    if (!isNonEmptyString(sourceRevision)) {
        throw new UsageError(
            `A development server made the publish that last put Release ${ releaseId } live on build `
            + `"${ buildId }" in ${ site }, and recorded no commit with it, so it can't be rolled back to. To bring `
            + `its content back, restore it in git, push, and publish it with "kixx-dev publish -e ${ name }".`,
        );
    }

    // 5. The one write. The fingerprint is the build's own record: the
    // Activation shows this Release already passed that check on this
    // build, so nothing is fingerprinted here. No `force`: there is no
    // ancestry check to override.
    const { fingerprint: codeFingerprint } = build.code;

    let assigned;

    try {
        assigned = await client.assignBuild(buildId, {
            intent: 'publish',
            reason: 'rollback',
            releaseId,
            expectedAssignmentId: build.assignmentId,
            sourceRevision,
            codeFingerprint,
        });
    } catch (error) {
        throw describeAssignmentFailure(error, { ...refusal, releaseId, translate });
    }

    return {
        ...result,
        assignmentId: assigned.assignmentId,
        sourceRevision,
        codeFingerprint,
        unchanged: false,
    };
}

/**
 * Finds the last time a build changed to a Release: the newest Activation
 * of the build whose `toReleaseId` is the Release.
 *
 * It reads the build's Activations newest first, a page at a time, and
 * stops at the first match, at the last page, or after
 * `ROLLBACK_SEARCH_PAGES` pages.
 * @param {Object} args
 * @param {Object} args.client - A `PublishingAPIClient`
 * @param {string} args.buildId - A build that has a Release assigned
 * @param {string} args.releaseId
 * @returns {Promise<Object|null>} The Activation's attributes as the server sent them, or null when the search found none
 */
export async function findLastActivationOf(args) {
    const { client, buildId, releaseId } = args ?? {};

    let cursor = null;

    for (let page = 0; page < ROLLBACK_SEARCH_PAGES; page += 1) {
        // One page decides whether the next is read.
        // eslint-disable-next-line no-await-in-loop
        const { items, cursor: next } = await client.listBuildActivations(buildId, {
            limit: ROLLBACK_SEARCH_PAGE_SIZE,
            cursor,
        });

        const found = items.find((activation) => activation.toReleaseId === releaseId);

        if (found) {
            return found;
        }

        if (next === null) {
            return null;
        }

        cursor = next;
    }

    return null;
}

/**
 * Formats what a rollback did: what is live now, what was live before, the
 * commit it recorded, and the warning that git is now ahead of the site.
 * For a build that already served the Release it says nothing was changed.
 * @param {RollbackResult} result - What `runRollback()` resolved
 * @returns {string} Text for a terminal, ending in a newline
 */
export function renderRollbackResult(result) {
    const { buildId, releaseId, sourceRevision } = result;

    if (result.unchanged) {
        return `${ wrapText(
            `Build "${ buildId }" already serves Release ${ releaseId }. Nothing was changed.\n\n`
            + 'If an earlier rollback put that Release there, git is ahead of the site: the next publish from the '
            + 'branch puts the newer content back. To make the rollback last, revert the change in git, push, and '
            + 'publish.',
        ) }\n`;
    }

    // Fixed lines, made to be searched and copied: never wrapped.
    const facts = [
        [ 'Environment:', result.environment ],
        [ 'Site origin:', result.origin ],
        [ 'Live now:', releaseId ],
        [ 'Live before:', result.previousReleaseId ],
        [ 'Commit:', `${ sourceRevision.slice(0, SHORT_ID_LENGTH) } (${ sourceRevision })` ],
    ];

    const blocks = [
        `Rolled back build "${ buildId }".`,
        formatTable(facts).trimEnd(),
        wrapText(
            `The commit is the one this Release was last live with on build "${ buildId }". The site now records `
            + 'it as the commit its content comes from.',
        ),
        wrapText(`Warning: ${ ROLLBACK_WARNING }`),
    ];

    return `${ blocks.join('\n\n') }\n`;
}

function capitalize(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
}
