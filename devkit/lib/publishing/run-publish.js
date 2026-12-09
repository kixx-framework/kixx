/**
 * The publish pipeline behind `kixx-dev publish`: every check, then the
 * writes.
 *
 * A publish compiles the content of one pushed commit, stores it as a
 * Release, and assigns that Release to a build. Without a build id it is a
 * content-only publish to the build the server runs. With one it pre-stages
 * that build, and records the commit's code as the build's code.
 *
 * The order is the design. The local checks come first and cost nothing.
 * Nothing is asked of the server before they pass, and nothing is written
 * before every check has passed, so a refused run leaves no trace.
 *
 * The pipeline is three steps, each exported so another command can put
 * work between them: `prepareCommit()` makes the local checks,
 * `connectToSite()` makes the first requests, and `publishPreparedCommit()`
 * makes the remaining checks and the writes. `runPublish()` is the three in
 * order.
 *
 * Every collaborator is an argument: the project's tooling, the git
 * functions, and the Publishing API client. This module runs no process and
 * knows no HTTP.
 * @module publishing/run-publish
 */

import UsageError from '../usage-error.js';
import {
    assert,
    isBoolean,
    isFunction,
    isNonEmptyString,
    isObjectNotNull,
} from '../vendor/kixx-assert/mod.js';
import { ContentCheckFailedError, buildCheckReport } from '../content/check-content.js';
import { LiveCommitNotContainedError, WorkingTreeDirtyError } from '../git/errors.js';
import {
    createBuildCodeMismatchError,
    createBuildCodeUnknownError,
    createBuildNotFoundError,
    createCodeFingerprintMismatchError,
    describeAssignmentFailure,
    extendRefusal,
} from './build-refusals.js';
import { readCommitCode } from './commit-fingerprint.js';
import negotiateCapabilities, { readContentContract } from './negotiate-capabilities.js';
import { compareContent, storeContent } from './publish-content.js';
import translateApiError from './translate-api-error.js';


const GIT_FUNCTIONS = Object.freeze([
    'describeRepository',
    'assertCleanWorkingTree',
    'assertPushed',
    'containsCommit',
    'listTree',
]);

// What a Release's provenance names as the tool that made it.
const PROVENANCE_CLIENT = 'kixx-dev';

const SHORT_ID_LENGTH = 12;
const MAX_LISTED_FILES = 20;

const CHECKING_LIVE_COMMIT = 'Checking the commit against what the site is serving.';

/**
 * @typedef {Object} PublishResult
 * @property {string} environment - The environment's name
 * @property {string} origin - Its site origin
 * @property {string} branch - Its git branch
 * @property {boolean} dryRun - True when nothing was written
 * @property {'publish'|'prestage'} intent - A content-only publish, or a pre-stage
 * @property {string} buildId - The build the Release was assigned to
 * @property {string|null} runningBuildId - The build the server runs, or null when it was started without one
 * @property {string|null} releaseId - Null on a dry run
 * @property {string|null} assignmentId - The build's assignment after the write; null on a dry run
 * @property {string} sourceRevision - The commit that was published
 * @property {string} codeFingerprint - That commit's code fingerprint
 * @property {boolean} forced - True only when the override was sent; on a dry run, when it would be
 * @property {string|null} forceReason - The reason sent with the override, else null
 * @property {'publish'|'carry-forward'|null} reason - The reason sent with the assignment: `carry-forward` for a pre-stage of the Release the running build already serves, else `publish`. Null on a dry run: a Release has no id before it is created.
 * @property {boolean} unchanged - True when the build already pointed at this Release. The write was still sent, and it made this commit the live one. Always false on a dry run: a Release has no id before it is created.
 * @property {{total: number, matched: number, uploaded: number}} objects - The Release's entries: all of them, those the server already stored, and those uploaded (on a dry run, those it lacks)
 * @property {Array<{type: string, pathname: string, hash: string, size: number}>} uploadedResources - The entries counted in `objects.uploaded`
 * @property {string[]} unmatchedFiles - Files in a content directory that no content rule matched; information only
 */

/**
 * Publishes the project's content from its checked-out commit, or refuses.
 *
 * The checks, in order: the git repository; a clean working tree; the
 * content compiles; every compiled file is in the commit; the commit is on
 * the environment's branch on the git remote `origin`; the server speaks
 * this client's protocol; the commit contains the commit of the live
 * Release; the target build's code is this commit's code. Then the server's
 * limits and the object diff, and only then the uploads, the Release, and
 * the build assignment.
 *
 * `force` overrides one check only, "contains the live commit", and is sent
 * only when that check did not pass or could not be made.
 *
 * A dry run makes every check and every read, and stops before the first
 * write: it throws what the real run would for everything the checks see.
 * @param {Object} args
 * @param {string} args.projectDirectory - The project directory, the top of its git repository
 * @param {Object} args.tooling - What the project tooling loader resolved
 * @param {{name: string, branch: string, origin: string}} args.environment - From `resolveEnvironment()`, with an origin
 * @param {Object} args.client - A `PublishingAPIClient` for the environment
 * @param {Object} args.git - The functions of `lib/git/repository.js`
 * @param {string} [args.buildId] - Pre-stage this build; without it, publish content to the running build. The caller checks it with the project's `isValidBuildId()`.
 * @param {boolean} [args.dryRun=false]
 * @param {boolean} [args.force=false]
 * @param {string} [args.forceReason] - Required with `force`, refused without it
 * @param {'environment-variable'|'secrets-file'} [args.deployKeySource] - Where the deploy key was read from, for the message of a refused key. Never the key.
 * @param {function(string): void} [args.onProgress] - Receives one short line as each phase starts
 * @param {{write: function(string): *}} [args.stderr] - Receives what a git fetch prints
 * @returns {Promise<PublishResult>}
 * @throws {UsageError} A refusal, or another failure the user can fix. Each of the seven refusals of a publish has its own exit code (`lib/exit-codes.js`); see `docs/error-handling.md`.
 * @throws {PublishingApiError} An answer of the server no check accounts for: a defect
 */
export default async function runPublish(args) {
    const {
        projectDirectory,
        tooling,
        environment,
        client,
        git,
        buildId = null,
        dryRun = false,
        force = false,
        forceReason,
        deployKeySource,
        onProgress = () => {},
        stderr,
    } = args ?? {};

    assert(isNonEmptyString(projectDirectory), 'runPublish() requires a project directory');
    // The project's module namespace, so not a plain object.
    assert(isObjectNotNull(tooling?.tooling), 'runPublish() requires the project\'s tooling');
    assert(
        isNonEmptyString(environment?.name) && isNonEmptyString(environment?.branch) && isNonEmptyString(environment?.origin),
        'runPublish() requires an environment with a name, a branch, and an origin',
    );
    assert(client, 'runPublish() requires a Publishing API client');
    assert(GIT_FUNCTIONS.every((name) => isFunction(git?.[name])), 'runPublish() requires the git functions');
    assert(buildId === null || isNonEmptyString(buildId), 'runPublish() buildId must be a non-empty string');
    assert(isBoolean(dryRun), 'runPublish() dryRun must be a boolean');
    assert(isBoolean(force), 'runPublish() force must be a boolean');
    assert(
        force ? isNonEmptyString(forceReason) : (forceReason === undefined || forceReason === null),
        'runPublish() takes a forceReason with force, and only with force',
    );
    assert(isFunction(onProgress), 'runPublish() onProgress must be a function');

    const prepared = await prepareCommit({ projectDirectory, tooling, environment, git, onProgress, stderr });
    const connection = await connectToSite({ tooling, environment, client, deployKeySource, onProgress });

    return await publishPreparedCommit({
        projectDirectory,
        tooling,
        environment,
        client,
        git,
        prepared,
        connection,
        buildId,
        dryRun,
        force,
        forceReason,
        deployKeySource,
        onProgress,
        stderr,
    });
}

/**
 * @typedef {Object} PreparedCommit
 * @property {string} head - The checked-out commit
 * @property {string|null} originUrl - The URL of the git remote `origin`
 * @property {Object} compilation - What the project's compiler made of the working tree
 * @property {Array<Object>} entries - The files of the commit's code
 * @property {string} fingerprint - The commit's code fingerprint
 */

/**
 * The local checks of a publish, which cost no request: the git repository;
 * a clean working tree; the content compiles; every compiled file is in the
 * commit; the commit is on the environment's branch on the git remote
 * `origin`.
 * @param {Object} args
 * @param {string} args.projectDirectory
 * @param {Object} args.tooling - What the project tooling loader resolved
 * @param {{name: string, branch: string}} args.environment
 * @param {Object} args.git - The functions of `lib/git/repository.js`
 * @param {function(string): void} [args.onProgress]
 * @param {{write: function(string): *}} [args.stderr] - Receives what a git fetch prints
 * @returns {Promise<Readonly<PreparedCommit>>}
 * @throws {UsageError} A refusal (exits 10, 15, and 16), or another failure the user can fix
 */
export async function prepareCommit(args) {
    const { projectDirectory, tooling, environment, git, onProgress = () => {}, stderr } = args ?? {};

    assert(isNonEmptyString(projectDirectory), 'prepareCommit() requires a project directory');
    assert(isObjectNotNull(tooling?.tooling), 'prepareCommit() requires the project\'s tooling');
    assert(
        isNonEmptyString(environment?.name) && isNonEmptyString(environment?.branch),
        'prepareCommit() requires an environment with a name and a branch',
    );
    assert(GIT_FUNCTIONS.every((name) => isFunction(git?.[name])), 'prepareCommit() requires the git functions');

    const { tooling: core, createProjectFileSystem, createFileSystemContentSource } = tooling;
    const { branch } = environment;
    const directory = projectDirectory;

    // 1. The repository.
    onProgress('Checking the git repository.');

    const { head, originUrl } = await git.describeRepository({ directory });

    // 2. The files on disk are the commit's.
    await git.assertCleanWorkingTree({ directory });

    // 3. The content, compiled from those files.
    onProgress('Compiling the content.');

    const compilation = await core.compileProjectContent({
        fileSystem: createProjectFileSystem(directory),
        source: createFileSystemContentSource(directory),
    });

    if (!compilation.release) {
        throw new ContentCheckFailedError(buildCheckReport(compilation));
    }

    // 4. The commit's code.
    const { entries, fingerprint } = await readCommitCode({ projectDirectory, tooling, git, commit: head });

    // 5. A clean status does not report a git-ignored file, and the
    // compiler reads every file of a content directory.
    assertSourcesTracked(compilation.objects, entries, head);

    // 6. The commit is on the environment's branch.
    onProgress(`Checking that the commit is on the branch "${ branch }" of the git remote "origin".`);

    await git.assertPushed({ directory, head, branch, originUrl, stderr });

    return Object.freeze({ head, originUrl, compilation, entries, fingerprint });
}

/**
 * @typedef {Object} SiteConnection
 * @property {Object} capabilities - What the server's discovery answered
 * @property {string|null} runningBuildId - The build the server runs, or null when it was started without one
 * @property {Object|null} runningBuild - That build's pointer; null when the server runs no build, or the build has no pointer
 */

/**
 * The first requests of a publish: negotiates the protocol and the content
 * contract, then reads the pointer of the build the server runs.
 *
 * An `UnsupportedServerError` is thrown as it is, so a caller can match it
 * by class. Every other failure of the server is translated into the
 * refusal a user can act on.
 * @param {Object} args
 * @param {Object} args.tooling - What the project tooling loader resolved
 * @param {{name: string, origin: string}} args.environment
 * @param {Object} args.client - A `PublishingAPIClient` for the environment
 * @param {'environment-variable'|'secrets-file'} [args.deployKeySource]
 * @param {function(string): void} [args.onProgress]
 * @returns {Promise<Readonly<SiteConnection>>}
 * @throws {UnsupportedServerError} When the server and this client disagree on a version
 * @throws {UsageError} A refusal of the server
 */
export async function connectToSite(args) {
    const { tooling, environment, client, deployKeySource, onProgress = () => {} } = args ?? {};

    assert(isObjectNotNull(tooling?.tooling), 'connectToSite() requires the project\'s tooling');
    assert(
        isNonEmptyString(environment?.name) && isNonEmptyString(environment?.origin),
        'connectToSite() requires an environment with a name and an origin',
    );
    assert(client, 'connectToSite() requires a Publishing API client');

    const { ask } = createTranslator({ environment, deployKeySource });

    // 7. The first request. Everything from here on may fail as the server.
    onProgress(`Connecting to ${ describeSite(environment) }.`);

    const expected = readContentContract(tooling);
    const capabilities = await ask(() => negotiateCapabilities(client, expected));
    const runningBuildId = capabilities.runningBuildId ?? null;

    // With no running build there is nothing to read, and the caller says
    // what that means for its target.
    if (runningBuildId === null) {
        return Object.freeze({ capabilities, runningBuildId, runningBuild: null });
    }

    // 9, the read. A publish with a running build always has a target.
    onProgress(CHECKING_LIVE_COMMIT);

    const runningBuild = await ask(() => client.getBuild(runningBuildId), runningBuildId);

    return Object.freeze({ capabilities, runningBuildId, runningBuild: runningBuild ?? null });
}

/**
 * The rest of a publish, for a commit `prepareCommit()` checked and a
 * server `connectToSite()` read: the commit contains the commit of the live
 * Release; the target build's code is this commit's code; the server's
 * limits and the object diff; then the uploads, the Release, and the build
 * assignment.
 * @param {Object} args
 * @param {string} args.projectDirectory
 * @param {Object} args.tooling
 * @param {{name: string, branch: string, origin: string}} args.environment
 * @param {Object} args.client - The client `connectToSite()` was given
 * @param {Object} args.git
 * @param {PreparedCommit} args.prepared
 * @param {SiteConnection} args.connection
 * @param {string|null} [args.buildId] - Pre-stage this build; without it, publish content to the running build
 * @param {boolean} [args.dryRun=false]
 * @param {boolean} [args.force=false]
 * @param {string} [args.forceReason]
 * @param {'environment-variable'|'secrets-file'} [args.deployKeySource]
 * @param {{forced: boolean}} [args.liveCommitCheck] - For a caller that made the "contains the live commit" check
 *     itself, with {@link checkContainsLiveCommit}, against a server this one replaced: the check is not made
 *     again, and `forced` says whether the override is recorded
 * @param {function(string): void} [args.onProgress]
 * @param {{write: function(string): *}} [args.stderr]
 * @returns {Promise<PublishResult>}
 * @throws {UsageError} A refusal, or another failure the user can fix
 * @throws {PublishingApiError} An answer of the server no check accounts for: a defect
 */
export async function publishPreparedCommit(args) {
    const {
        projectDirectory,
        tooling,
        environment,
        client,
        git,
        prepared,
        connection,
        buildId = null,
        dryRun = false,
        force = false,
        forceReason,
        deployKeySource,
        liveCommitCheck = null,
        onProgress = () => {},
        stderr,
    } = args ?? {};

    assert(isObjectNotNull(prepared) && isNonEmptyString(prepared.head), 'publishPreparedCommit() requires a prepared commit');
    assert(
        liveCommitCheck === null || (isBoolean(liveCommitCheck?.forced) && (force || !liveCommitCheck.forced)),
        'publishPreparedCommit() liveCommitCheck.forced must be a boolean, and true only with force',
    );
    assert(isObjectNotNull(connection?.capabilities), 'publishPreparedCommit() requires a connection');
    assert(buildId === null || isNonEmptyString(buildId), 'publishPreparedCommit() buildId must be a non-empty string');
    assert(
        force ? isNonEmptyString(forceReason) : (forceReason === undefined || forceReason === null),
        'publishPreparedCommit() takes a forceReason with force, and only with force',
    );

    const { tooling: core } = tooling;
    const { name, branch, origin } = environment;
    const { head, originUrl, compilation, fingerprint } = prepared;
    const { capabilities, runningBuildId, runningBuild } = connection;

    // What a refusal's message calls the server.
    const site = describeSite(environment);
    const { translate, ask } = createTranslator({ environment, deployKeySource });

    // 8. The target.
    const intent = buildId === null ? 'publish' : 'prestage';
    const target = buildId ?? runningBuildId;

    if (target === null) {
        throw new UsageError(
            `${ capitalize(site) } reports no running build: the server was started without BUILD_ID, so there `
            + 'is no build to publish content to. Pass --build-id <id> to stage the content for a build, then '
            + 'start the server with BUILD_ID=<id>.',
        );
    }

    // 9. The commit of the live Release. connectToSite() said so already
    // when it read the running build.
    if (runningBuildId === null && liveCommitCheck === null) {
        onProgress(CHECKING_LIVE_COMMIT);
    }

    const forced = liveCommitCheck !== null
        ? liveCommitCheck.forced
        : await checkContainsLiveCommit({
            projectDirectory,
            tooling,
            environment,
            git,
            head,
            originUrl,
            liveSourceRevision: runningBuild?.liveSourceRevision ?? null,
            runningBuildId,
            force,
            onProgress,
            stderr,
        });

    // 10. The target build's code.
    const targetBuild = target === runningBuildId
        ? runningBuild
        : await ask(() => client.getBuild(target), target);

    const refusal = { site, environment: name, buildId: target, head, fingerprint };

    if (intent === 'publish') {
        if (targetBuild === null) {
            throw createBuildNotFoundError(refusal);
        }

        if (!targetBuild.code) {
            throw createBuildCodeUnknownError(refusal);
        }

        if (targetBuild.code.fingerprint !== fingerprint) {
            throw createCodeFingerprintMismatchError({ ...refusal, code: targetBuild.code });
        }
    } else if (targetBuild?.code && !isSameCode(targetBuild.code, head, fingerprint)) {
        throw createBuildCodeMismatchError({ ...refusal, code: targetBuild.code });
    }

    // Null for a build that has never been assigned a Release.
    const expectedAssignmentId = targetBuild?.assignmentId ?? null;

    // 11. The server's limits, then which objects it lacks.
    onProgress('Comparing the content with what the server stores.');

    const { limits } = capabilities;
    const diff = await ask(() => compareContent({ client, compilation, limits }));

    const result = {
        environment: name,
        origin,
        branch,
        dryRun,
        intent,
        buildId: target,
        runningBuildId,
        releaseId: null,
        assignmentId: null,
        sourceRevision: head,
        codeFingerprint: fingerprint,
        forced,
        forceReason: forced ? forceReason : null,
        reason: null,
        unchanged: false,
        objects: { total: diff.total, matched: diff.matched, uploaded: diff.uploaded },
        uploadedResources: diff.uploadedResources,
        unmatchedFiles: (compilation.report?.unmatchedFiles ?? []).filter(isNonEmptyString),
    };

    // 12. Every check has passed, and nothing has been written.
    if (dryRun) {
        return result;
    }

    // 13 and 14. Both writes are safe to repeat.
    onProgress(diff.uploaded === 0
        ? 'Creating the Release: the server already stores every content object.'
        : `Uploading ${ countOf(diff.uploaded, 'content object') } and creating the Release.`);

    let release;

    try {
        release = await storeContent({
            client,
            compilation,
            diff,
            serializeContentObject: core.serializeContentObject,
            limits,
            provenance: { sourceRevision: head, client: PROVENANCE_CLIENT, intendedForBuildId: target },
        });
    } catch (error) {
        throw describeStoreFailure(translate(error), target);
    }

    const { releaseId } = release;

    // 15. Sent even when the build already points at this Release: the
    // server then moves no pointer, but makes this commit the live one,
    // which the next publish's "contains" check reads.
    //
    // The line shows the whole id (26 characters), so it can be copied
    // when the write fails.
    onProgress(`Assigning Release ${ releaseId } to build "${ target }".`);

    // A build staged with the Release the site already serves changes the
    // code only, and the history says so.
    const reason = intent === 'prestage' && isNonEmptyString(runningBuild?.releaseId) && runningBuild.releaseId === releaseId
        ? 'carry-forward'
        : 'publish';

    const assignment = {
        intent,
        releaseId,
        expectedAssignmentId,
        reason,
        sourceRevision: head,
    };

    if (intent === 'prestage') {
        assignment.code = { revision: head, fingerprint };
    } else {
        assignment.codeFingerprint = fingerprint;
    }

    if (forced) {
        assignment.force = true;
        assignment.forceReason = forceReason;
    }

    let assigned;

    try {
        assigned = await client.assignBuild(target, assignment);
    } catch (error) {
        throw describeAssignmentFailure(error, { ...refusal, releaseId, translate });
    }

    result.releaseId = releaseId;
    result.assignmentId = assigned.assignmentId;
    result.reason = reason;
    result.unchanged = targetBuild?.releaseId === releaseId;

    return result;
}

/**
 * The check that the commit contains the commit of the live Release
 * (CONT-7), and its one override.
 *
 * `force` is used only when the check did not pass or could not be made;
 * the returned flag says whether it was, so only a real override is
 * recorded.
 * @param {Object} args
 * @param {string} args.projectDirectory
 * @param {Object} args.tooling
 * @param {{name: string, branch: string, origin: string}} args.environment
 * @param {Object} args.git
 * @param {string} args.head - The commit being published
 * @param {string|null} args.originUrl
 * @param {string|null} args.liveSourceRevision - The commit of the live Release, as the server reports it; null for none
 * @param {string|null} args.runningBuildId - For the refusal's data
 * @param {boolean} [args.force=false]
 * @param {function(string): void} [args.onProgress]
 * @param {{write: function(string): *}} [args.stderr]
 * @returns {Promise<boolean>} Whether the override was used
 * @throws {LiveCommitNotContainedError} Exit 17, without `force`
 */
export async function checkContainsLiveCommit(args) {
    const {
        projectDirectory: directory,
        tooling,
        environment,
        git,
        head,
        originUrl,
        liveSourceRevision,
        runningBuildId,
        force = false,
        onProgress = () => {},
        stderr,
    } = args ?? {};

    const { branch } = environment;
    const site = describeSite(environment);
    let forced = false;

    if (liveSourceRevision !== null) {
        // A value from outside that becomes a git argument.
        assert(
            tooling.tooling.isValidGitObjectId(liveSourceRevision),
            `runPublish() the server reported a live commit that is not a git object id: ${ JSON.stringify(liveSourceRevision) }`,
        );

        const answer = await askWhetherContained({
            git,
            force,
            question: { directory, commit: liveSourceRevision, head, branch, originUrl, stderr },
        });

        if (answer !== 'contained') {
            if (!force) {
                throw new LiveCommitNotContainedError(
                    `${ capitalize(site) } is serving content published from the commit ${ short(liveSourceRevision) }, `
                    + `which this commit (${ short(head) }) does not contain. That is usually an edit published `
                    + `from Studio, or by someone else. Run "git pull" (or merge origin/${ branch }), push, and `
                    + 'run this again. To go ahead anyway, add --force --reason "<why>": the override is recorded '
                    + 'with the publish.',
                    { data: { liveSourceRevision, head, branch, runningBuildId } },
                );
            }

            forced = true;

            onProgress(answer === 'unknown'
                ? `Could not check whether the commit contains the live commit ${ short(liveSourceRevision) }: `
                    + 'publishing anyway, and recording the override.'
                : `The commit does not contain the live commit ${ short(liveSourceRevision) }: publishing anyway, `
                    + 'and recording the override.');
        }
    }

    // A recorded override is a real one.
    if (force && !forced) {
        onProgress(liveSourceRevision === null
            ? '--force was not needed: the site records no live commit to compare this commit with. No override is recorded.'
            : '--force was not needed: the commit contains what the site is serving. No override is recorded.');
    }

    return forced;
}

// What a refusal's message calls the server.
function describeSite({ name, origin }) {
    return `the "${ name }" environment at ${ origin }`;
}

// `translate` turns what the client throws into the refusal a user can act
// on. An answer it doesn't know stays as it is: a defect. `ask` makes a
// request and translates what it throws.
function createTranslator({ environment, deployKeySource }) {
    const { name, origin } = environment;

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

    return { translate, ask };
}


// Resolves 'contained', 'not-contained', or 'unknown'. With `force`, a
// fetch that failed is an answer: the check could not be made, and the
// override covers that too.
async function askWhetherContained({ git, force, question }) {
    try {
        const { contained } = await git.containsCommit(question);

        return contained ? 'contained' : 'not-contained';
    } catch (error) {
        if (force && error?.name === 'GitFetchFailedError') {
            return 'unknown';
        }

        throw error;
    }
}

// After a clean `git status`, a compiled file that is not in the commit can
// only be one git ignores. It would be published from no commit.
function assertSourcesTracked(objects, entries, head) {
    const tracked = new Set(entries.map(({ path }) => path));
    const ignored = new Set();

    for (const object of objects) {
        for (const filepath of object.sourceFiles ?? []) {
            if (!tracked.has(filepath)) {
                ignored.add(filepath);
            }
        }
    }

    if (ignored.size === 0) {
        return;
    }

    const paths = [ ...ignored ].sort();
    const listed = paths.slice(0, MAX_LISTED_FILES).map((filepath) => `  ${ filepath }`);

    if (paths.length > MAX_LISTED_FILES) {
        listed.push(`  ...and ${ paths.length - MAX_LISTED_FILES } more.`);
    }

    throw new WorkingTreeDirtyError(
        `${ paths.length === 1 ? '1 content file is' : `${ paths.length } content files are` } on disk but not in `
        + `the commit ${ short(head) }, because git ignores ${ paths.length === 1 ? 'it' : 'them' }:\n`
        + `${ listed.join('\n') }\n`
        + 'Content is published only from a commit. Remove the files, or stop ignoring them (edit .gitignore) '
        + 'and commit them. Then run the command again.',
        // "!!" is how `git status --ignored` marks an ignored file.
        { data: { entries: paths.map((filepath) => ({ status: '!!', path: filepath })) } },
    );
}

function isSameCode(code, head, fingerprint) {
    return code.revision === head && code.fingerprint === fingerprint;
}

// An upload or the Release failed. Whatever was uploaded stays stored, and
// no build points at it.
function describeStoreFailure(error, buildId) {
    return extendRefusal(
        error,
        `Nothing was assigned to build "${ buildId }". The content objects already uploaded are stored and `
        + 'safe: run the same command again to finish.',
    );
}

function short(objectId) {
    return objectId.slice(0, SHORT_ID_LENGTH);
}

function countOf(count, noun) {
    return `${ count } ${ noun }${ count === 1 ? '' : 's' }`;
}

function capitalize(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
}
