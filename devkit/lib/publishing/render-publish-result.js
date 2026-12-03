/**
 * The text `kixx-dev publish` prints when a publish, or its dry run, ends.
 * @module publishing/render-publish-result
 */

import formatTable from '../format-table.js';
import { wrapText } from '../text-wrap.js';


const SHORT_ID_LENGTH = 12;

/**
 * Formats what a publish did, or what its dry run would do: the kind of
 * publish and its build, the facts, the files no content rule matched, a
 * recorded override, and what happens next. The result holds no credential,
 * and this adds none.
 * @param {Object} result - What `runPublish()` resolved
 * @returns {string} Text for a terminal, ending in a newline
 */
export function renderPublishResult(result) {
    const { dryRun, objects, unmatchedFiles, sourceRevision } = result;

    const facts = [
        [ 'Environment:', result.environment ],
        [ 'Site origin:', result.origin ],
        [ 'Branch:', result.branch ],
        [ 'Commit:', `${ sourceRevision.slice(0, SHORT_ID_LENGTH) } (${ sourceRevision })` ],
    ];

    // A dry run creates no Release.
    if (!dryRun) {
        facts.push([ 'Release:', result.releaseId ]);
    }

    facts.push([
        'Objects:',
        `${ objects.total } total; ${ objects.matched } already stored; ${ objects.uploaded } ${ dryRun ? 'to upload' : 'uploaded' }`,
    ]);

    // Fixed lines, made to be searched and copied: never wrapped.
    const blocks = [
        describeIntent(result),
        formatTable(facts).trimEnd(),
    ];

    if (unmatchedFiles.length > 0) {
        blocks.push([
            `${ countOf(unmatchedFiles.length, 'file') } ${ unmatchedFiles.length === 1 ? 'matches' : 'match' } `
            + 'no content rule (information, not a problem):',
            ...unmatchedFiles.map((filepath) => `  ${ filepath }`),
        ].join('\n'));
    }

    if (result.forced) {
        blocks.push(wrapText(describeOverride(result)));
    }

    blocks.push(wrapText(describeOutcome(result)));

    return `${ blocks.join('\n\n') }\n`;
}

function describeIntent({ dryRun, intent, buildId }) {
    if (intent === 'prestage') {
        return dryRun ? `Dry run of a pre-stage of build "${ buildId }".` : `Pre-staged build "${ buildId }".`;
    }

    return `${ dryRun ? 'Dry run of a content-only' : 'Content-only' } publish to build "${ buildId }".`;
}

// The result does not say whether the check failed or could not be made, so
// neither does this.
function describeOverride({ dryRun, forceReason }) {
    if (dryRun) {
        return '--force would override the check that this commit contains the commit the site is serving, and '
            + `the override would be recorded with the publish. Reason: ${ forceReason }`;
    }

    return '--force overrode the check that this commit contains the commit the site was serving. The '
        + `override is recorded with the publish. Reason: ${ forceReason }`;
}

function describeOutcome({ dryRun, intent, buildId, runningBuildId, unchanged }) {
    // A dry run can't know whether the build already points at the
    // Release: a Release has no id until the server creates it.
    if (dryRun) {
        return 'Every check passed. Nothing was written.';
    }

    // A build nothing runs yet: the content waits for the server.
    if (intent === 'prestage' && buildId !== runningBuildId) {
        const next = `It goes live when the server starts with BUILD_ID=${ buildId }.`;

        return unchanged
            ? `Build "${ buildId }" already pointed at this Release, so the content was already staged. ${ next }`
            : `The content is staged. ${ next }`;
    }

    const running = intent === 'prestage' ? `Build "${ buildId }" is the build the server runs` : null;

    // The write was still sent: it made this commit the live one.
    if (unchanged) {
        const pointed = running
            ? `${ running }, and it already pointed at this Release`
            : `Build "${ buildId }" already pointed at this Release`;

        return `${ pointed }, so the site was already serving this content. The commit it is live from is now this one.`;
    }

    return running ? `${ running }, so the site is serving this content now.` : 'The site is serving this content now.';
}

function countOf(count, noun) {
    return `${ count } ${ noun }${ count === 1 ? '' : 's' }`;
}
