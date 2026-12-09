/**
 * What a build write is refused for, and what a failed one leaves behind.
 *
 * Two pipelines write to a build: a publish (`run-publish.js`), which
 * assigns the Release of a commit, and a rollback (`run-rollback.js`), which
 * points the running build back at a Release it served before. Each reads
 * the build first and refuses what the server would, so the four refusals
 * about a build's code are made here from that read, and made again from the
 * server's answer when the build changed between the read and the write.
 *
 * `rollback` in a function's arguments picks the words of a rollback: it
 * publishes no commit, uploads nothing, and creates no Release.
 * @module publishing/build-refusals
 */

import UsageError from '../usage-error.js';
import { isNonEmptyString, isPlainObject } from '../vendor/kixx-assert/mod.js';
import {
    BuildCodeMismatchError,
    BuildCodeUnknownError,
    BuildNotFoundError,
    BuildPointerConflictError,
    CodeFingerprintMismatchError,
    ServerUnreachableError,
} from './refusals.js';


const SHORT_ID_LENGTH = 12;

/**
 * @typedef {Object} BuildRefusalDetails
 * @property {string} site - What a message calls the server: the environment and its site origin
 * @property {string} environment - The environment's name
 * @property {string} buildId - The build the write is to
 * @property {boolean} [rollback=false] - True for a rollback, false for a publish
 * @property {string} [head] - A publish's commit
 * @property {string} [fingerprint] - The code fingerprint of that commit
 * @property {{revision: string, fingerprint: string}|null} [code] - The build's code, when a read gave it
 * @property {Error} [cause] - The server's answer, when the refusal is one
 * @property {string} [stored] - A sentence, with a space before it, that says what the run left on the server
 * @property {string} [releaseId] - The Release the write named, for the refusal's `data`
 */

/**
 * The build has no Release assigned yet (exit 21).
 * @param {BuildRefusalDetails} details
 * @returns {BuildNotFoundError}
 */
export function createBuildNotFoundError(details) {
    const { site, environment, buildId, rollback = false, cause, stored = '', releaseId } = details;

    const prestage = `"kixx-dev publish -e ${ environment } --build-id ${ buildId }"`;

    return new BuildNotFoundError(
        rollback
            ? `Build "${ buildId }" has no Release assigned yet in ${ site }, so there is nothing to roll back. `
                + `To give the build content, pre-stage it with ${ prestage }.${ stored }`
            : `Build "${ buildId }" has no Release assigned yet in ${ site }, so content can't be published to it. `
                + `Pre-stage it first with ${ prestage }.${ stored }`,
        { cause, data: withReleaseId({ buildId }, releaseId) },
    );
}

/**
 * The build has no code recorded (exit 19).
 * @param {BuildRefusalDetails} details
 * @returns {BuildCodeUnknownError}
 */
export function createBuildCodeUnknownError(details) {
    const { site, environment, buildId, rollback = false, cause, stored = '', releaseId } = details;

    const prestage = `"kixx-dev publish -e ${ environment } --build-id ${ buildId }"`;

    return new BuildCodeUnknownError(
        rollback
            ? `Build "${ buildId }" has no code recorded in ${ site }, so the server can't tell which content was `
                + 'written for the code it runs, and takes no rollback. Pre-stage the build from the commit whose '
                + `code it runs, to record that code: ${ prestage }.${ stored }`
            : `Build "${ buildId }" has no code recorded in ${ site }, so the server can't tell whether this commit's `
                + `code is the code it runs. Pre-stage the build to record this commit's code: ${ prestage }.${ stored }`,
        { cause, data: withReleaseId({ buildId }, releaseId) },
    );
}

/**
 * A publish's commit has other code than the build (exit 18). A rollback
 * sends the build's own fingerprint, so it is never refused for this.
 * @param {BuildRefusalDetails} details
 * @returns {CodeFingerprintMismatchError}
 */
export function createCodeFingerprintMismatchError(details) {
    const { site, environment, buildId, fingerprint, code, cause, stored = '', releaseId } = details;

    return new CodeFingerprintMismatchError(
        `This commit changes code: its code differs from the code of build "${ buildId }" in ${ site }. `
        + 'Content goes live only on the code it was written for, so this commit\'s code must be deployed '
        + `first. On Cloudflare, run "kixx-dev deploy -e ${ environment }", which deploys the code and publishes the `
        + 'content together. On a Node.js or Deno host, pre-stage a new build with '
        + `"kixx-dev publish -e ${ environment } --build-id <new id>", then restart the server with `
        + `BUILD_ID=<new id>.${ stored }`,
        {
            cause,
            data: withReleaseId({
                buildId,
                buildFingerprint: code?.fingerprint ?? null,
                commitFingerprint: fingerprint,
                buildRevision: code?.revision ?? null,
            }, releaseId),
        },
    );
}

/**
 * A pre-stage names a build id that already names other code (exit 20). A
 * rollback stages no code, so it is never refused for this.
 * @param {BuildRefusalDetails} details
 * @returns {BuildCodeMismatchError}
 */
export function createBuildCodeMismatchError(details) {
    const { site, buildId, head, code, cause, stored = '', releaseId } = details;

    const buildRevision = code?.revision ?? null;

    let difference = '';

    if (isNonEmptyString(buildRevision) && buildRevision !== head) {
        difference = `: it was staged from the commit ${ short(buildRevision) }, and this commit is ${ short(head) }`;
    } else if (buildRevision === head) {
        difference = ': it was staged from this commit, with another code fingerprint';
    }

    return new BuildCodeMismatchError(
        `Build "${ buildId }" already names other code in ${ site }${ difference }. A build id names the code of `
        + 'one commit. Choose a new build id, or, to publish content to the build the server runs, run the '
        + `command without --build-id.${ stored }`,
        { cause, data: withReleaseId({ buildId, buildRevision, head }, releaseId) },
    );
}

/**
 * Turns what `assignBuild()` threw into what the command throws.
 *
 * - No answer: the write may or may not have been applied. No read is made
 *   to find out, because a second run is safe and reports what is live.
 * - A `412`: someone else published between this run's read and its write.
 * - One of the four refusals above: the build changed after it was read, so
 *   the same refusal as the check, with what the run left behind.
 * - Any other refusal `translate()` knows: the same refusal, with what the
 *   run left behind.
 * - Anything else is returned as it is: a defect.
 *
 * `data` holds `releaseId` and `buildId`. After a publish the message says
 * the Release and its content objects are stored; a rollback stored nothing.
 * @param {Error} error - What the client threw
 * @param {BuildRefusalDetails} details - What the refusals above take, and:
 * @param {string} details.releaseId - The Release the write named
 * @param {function(Error, string): Error} details.translate - Turns a transport error into a refusal for a build
 * @returns {Error}
 */
export function describeAssignmentFailure(error, details) {
    const { site, environment, buildId, releaseId, translate, rollback = false } = details;

    if (error?.name !== 'PublishingApiError') {
        return error;
    }

    const stored = rollback ? '' : ` Release ${ releaseId } and its content objects are stored and safe.`;
    const data = { releaseId, buildId };

    // The request got no answer, so the write may have been applied. No
    // read is made to find out: a second run is safe, and it reports what
    // is live.
    if (error.status === null) {
        return new ServerUnreachableError(
            `The request that assigns Release ${ releaseId } to build "${ buildId }" got no answer from ${ site }, `
            + 'so the assignment may or may not have been applied. Running the same command again is safe, and '
            + 'reports what is live.',
            { cause: error, data },
        );
    }

    const translated = translate(error, buildId);
    const race = { ...details, cause: error, stored };

    // A publish checks its commit against what is live when it runs again.
    // A rollback was a person's decision, made on what was live then.
    const afterConflict = rollback
        ? `Run "kixx-dev release list -e ${ environment }" to see what is live now, and decide again.`
        : 'Run the same command again: it reads what is live now, and checks this commit against it.';

    switch (translated.code) {
        // Someone else published between this run's read and its write.
        case BuildPointerConflictError.name:
            return new BuildPointerConflictError(
                `Someone else published to build "${ buildId }" in ${ site } while this command ran, so nothing `
                + `was assigned.${ stored } ${ afterConflict }`,
                { cause: error, data },
            );

        // The build changed after it was read: the same refusals as the checks.
        case BuildNotFoundError.code:
            return createBuildNotFoundError(race);
        case BuildCodeUnknownError.code:
            return createBuildCodeUnknownError(race);
        case CodeFingerprintMismatchError.code:
            return createCodeFingerprintMismatchError(race);
        case BuildCodeMismatchError.code:
            return createBuildCodeMismatchError(race);

        default:
            return extendRefusal(translated, `Nothing was assigned to build "${ buildId }".${ stored }`);
    }
}

/**
 * Adds a sentence to a refusal, as the same class with the same cause and
 * `data`. An error that is not a refusal is a defect, and is returned as it
 * is.
 * @param {Error} error
 * @param {string} sentence - What the run left behind, or what to do next
 * @returns {Error}
 */
export function extendRefusal(error, sentence) {
    if (!(error instanceof UsageError)) {
        return error;
    }

    const options = { cause: error.cause };

    if (isPlainObject(error.data)) {
        options.data = error.data;
    }

    return new error.constructor(`${ error.message } ${ sentence }`, options);
}

function withReleaseId(data, releaseId) {
    return isNonEmptyString(releaseId) ? { ...data, releaseId } : data;
}

function short(objectId) {
    return objectId.slice(0, SHORT_ID_LENGTH);
}
