/**
 * The history behind `kixx-dev release list`: what was published to an
 * environment, what its site is serving, and how the build it runs came to
 * serve it.
 * @module publishing/list-history
 */

import formatTable from '../format-table.js';
import { wrapText } from '../text-wrap.js';
import { assert, isNonEmptyString, isObjectNotNull } from '../vendor/kixx-assert/mod.js';
import negotiateCapabilities, { readContentContract } from './negotiate-capabilities.js';
import translateApiError from './translate-api-error.js';


/**
 * How many Releases, and how many Activations, the history shows. It is not
 * an option: the newest are what a person reads before a rollback.
 * @type {number}
 * @readonly
 */
export const HISTORY_PAGE_SIZE = 20;

const SHORT_ID_LENGTH = 12;

/**
 * @typedef {Object} ListedRelease
 * @property {string} releaseId
 * @property {string} createdAt - When the Release was created, as the server reports it
 * @property {{type: string, id: string, name: string}} createdBy - Who created it, as the server reports it
 * @property {number} objectCount - How many content objects it holds
 * @property {number} totalBytes - Their size
 * @property {string|null} sourceRevision - The commit it was first published from; null for one a development server made
 * @property {boolean} live - True for the Release the running build serves
 */

/**
 * @typedef {Object} ReleaseHistory
 * @property {string|null} runningBuildId - The build the server runs, or null when it was started without one
 * @property {string|null} liveReleaseId - The Release that build serves, or null when it has none
 * @property {string|null} liveSourceRevision - The commit that content was published from, or null
 * @property {ListedRelease[]} releases - The newest Releases, newest first
 * @property {boolean} releasesHasMore - True when older Releases exist
 * @property {Object[]} activations - The running build's newest Activations, newest first, each with the attributes the server sent; empty when the build serves no Release
 * @property {boolean} activationsHasMore - True when older Activations exist
 */

/**
 * Reads the newest Releases of an environment, and the newest Activations of
 * the build its server runs. An Activation records each time a build changed
 * to another Release.
 *
 * It only reads: nothing is written, and no git command is run.
 * @param {Object} args
 * @param {Object} args.client - A `PublishingAPIClient` for the environment
 * @param {Object} args.tooling - What the project tooling loader resolved
 * @param {{name: string, origin: string}} args.environment - From `resolveEnvironment()`, with an origin; it names the server in a refusal
 * @param {'environment-variable'|'secrets-file'} [args.deployKeySource] - Where the deploy key was read from, for the message of a refused key. Never the key.
 * @returns {Promise<ReleaseHistory>}
 * @throws {UsageError} When the server can't be reached, refuses the deploy key, or speaks another protocol
 * @throws {PublishingApiError} An answer of the server nothing accounts for: a defect
 */
export default async function listHistory(args) {
    const { client, tooling, environment, deployKeySource } = args ?? {};

    assert(client, 'listHistory() requires a Publishing API client');
    // The project's module namespace, so not a plain object.
    assert(isObjectNotNull(tooling?.tooling), 'listHistory() requires the project\'s tooling');
    assert(
        isNonEmptyString(environment?.name) && isNonEmptyString(environment?.origin),
        'listHistory() requires an environment with a name and an origin',
    );

    const { name, origin } = environment;

    const ask = async (request, buildId) => {
        try {
            return await request();
        } catch (error) {
            throw translateApiError(error, { environment: name, origin, buildId, deployKeySource });
        }
    };

    const capabilities = await ask(() => negotiateCapabilities(client, readContentContract(tooling)));
    const runningBuildId = capabilities.runningBuildId ?? null;

    const releases = await ask(() => client.listReleases({ limit: HISTORY_PAGE_SIZE }));

    // Null for a build that has never been assigned a Release. Such a build
    // has no Activations, and the server answers a request for them 404.
    const build = runningBuildId === null
        ? null
        : await ask(() => client.getBuild(runningBuildId), runningBuildId);

    const activations = build === null
        ? { items: [], cursor: null }
        : await ask(() => client.listBuildActivations(runningBuildId, { limit: HISTORY_PAGE_SIZE }), runningBuildId);

    const liveReleaseId = build?.releaseId ?? null;

    return {
        runningBuildId,
        liveReleaseId,
        liveSourceRevision: build?.liveSourceRevision ?? null,
        releases: releases.items.map((release) => toListedRelease(release, liveReleaseId)),
        releasesHasMore: releases.cursor !== null,
        activations: activations.items,
        activationsHasMore: activations.cursor !== null,
    };
}

/**
 * Formats the history for a terminal: the running build and what is live,
 * each Release with its whole id on a line of its own, so it can be copied
 * into `kixx-dev release assign`, and the running build's Activations.
 * @param {ReleaseHistory & {environment: string, origin: string}} history - What `listHistory()` resolved, with the environment's name and site origin
 * @returns {string} Text for a terminal, ending in a newline
 */
export function renderHistory(history) {
    const { runningBuildId, liveReleaseId, releases, activations } = history;

    const facts = [
        [ 'Environment:', history.environment ],
        [ 'Site origin:', history.origin ],
        [ 'Running build:', runningBuildId ?? 'none' ],
    ];

    if (liveReleaseId !== null) {
        facts.push([ 'Live Release:', liveReleaseId ]);
        facts.push([ 'Live commit:', describeCommit(history.liveSourceRevision) ]);
    }

    // Fixed lines, made to be searched and copied: never wrapped.
    const blocks = [ formatTable(facts).trimEnd() ];

    if (runningBuildId === null) {
        blocks.push(wrapText('The server was started without BUILD_ID, so it runs no build and serves no Release.'));
    } else if (liveReleaseId === null) {
        blocks.push(wrapText(`Build "${ runningBuildId }" has no Release assigned yet, so the site serves no content.`));
    }

    if (releases.length === 0) {
        blocks.push('No Release has been published to this environment yet.');
    } else {
        blocks.push('Releases, newest first:');
        blocks.push(...releases.map(formatRelease));
    }

    if (history.releasesHasMore) {
        blocks.push(`Older Releases exist. These are the ${ HISTORY_PAGE_SIZE } newest.`);
    }

    // A build with no Release has no history to show.
    if (liveReleaseId !== null) {
        blocks.push(`Activations of build "${ runningBuildId }", newest first:`);
        blocks.push(formatActivations(activations));

        if (history.activationsHasMore) {
            blocks.push(`Older Activations exist. These are the ${ HISTORY_PAGE_SIZE } newest.`);
        }
    }

    return `${ blocks.join('\n\n') }\n`;
}


function toListedRelease(release, liveReleaseId) {
    const sourceRevision = release.provenance?.sourceRevision;

    return {
        releaseId: release.releaseId,
        createdAt: release.createdAt,
        createdBy: release.createdBy,
        objectCount: release.objectCount,
        totalBytes: release.totalBytes,
        sourceRevision: isNonEmptyString(sourceRevision) ? sourceRevision : null,
        live: release.releaseId === liveReleaseId,
    };
}

// The id is alone on its line but for the mark, so a double click takes it.
function formatRelease(release) {
    const facts = [
        [ '  Created:', `${ release.createdAt } by ${ describeActor(release.createdBy) }` ],
        [ '  Commit:', describeCommit(release.sourceRevision, { short: true }) ],
        [ '  Size:', `${ countOf(release.objectCount, 'object') }, ${ describeBytes(release.totalBytes) }` ],
    ];

    return `${ release.releaseId }${ release.live ? '  (live)' : '' }\n${ formatTable(facts).trimEnd() }`;
}

// One row for each Activation. The reason of an override goes under its
// row: it is a sentence, and would stretch a column.
function formatActivations(activations) {
    if (activations.length === 0) {
        return 'None recorded.';
    }

    const rows = [ [ 'WHEN', 'REASON', 'RELEASE', 'COMMIT', 'BY' ] ];

    for (const activation of activations) {
        rows.push([
            String(activation.activatedAt),
            String(activation.reason),
            String(activation.toReleaseId),
            describeCommit(activation.sourceRevision, { short: true }),
            describeActor(activation.actor),
        ]);
    }

    const [ header, ...lines ] = formatTable(rows).trimEnd().split('\n');
    const text = [ header ];

    lines.forEach((line, index) => {
        text.push(line);

        const { forceReason } = activations[index];

        if (isNonEmptyString(forceReason)) {
            text.push(wrapText(`    Override: ${ forceReason }`));
        }
    });

    return text.join('\n');
}

// A development server records no commit.
function describeCommit(commit, options) {
    if (!isNonEmptyString(commit)) {
        return 'none recorded';
    }

    const shortened = commit.slice(0, SHORT_ID_LENGTH);

    return options?.short ? shortened : `${ shortened } (${ commit })`;
}

// Who the server says made a Release or an assignment: its name, or what
// kind of actor it is when it has none.
function describeActor(actor) {
    if (isNonEmptyString(actor?.name)) {
        return actor.name;
    }

    return isNonEmptyString(actor?.type) ? actor.type : 'unknown';
}

function describeBytes(bytes) {
    if (!Number.isFinite(bytes)) {
        return 'size unknown';
    }

    if (bytes < 1000) {
        return countOf(bytes, 'byte');
    }

    let value = bytes;
    let unit;

    // Stop at the first unit that needs at most three digits before the point.
    for (unit of [ 'kB', 'MB', 'GB' ]) {
        value /= 1000;

        if (value < 999.95) {
            break;
        }
    }

    return `${ value.toFixed(1) } ${ unit }`;
}

function countOf(count, noun) {
    return `${ count } ${ noun }${ count === 1 ? '' : 's' }`;
}
