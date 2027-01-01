/**
 * The text `kixx-dev deploy` prints when a deploy, or its dry run, ends.
 * @module cloudflare/render-deploy-result
 */

import formatTable from '../format-table.js';
import joinNames from '../join-names.js';
import { wrapText } from '../text-wrap.js';


const SHORT_ID_LENGTH = 12;

const DONE = Object.freeze({
    'content': 'Published content only',
    'code': 'Deployed code and content',
    'code-first': 'Deployed code, then content',
});

const WOULD = Object.freeze({
    'content': 'publish content only',
    'code': 'deploy code and content',
    'code-first': 'deploy code, then content',
});

/**
 * Formats what a deploy did, or what its dry run would do: the kind of
 * deploy and its build, the facts, the Durable Object classes created
 * and deleted, the secrets carried over, a recorded override, what `--allow-downtime` let
 * through, and what happens next. The
 * result holds no credential and no secret value, and this adds none.
 * @param {import('./run-deploy.js').DeployResult} result - What `runDeploy()` resolved
 * @returns {string} Text for a terminal, ending in a newline
 */
export function renderDeployResult(result) {
    const { dryRun, mode, buildId, publish, upload, secrets, sourceRevision } = result;

    const facts = [
        [ 'Environment:', result.environment ],
        [ 'Site origin:', result.origin ],
        [ 'Branch:', result.branch ],
        [ 'Worker:', result.worker ],
        [ 'Commit:', `${ sourceRevision.slice(0, SHORT_ID_LENGTH) } (${ sourceRevision })` ],
        [ 'Build:', buildId ],
    ];

    if (mode !== 'content') {
        facts.push([ 'Previous build:', result.previousBuildId ?? 'none (first deploy)' ]);
    }

    if (upload) {
        if (!dryRun) {
            facts.push([ 'Worker version:', upload.versionId ?? 'not known' ]);
        }

        facts.push([ 'Modules:', `${ upload.moduleCount } (${ formatSize(upload.sizeBytes) })` ]);
        facts.push([ 'Compatibility date:', upload.compatibilityDate ]);
    }

    if (publish) {
        // A dry run creates no Release.
        if (!dryRun) {
            facts.push([ 'Release:', publish.releaseId ]);
        }

        const { total, matched, uploaded } = publish.objects;

        facts.push([
            'Content objects:',
            `${ total } total; ${ matched } already stored; ${ uploaded } ${ dryRun ? 'to upload' : 'uploaded' }`,
        ]);
    }

    // Fixed lines, made to be searched and copied: never wrapped.
    const blocks = [
        dryRun ? `Dry run: this would ${ WOULD[mode] }, as build "${ buildId }".` : `${ DONE[mode] }, as build "${ buildId }".`,
        formatTable(facts).trimEnd(),
    ];

    const created = (upload?.durableObjects ?? []).filter(({ status }) => status !== 'present');

    if (created.length > 0) {
        blocks.push([
            `Durable Object ${ created.length === 1 ? 'class' : 'classes' } ${ dryRun ? 'the upload would create' : 'created' }:`,
            ...created.map(({ className, bindingName }) => `  ${ className } (${ bindingName })`),
        ].join('\n'));
    }

    const deleted = (upload?.deletedDurableObjects ?? []).filter(({ status }) => status !== 'absent');
    const absent = (upload?.deletedDurableObjects ?? []).filter(({ status }) => status === 'absent');

    if (deleted.length > 0) {
        blocks.push([
            `Durable Object ${ deleted.length === 1 ? 'class' : 'classes' } `
            + `${ dryRun ? 'the upload would permanently delete' : 'permanently deleted' }, with everything stored:`,
            ...deleted.map(({ className }) => `  ${ className }`),
        ].join('\n'));
    }

    if (absent.length > 0) {
        blocks.push(wrapText(
            `Note: WORKER.deletedDurableObjects in cloudflare-config.jsonc names ${ joinNames(absent.map(({ className }) => className)) }, `
            + `which the Worker doesn't have. You can leave the ${ absent.length === 1 ? 'entry' : 'entries' } there or take `
            + `${ absent.length === 1 ? 'it' : 'them' } out.`,
        ));
    }

    if (upload && secrets.inherited.length > 0) {
        blocks.push([
            `Secrets ${ dryRun ? 'the upload would carry over' : 'carried over' } (names only):`,
            ...secrets.inherited.map((name) => `  ${ name }`),
        ].join('\n'));
    }

    if (upload && secrets.extra.length > 0) {
        const one = secrets.extra.length === 1;
        const carried = one ? 'was' : 'were';

        blocks.push(wrapText(
            `Note: example.env.secrets doesn't declare ${ secrets.extra.join(', ') }. `
            + `${ one ? 'It is' : 'They are' } on the Worker, and ${ dryRun ? 'would be' : carried } carried over as `
            + `${ one ? 'it is' : 'they are' }.`,
        ));
    }

    const unmatchedFiles = publish?.unmatchedFiles ?? [];

    if (unmatchedFiles.length > 0) {
        blocks.push([
            `${ unmatchedFiles.length } ${ unmatchedFiles.length === 1 ? 'file matches' : 'files match' } `
            + 'no content rule (information, not a problem):',
            ...unmatchedFiles.map((filepath) => `  ${ filepath }`),
        ].join('\n'));
    }

    if (result.forced) {
        blocks.push(wrapText(describeOverride(result)));
    }

    for (const sentence of describeRecovery(result)) {
        blocks.push(wrapText(sentence));
    }

    blocks.push(wrapText(describeOutcome(result)));

    return `${ blocks.join('\n\n') }\n`;
}

function describeOverride({ dryRun, forceReason }) {
    if (dryRun) {
        return '--force would override the check that this commit contains the commit the site is serving, and '
            + `the override would be recorded with the publish. Reason: ${ forceReason }`;
    }

    return '--force overrode the check that this commit contains the commit the site was serving. The '
        + `override is recorded with the publish. Reason: ${ forceReason }`;
}

// What --allow-downtime let through. Version ids are not secret.
function describeRecovery({ dryRun, recovery, upload }) {
    const sentences = [];

    if (!recovery) {
        return sentences;
    }

    const lets = dryRun ? '--allow-downtime would let this deploy go on' : '--allow-downtime let this deploy go on';

    if (recovery.newestVersionNotServed) {
        const carried = dryRun ? 'An upload would carry' : 'The upload carried';

        sentences.push(
            `${ lets }, though the Worker ${ dryRun ? 'serves' : 'served' } version ${ recovery.servedVersionId }, `
            + `not its newest version (${ recovery.newestVersionId }).`
            + `${ upload ? ` ${ carried } the secrets of version ${ recovery.newestVersionId }.` : ' No code was uploaded.' }`,
        );
    }

    if (recovery.runningBuildUnreachable) {
        sentences.push(
            `${ lets }, though the running build did not answer. `
            + `${ dryRun ? 'The code would go live before its content' : 'The code went live before its content' }, `
            + 'and whether this commit contains the commit the site was serving could not be checked.',
        );
    }

    return sentences;
}

function describeOutcome({ dryRun, mode, publish, upload, environment }) {
    if (dryRun) {
        // The running build could not be asked, so the checks that need its
        // answer were not made.
        return publish === null
            ? 'Every check that can be made before the code is live passed. Nothing was written.'
            : 'Every check passed. Nothing was written.';
    }

    if (mode === 'content') {
        return publish.unchanged
            ? 'The build already pointed at this Release, so the site was already serving this content. No code was '
                + 'uploaded: this commit\'s code is the code the build runs.'
            : 'The site is serving this content now. No code was uploaded: this commit\'s code is the code the build runs.';
    }

    if (upload.readBackFailed) {
        return 'The code is uploaded, and Cloudflare did not answer the read after it, so the new version\'s id is '
            + 'not known. Cloudflare takes a few seconds to serve the new build everywhere.';
    }

    if (upload.deployed === false) {
        return 'The code is uploaded, but Cloudflare does not report the new version as the one it serves. Check the '
            + `Worker's deployments in the Cloudflare dashboard, then run "kixx-dev deploy -e ${ environment }" again.`;
    }

    return 'Cloudflare takes a few seconds to serve the new build everywhere.';
}

function formatSize(bytes) {
    if (bytes < 1024) {
        return `${ bytes } bytes`;
    }

    if (bytes < 1024 * 1024) {
        return `${ (bytes / 1024).toFixed(1) } KiB`;
    }

    return `${ (bytes / (1024 * 1024)).toFixed(1) } MiB`;
}
