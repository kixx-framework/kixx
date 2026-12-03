/**
 * What the Publishing API refuses and what it records when a Release is
 * assigned to a build (protocol 4), outside development.
 *
 * Every write goes to a build id this run makes for itself, never to the
 * build the target runs, so the pages don't change and a rerun passes. The
 * cases after the first share one build and run in order: each needs the
 * state the one before left.
 */
import { describe } from 'kixx-test';
import { assert, assertEqual, isNonEmptyString } from 'kixx-assert';
import { fetchWithDeployKey } from '../test-helpers/target.js';
import { ensurePublished, stageRelease } from '../test-helpers/publish.js';


const API = '/publishing-api/v1';
const JSON_API = 'application/vnd.api+json';

// Letters, digits, and hyphens only: a build id is one path segment.
const RUN_ID = `${ Date.now() }-${ crypto.randomUUID() }`;
const UNASSIGNED_BUILD_ID = `gates-${ RUN_ID }-1`;
const BUILD_ID = `gates-${ RUN_ID }-2`;

// Made up, and well formed: a server can't see git, so it checks only the
// form of a commit id and a code fingerprint.
const STAGED_COMMIT = '1'.repeat(40);
const NEWER_COMMIT = '2'.repeat(40);
const FORCED_COMMIT = '3'.repeat(40);
const OTHER_CODE_COMMIT = '4'.repeat(40);
const ROLLBACK_COMMIT = '5'.repeat(40);

const FINGERPRINT = `kxfp1:${ 'a'.repeat(64) }`;
const OTHER_FINGERPRINT = `kxfp1:${ 'b'.repeat(64) }`;

const CODE = Object.freeze({ revision: STAGED_COMMIT, fingerprint: FINGERPRINT });

const FORCE_REASON = 'The integration suite overrides its ancestry check.';

// A page only the second Release holds. An assignment that repeats a
// build's Release writes no Activation, so the history needs two Releases.
const EXTRA_PAGE_FILES = {
    'pages/integration-gates-page/page.html': '<h1>{{ page.title }}</h1>\n',
    'pages/integration-gates-page/page.json': JSON.stringify({
        template: 'page.html',
        page: { title: 'Integration gates page', description: 'Staged by the integration suite.' },
    }),
};


describe('publish gates', ({ before, it }) => {
    // Release A is the test app's content. Release B adds one page, and is
    // assigned to no build but this file's own.
    let releaseA;
    let releaseB;

    let firstAssignmentId;
    let secondAssignmentId;

    before(async () => {
        releaseA = (await ensurePublished()).releaseId;
        releaseB = (await stageRelease(EXTRA_PAGE_FILES)).releaseId;

        assert(releaseA !== releaseB, 'expected two Releases');
    });

    it('refuses a content-only publish to a build never assigned', async () => {
        const answer = await putBuild(UNASSIGNED_BUILD_ID, {
            intent: 'publish',
            releaseId: releaseA,
            expectedAssignmentId: null,
            sourceRevision: STAGED_COMMIT,
            codeFingerprint: FINGERPRINT,
        });

        assertEqual('404 BuildNotFound', describeAnswer(answer));

        const response = await fetchWithDeployKey(buildPath(UNASSIGNED_BUILD_ID));

        await response.arrayBuffer();
        assertEqual(404, response.status, 'the refused write created the build');
    });

    it('pre-stages a build with its code and its live commit', async () => {
        const answer = await putBuild(BUILD_ID, {
            intent: 'prestage',
            releaseId: releaseA,
            expectedAssignmentId: null,
            sourceRevision: STAGED_COMMIT,
            code: CODE,
        });

        assertEqual('200', describeAnswer(answer));

        firstAssignmentId = answer.attributes.assignmentId;
        assert(isNonEmptyString(firstAssignmentId), 'expected an assignment id');

        const build = await readBuild(BUILD_ID);

        assertEqual(releaseA, build.releaseId);
        assertEqual(firstAssignmentId, build.assignmentId);
        assertEqual(STAGED_COMMIT, build.code?.revision);
        assertEqual(FINGERPRINT, build.code?.fingerprint);
        assertEqual(STAGED_COMMIT, build.liveSourceRevision);
    });

    // `kixx-dev publish` relies on both halves: it sends the write even when
    // the content is unchanged, to move the live commit, and a rollback reads
    // the Activations as the list of changes to another Release.
    it('moves the live commit, and writes no Activation, when a publish repeats the build\'s Release', async () => {
        const answer = await putBuild(BUILD_ID, {
            intent: 'publish',
            releaseId: releaseA,
            expectedAssignmentId: firstAssignmentId,
            sourceRevision: NEWER_COMMIT,
            codeFingerprint: FINGERPRINT,
        });

        assertEqual('200', describeAnswer(answer));
        assertEqual(firstAssignmentId, answer.attributes.assignmentId);

        const build = await readBuild(BUILD_ID);

        assertEqual(releaseA, build.releaseId);
        assertEqual(firstAssignmentId, build.assignmentId);
        assertEqual(NEWER_COMMIT, build.liveSourceRevision);

        assertEqual(1, (await readActivations(BUILD_ID)).length, 'expected the one Activation of the pre-stage');
    });

    it('refuses a content-only publish whose code fingerprint is not the build\'s', async () => {
        const answer = await putBuild(BUILD_ID, {
            intent: 'publish',
            releaseId: releaseB,
            expectedAssignmentId: firstAssignmentId,
            sourceRevision: FORCED_COMMIT,
            codeFingerprint: OTHER_FINGERPRINT,
        });

        assertEqual('409 CodeFingerprintMismatch', describeAnswer(answer));

        // A refused write changes nothing.
        const build = await readBuild(BUILD_ID);

        assertEqual(releaseA, build.releaseId);
        assertEqual(firstAssignmentId, build.assignmentId);
        assertEqual(NEWER_COMMIT, build.liveSourceRevision);
    });

    it('refuses it with force too: force never overrides the fingerprint', async () => {
        const answer = await putBuild(BUILD_ID, {
            intent: 'publish',
            releaseId: releaseB,
            expectedAssignmentId: firstAssignmentId,
            sourceRevision: FORCED_COMMIT,
            codeFingerprint: OTHER_FINGERPRINT,
            force: true,
            forceReason: FORCE_REASON,
        });

        assertEqual('409 CodeFingerprintMismatch', describeAnswer(answer));
        assertEqual(releaseA, (await readBuild(BUILD_ID)).releaseId);
    });

    it('records the force reason and the commit of a forced publish on its Activation', async () => {
        const answer = await putBuild(BUILD_ID, {
            intent: 'publish',
            releaseId: releaseB,
            expectedAssignmentId: firstAssignmentId,
            sourceRevision: FORCED_COMMIT,
            codeFingerprint: FINGERPRINT,
            force: true,
            forceReason: FORCE_REASON,
        });

        assertEqual('200', describeAnswer(answer));

        secondAssignmentId = answer.attributes.assignmentId;
        assert(isNonEmptyString(secondAssignmentId), 'expected an assignment id');
        assert(secondAssignmentId !== firstAssignmentId, 'expected a new assignment id');

        const activations = await readActivations(BUILD_ID);

        assertEqual(2, activations.length);
        assertEqual(secondAssignmentId, activations[0].assignmentId);
        assertEqual(releaseA, activations[0].fromReleaseId);
        assertEqual(releaseB, activations[0].toReleaseId);
        assertEqual(FORCE_REASON, activations[0].forceReason);
        assertEqual(FORCED_COMMIT, activations[0].sourceRevision);
        assertEqual(FORCED_COMMIT, (await readBuild(BUILD_ID)).liveSourceRevision);
    });

    it('refuses a pre-stage that names other code, and takes one that repeats the build\'s code', async () => {
        const refused = await putBuild(BUILD_ID, {
            intent: 'prestage',
            releaseId: releaseB,
            expectedAssignmentId: secondAssignmentId,
            sourceRevision: FORCED_COMMIT,
            code: { revision: OTHER_CODE_COMMIT, fingerprint: OTHER_FINGERPRINT },
        });

        assertEqual('409 BuildCodeMismatch', describeAnswer(refused));

        // It names the Release the build points at, so no pointer moves.
        const accepted = await putBuild(BUILD_ID, {
            intent: 'prestage',
            releaseId: releaseB,
            expectedAssignmentId: secondAssignmentId,
            sourceRevision: FORCED_COMMIT,
            code: CODE,
        });

        assertEqual('200', describeAnswer(accepted));
        assertEqual(secondAssignmentId, accepted.attributes.assignmentId);

        const build = await readBuild(BUILD_ID);

        assertEqual(STAGED_COMMIT, build.code?.revision);
        assertEqual(FINGERPRINT, build.code?.fingerprint);
    });

    it('refuses a write that names an assignment the build has moved on from', async () => {
        const answer = await putBuild(BUILD_ID, {
            intent: 'publish',
            releaseId: releaseA,
            expectedAssignmentId: firstAssignmentId,
            sourceRevision: ROLLBACK_COMMIT,
            codeFingerprint: FINGERPRINT,
        });

        assertEqual('412 BuildPointerConflict', describeAnswer(answer));
        assertEqual(releaseB, (await readBuild(BUILD_ID)).releaseId);
    });

    // The Activation `kixx-dev release assign` reads back to find the commit
    // a Release was last live with.
    it('records a rollback, with its commit, on its Activation', async () => {
        const answer = await putBuild(BUILD_ID, {
            intent: 'publish',
            reason: 'rollback',
            releaseId: releaseA,
            expectedAssignmentId: secondAssignmentId,
            sourceRevision: ROLLBACK_COMMIT,
            codeFingerprint: FINGERPRINT,
        });

        assertEqual('200', describeAnswer(answer));

        const activations = await readActivations(BUILD_ID);

        assertEqual(3, activations.length);
        assertEqual(answer.attributes.assignmentId, activations[0].assignmentId);
        assertEqual(releaseB, activations[0].fromReleaseId);
        assertEqual(releaseA, activations[0].toReleaseId);
        assertEqual('rollback', activations[0].reason);
        assertEqual(ROLLBACK_COMMIT, activations[0].sourceRevision);
        assertEqual(null, activations[0].forceReason);
    });
});


function buildPath(buildId) {
    return `${ API }/builds/${ encodeURIComponent(buildId) }`;
}

// A build write, whatever the server answers: the publish helper throws on a
// refusal, so it can't show one.
async function putBuild(buildId, attributes) {
    const response = await fetchWithDeployKey(buildPath(buildId), {
        method: 'PUT',
        headers: { 'content-type': JSON_API },
        body: JSON.stringify({ data: { type: 'Build', id: buildId, attributes } }),
    });

    const text = await response.text();
    let document = null;

    try {
        document = JSON.parse(text);
    } catch {
        // Not a document: the status alone is reported.
    }

    return {
        status: response.status,
        errorCodes: (document?.errors ?? []).map(({ code }) => code),
        attributes: document?.data?.attributes ?? null,
    };
}

// The status, and the error codes of a refusal: `200`, `409 BuildCodeMismatch`.
function describeAnswer({ status, errorCodes }) {
    return [ status, ...errorCodes ].join(' ');
}

async function readBuild(buildId) {
    const response = await fetchWithDeployKey(buildPath(buildId));

    assertEqual(200, response.status, `GET ${ buildPath(buildId) }`);

    return (await response.json()).data.attributes;
}

// The build's Activations, newest first. One page holds them all: this
// file's build gets three.
async function readActivations(buildId) {
    const pathname = `${ buildPath(buildId) }/activations`;
    const response = await fetchWithDeployKey(pathname);

    assertEqual(200, response.status, `GET ${ pathname }`);

    return (await response.json()).data.map(({ attributes }) => attributes);
}
