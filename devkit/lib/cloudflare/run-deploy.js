/**
 * The deploy pipeline behind `kixx-dev deploy`: every check, every read,
 * then the writes, in an order that never leaves a site without content.
 *
 * A deploy takes one of three paths, chosen from what the Worker serves:
 *
 * - `content`: the commit's code is the code the running build runs, so
 *   only the content is published. Nothing is uploaded.
 * - `code`: the content is staged under a new build id through the running
 *   build, and only then is the code uploaded. The new build finds its
 *   content the moment it goes live.
 * - `code-first`: the running build can't take the content, because there
 *   is none (the environment's first deploy) or because it speaks another
 *   Publishing API (a contract change). The code is uploaded first, and the
 *   content is published through the new build. Pages answer 503 in
 *   between.
 *
 * `allowDowntime` is the one way past two refusals, for a Worker that is
 * broken: a running build that doesn't answer is replaced `code-first`, and
 * a Worker rolled back to an older version is deployed to, though the
 * upload carries the newest version's secrets. That deploy always uploads
 * the code, changed or not: only an upload makes the Worker's newest
 * version the one it serves again.
 *
 * The order is the design. Nothing is written to Cloudflare or to the
 * Publishing API before step 9, so a refused run leaves no trace. The one
 * Cloudflare write is the script upload, sent once and never retried.
 *
 * Every collaborator is an argument. This module runs no process and knows
 * no HTTP.
 * @module cloudflare/run-deploy
 */

import { generateShortId } from '../crypto.js';
import { readEnvFile } from '../env-file.js';
import { requireOrigin, resolveDeployKey } from '../environments/resolve-environment.js';
import defaultFileSystem from '../file-system.js';
import joinNames from '../join-names.js';
import { extendRefusal } from '../publishing/build-refusals.js';
import { checkBuildId } from '../publishing/check-build-id.js';
import { UnsupportedServerError } from '../publishing/negotiate-capabilities.js';
import PublishingAPIClient from '../publishing/publishing-api-client.js';
import { ServerOverloadedError, ServerUnreachableError } from '../publishing/refusals.js';
import {
    checkContainsLiveCommit,
    connectToSite,
    prepareCommit,
    publishPreparedCommit,
} from '../publishing/run-publish.js';
import UsageError from '../usage-error.js';
import { assert, isBoolean, isFunction, isNonEmptyString, isObjectNotNull } from '../vendor/kixx-assert/mod.js';
import { formatBuildId } from './build-id.js';
import CloudflareAPIClient from './cloudflare-api-client.js';
import { describeCloudflareAuthFailure, toCloudflareAuthUsageError } from './cloudflare-auth-guidance.js';
import { readCloudflareEnvironment } from './cloudflare-environment.js';
import { CloudflareUnreachableError, DeployIncompleteError } from './errors.js';
import { writeGeneratedConfig } from './generated-config.js';
import { reportDeletedDurableObjects, reportDurableObjects } from './provision/durable-objects.js';
import { buildWorkerBindings } from './worker-bindings.js';
import { packageWorkerModules } from './worker-modules.js';
import { readDeploymentAfterWrite, readServedWorker } from './worker-secrets.js';
import { buildWorkerUpload, readWorkerVersionSettings } from './worker-upload.js';


// Cloudflare's error codes for an upload it refuses.
const INHERIT_UNRESOLVED = 10057;
const EXPORTS_NOT_RECONCILED = 100402;
const SCRIPT_INVALID = 10021;

// How long a deploy that uploads first waits for the new build to answer.
const DEFAULT_BUILD_WAIT_INTERVAL_MS = 1000;
const DEFAULT_BUILD_WAIT_LIMIT_MS = 60_000;

// One answer may come from a location the others have not caught up with.
const ANSWERS_IN_A_ROW = 3;

// A cause's message, inside the message of the error that wraps it.
const MAX_CAUSE_LENGTH = 600;

const NOTHING_CHANGED_NOTE = 'The running build could not take the content, so nothing was changed.';

const CODE_DEPLOY_STEPS = 'staging the content for a new build, then uploading the code.';

const ROLLBACK_NOTE = `${ NOTHING_CHANGED_NOTE } To deploy anyway, run this again with --allow-downtime, which `
    + 'uploads the code first. Or roll the Worker back to an earlier version in the Cloudflare dashboard, then '
    + 'deploy with --allow-downtime.';

/**
 * @typedef {Object} DeployResult
 * @property {string} environment - The environment's name
 * @property {string} origin - Its site origin
 * @property {string} branch - Its git branch
 * @property {string} worker - The Worker's name
 * @property {boolean} dryRun - True when nothing was written
 * @property {'content'|'code'|'code-first'} mode - What the deploy did, or on a dry run would do
 * @property {null|'first-deploy'|'contract-change'|'recovery'} window - Why the code went first; null in the other
 *     two modes. `recovery`: the running build did not answer, and `allowDowntime` was given.
 * @property {null|{runningBuildUnreachable: boolean, newestVersionNotServed: boolean, servedVersionId: string, newestVersionId: string}} recovery
 *     What `allowDowntime` let through; null when it was not given or changed nothing
 * @property {string} buildId - The build the content was assigned to: the running build for `content`, else the new one
 * @property {string|null} previousBuildId - The build the Worker served before; null on a first deploy
 * @property {string} sourceRevision - The commit that was deployed
 * @property {string} codeFingerprint - That commit's code fingerprint
 * @property {boolean} forced - True only when the override of the "contains the live commit" check was used
 * @property {string|null} forceReason - The reason recorded with the override, else null
 * @property {import('../publishing/run-publish.js').PublishResult|null} publish - The publish, or its dry run; null
 *     on a dry run that could not ask the running build
 * @property {null|{versionId: ?string, deployed: ?boolean, readBackFailed: boolean, moduleCount: number, sizeBytes: number, compatibilityDate: string, plainText: string[], durableObjects: Array<{className: string, bindingName: string, status: 'present'|'created'|'pending'}>, deletedDurableObjects: Array<{className: string, status: 'pending'|'deleted'|'absent'}>}} upload
 *     The upload; null for `content`. On a dry run it is the plan: `versionId` is null, `deployed` is false, and a
 *     class the upload would create or delete is `pending`. A class marked deleted that the Worker didn't have is
 *     `absent`. `versionId` and `deployed` are null when the read after the
 *     upload failed.
 * @property {{inherited: string[], extra: string[]}} secrets - The names of the secrets the upload carries over,
 *     and those among them the project doesn't declare. Never a value.
 */

/**
 * Deploys the checked-out commit to one environment's Worker, or refuses.
 * @param {Object} args
 * @param {string} args.projectDirectory - The project directory, the top of its git repository
 * @param {string} args.environment - The environment name, as given to `-e`
 * @param {string} [args.buildId] - The new build's id; generated when left out. Given, the code is always uploaded.
 * @param {boolean} [args.dryRun=false]
 * @param {boolean} [args.force=false] - Overrides one check only: "contains the live commit"
 * @param {string} [args.forceReason] - Required with `force`, refused without it
 * @param {boolean} [args.allowDowntime=false] - Deploys to a Worker whose running build doesn't answer, or that was
 *     rolled back to an older version. It overrides nothing else. A rolled-back Worker always gets an upload.
 * @param {Object} args.tooling - The project tooling bag
 * @param {Object} args.config - The merged `.kixx/config.json`
 * @param {Object} args.secrets - The merged `.kixx/secrets.json`
 * @param {string[]} [args.secretsFilepaths] - For auth guidance
 * @param {Object<string, string>} args.env - The process environment
 * @param {Object} args.git - The functions of `lib/git/repository.js`
 * @param {(options: { accountId: string, apiToken: string }) => Object} [args.createCloudflareClient]
 * @param {(options: { origin: string, deployKey: string }) => Object} [args.createPublishingClient]
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @param {Function} [args.bundleModules] - The bundler, for tests
 * @param {() => Date} [args.now]
 * @param {() => string} [args.generateUniqueId] - The random part of a generated build id
 * @param {(milliseconds: number) => Promise<void>} [args.wait]
 * @param {number} [args.buildWaitIntervalMs=1000] - The wait between two asks for the new build
 * @param {number} [args.buildWaitLimitMs=60000] - How long to keep asking
 * @param {function(string): void} [args.onProgress] - Receives one short line as each phase starts
 * @param {{write: function(string): *}} [args.stderr] - Receives what a git fetch prints
 * @returns {Promise<Readonly<DeployResult>>}
 * @throws {UsageError} A refusal, before any write; or a failed upload, which says what is live
 * @throws {DeployIncompleteError} Exit 24, when the code is live and its content is not
 */
export default async function runDeploy(args) {
    const {
        projectDirectory,
        environment: environmentName,
        buildId: givenBuildId = null,
        dryRun = false,
        force = false,
        forceReason,
        allowDowntime = false,
        tooling,
        config,
        secrets,
        secretsFilepaths = [],
        env,
        git,
        createCloudflareClient = (options) => new CloudflareAPIClient(options),
        createPublishingClient = (options) => new PublishingAPIClient(options),
        fileSystem = defaultFileSystem,
        bundleModules,
        now = () => new Date(),
        generateUniqueId = generateShortId,
        wait = delay,
        buildWaitIntervalMs = DEFAULT_BUILD_WAIT_INTERVAL_MS,
        buildWaitLimitMs = DEFAULT_BUILD_WAIT_LIMIT_MS,
        onProgress = () => {},
        stderr,
    } = args ?? {};

    assert(isNonEmptyString(projectDirectory), 'runDeploy() requires a project directory');
    assert(isObjectNotNull(tooling?.tooling), 'runDeploy() requires the project\'s tooling');
    assert(givenBuildId === null || isNonEmptyString(givenBuildId), 'runDeploy() buildId must be a non-empty string');
    assert(isBoolean(dryRun), 'runDeploy() dryRun must be a boolean');
    assert(isBoolean(force), 'runDeploy() force must be a boolean');
    assert(
        force ? isNonEmptyString(forceReason) : (forceReason === undefined || forceReason === null),
        'runDeploy() takes a forceReason with force, and only with force',
    );
    assert(isBoolean(allowDowntime), 'runDeploy() allowDowntime must be a boolean');
    assert(isFunction(onProgress), 'runDeploy() onProgress must be a function');
    assert(isFunction(wait), 'runDeploy() requires a wait function');
    assert(
        Number.isFinite(buildWaitIntervalMs) && buildWaitIntervalMs > 0 && Number.isFinite(buildWaitLimitMs),
        'runDeploy() requires the wait for a new build as milliseconds',
    );

    // 1. The options and the settings, with no git command and no request.
    const newBuildId = await chooseBuildId({ givenBuildId, tooling, now, generateUniqueId });

    const model = await readCloudflareEnvironment({
        projectDirectory,
        environment: environmentName,
        tooling,
        config,
        secrets,
        env,
        fileSystem,
    });

    const { environment, credentials } = model;
    const origin = requireOrigin(environment);
    const { deployKey, source: deployKeySource } = resolveDeployKey({ environment: environment.name, secrets, env });

    // 2. The commit: the repository, a clean tree, the content, the
    // commit's code, and the push.
    const prepared = await prepareCommit({ projectDirectory, tooling, environment, git, onProgress, stderr });

    // 3. The upload plan. The cheap refusals come before the bundle.
    const envars = await readEnvFile({ projectDirectory, environment: environment.name, fileSystem });

    readWorkerVersionSettings(model);
    buildWorkerBindings({ model, buildId: newBuildId, envars, secretNames: [] });

    // Written on a dry run too: it is what was bundled, and git ignores it.
    await writeGeneratedConfig({
        projectDirectory,
        environment: environment.name,
        cloudflareConfig: model.cloudflareConfig,
        fileSystem,
    });

    onProgress('Bundling the Worker.');

    const packaged = await packageWorkerModules({ projectDirectory, fileSystem, bundleModules });

    onProgress(`Bundled ${ countOf(packaged.modules.length, 'module') }.`);

    const cloudflare = createCloudflareClient({ accountId: credentials.accountId, apiToken: credentials.apiToken });

    // Where the credentials came from, for the guidance after Cloudflare
    // refuses the token. Never the token.
    const credentialSources = {
        secretsFilepaths,
        tokenSource: credentials.tokenSource,
        accountIdSource: credentials.accountIdSource,
    };

    try {
        return await deployPreparedCommit({
            credentialSources,
            projectDirectory,
            tooling,
            model,
            origin,
            deployKey,
            deployKeySource,
            prepared,
            envars,
            packaged,
            cloudflare,
            createPublishingClient,
            git,
            givenBuildId,
            newBuildId,
            dryRun,
            force,
            forceReason,
            allowDowntime,
            wait,
            buildWaitIntervalMs,
            buildWaitLimitMs,
            onProgress,
            stderr,
        });
    } catch (error) {
        throw toCloudflareAuthUsageError(error, credentialSources);
    }
}

// Steps 4 to 10: everything after the first request to Cloudflare.
async function deployPreparedCommit(args) {
    const {
        credentialSources,
        projectDirectory,
        tooling,
        model,
        origin,
        deployKey,
        deployKeySource,
        prepared,
        envars,
        packaged,
        cloudflare,
        createPublishingClient,
        git,
        givenBuildId,
        newBuildId,
        dryRun,
        force,
        forceReason,
        allowDowntime,
        wait,
        buildWaitIntervalMs,
        buildWaitLimitMs,
        onProgress,
        stderr,
    } = args;

    const { environment, workerName } = model;
    const { head, fingerprint } = prepared;
    const site = `the "${ environment.name }" environment at ${ origin }`;

    // 4. The Worker, and what it serves.
    onProgress(`Reading the ${ workerName } Worker from Cloudflare.`);

    const served = await readServedWorker({ client: cloudflare, workerName, allowDowntime });

    if (served.versionId === null) {
        throw new UsageError(
            `The "${ environment.name }" environment has no Worker on Cloudflare yet (${ workerName }). Create it, `
            + `with its secrets, with "kixx-dev cloudflare provision -e ${ environment.name }".`,
        );
    }

    // Only `allowDowntime` lets a rolled-back Worker this far.
    const newestVersionNotServed = served.newestVersionId !== served.versionId;

    if (newestVersionNotServed) {
        onProgress(
            `The ${ workerName } Worker serves version ${ served.versionId }, which is not its newest version `
            + `(${ served.newestVersionId }). --allow-downtime lets this deploy go on. An upload carries the secrets `
            + `of version ${ served.newestVersionId }, not those of the version being served, so a secret changed `
            + 'since the rollback takes effect with this deploy.',
        );
    }

    const secretNames = await compareSecrets({ tooling, model, served });

    const namespaces = await cloudflare.listDurableObjectNamespaces();
    const durableObjects = reportDurableObjects({ durableObjects: model.durableObjects, namespaces, workerName });

    const deletedDurableObjects = reportDeletedDurableObjects({
        deletedDurableObjects: model.deletedDurableObjects,
        namespaces,
        workerName,
    });

    // An entry may stay in the config for good, so leave out a class that is gone.
    const classesToDelete = deletedDurableObjects
        .filter(({ status }) => status === 'pending')
        .map(({ className }) => className);

    // Refuses a `.env` name, or a secret, that another binding has.
    const upload = buildWorkerUpload({
        model,
        buildId: newBuildId,
        commit: head,
        envars,
        packaged,
        secretNames: served.secretNames,
        classesToDelete,
    });

    // 5. The mode.
    const publishArgs = {
        projectDirectory,
        tooling,
        environment,
        git,
        prepared,
        dryRun,
        force,
        forceReason,
        deployKeySource,
        onProgress,
        stderr,
    };

    const plan = await chooseMode({
        ...publishArgs,
        site,
        served,
        workerName,
        givenBuildId,
        allowDowntime,
        newestVersionNotServed,
        createClient: () => createPublishingClient({ origin, deployKey }),
    });

    const { mode, window, client, connection, liveCommitCheck } = plan;
    const buildId = mode === 'content' ? served.buildId : newBuildId;
    const runningBuildUnreachable = window === 'recovery';

    const recovery = runningBuildUnreachable || newestVersionNotServed
        ? {
            runningBuildUnreachable,
            newestVersionNotServed,
            servedVersionId: served.versionId,
            newestVersionId: served.newestVersionId,
        }
        : null;

    const result = {
        environment: environment.name,
        origin,
        branch: environment.branch,
        worker: workerName,
        dryRun,
        mode,
        window,
        recovery,
        buildId,
        previousBuildId: served.buildId,
        sourceRevision: head,
        codeFingerprint: fingerprint,
        forced: liveCommitCheck?.forced ?? false,
        forceReason: liveCommitCheck?.forced ? forceReason : null,
        publish: null,
        upload: null,
        secrets: secretNames,
    };

    const finish = (publish, uploaded) => {
        if (publish) {
            result.publish = publish;
            result.forced = publish.forced;
            result.forceReason = publish.forceReason;
        }

        if (mode !== 'content') {
            result.upload = describeUpload({ upload, durableObjects, deletedDurableObjects, uploaded });
        }

        return deepFreeze(result);
    };

    const sendUpload = async () => {
        onProgress(`Uploading ${ countOf(upload.summary.moduleCount, 'module') } to the ${ workerName } Worker.`);

        try {
            await cloudflare.uploadScript(workerName, upload, { bindingsInherit: 'strict' });
        } catch (error) {
            throw describeUploadFailure(error, {
                mode,
                buildId,
                previousBuildId: served.buildId,
                environment,
                workerName,
                credentialSources,
            });
        }

        // The upload is done: a read Cloudflare fails must not fail it.
        const uploaded = await readDeploymentAfterWrite({ client: cloudflare, workerName });

        onProgress(uploaded.readBackFailed
            ? 'The code is uploaded. Cloudflare did not answer the read after it, so the new version\'s id is not known.'
            : `The code is uploaded as version ${ uploaded.versionId }.`);

        return uploaded;
    };

    // 6 to 8. The content checks, then, for `content`, the publish. A dry
    // run stops inside the publish step, before its first write.
    if (mode === 'content') {
        return finish(await publishPreparedCommit({ ...publishArgs, client, connection, buildId: null }));
    }

    // Said before the first write, while the run can still be stopped.
    if (classesToDelete.length > 0) {
        onProgress(
            `The upload ${ dryRun ? 'would' : 'will' } permanently delete the Durable Object `
            + `${ classesToDelete.length === 1 ? 'class' : 'classes' } ${ joinNames(classesToDelete) } of the ${ workerName } `
            + `Worker, and everything ${ classesToDelete.length === 1 ? 'it' : 'they' } stored: environments.${ environment.name }`
            + '.WORKER.deletedDurableObjects in cloudflare-config.jsonc says so. This can\'t be undone.',
        );
    }

    // 9. `code`: the content first, so the new build finds it.
    if (mode === 'code') {
        const publish = await publishPreparedCommit({ ...publishArgs, client, connection, buildId });

        return finish(publish, dryRun ? null : await sendUpload());
    }

    // 10. `code-first`: nothing can be asked of the running build.
    if (dryRun) {
        return finish(null, null);
    }

    const uploaded = await sendUpload();
    let stage = 'waiting';

    try {
        const newClient = createPublishingClient({ origin, deployKey });

        onProgress(`Waiting for build "${ buildId }" to answer at ${ origin }.`);

        await waitForBuild({
            client: newClient,
            buildId,
            origin,
            wait,
            intervalMs: buildWaitIntervalMs,
            limitMs: buildWaitLimitMs,
        });

        stage = 'publishing';

        const newConnection = await connectToSite({
            tooling,
            environment,
            client: newClient,
            deployKeySource,
            onProgress,
        });

        const publish = await publishPreparedCommit({
            ...publishArgs,
            client: newClient,
            connection: newConnection,
            buildId,
            liveCommitCheck,
        });

        return finish(publish, uploaded);
    } catch (cause) {
        throw new DeployIncompleteError(
            `The code of build "${ buildId }" is live on the ${ workerName } Worker, but its content is not `
            + `published, so pages answer 503. Run "kixx-dev deploy -e ${ environment.name }" again to finish. `
            + `What failed${ stage === 'waiting' ? ' while waiting for the new build' : ' while publishing' }: `
            + `${ readMessage(cause) }`,
            { cause, data: { buildId, versionId: uploaded.versionId, stage } },
        );
    }
}

// A given id and a generated one meet the same rule: the project's own.
async function chooseBuildId({ givenBuildId, tooling, now, generateUniqueId }) {
    if (givenBuildId !== null) {
        await checkBuildId({ buildId: givenBuildId, optionName: '--build-id', tooling });

        return givenBuildId;
    }

    const buildId = formatBuildId(now(), generateUniqueId());

    try {
        await checkBuildId({ buildId, optionName: 'generated build id', tooling });
    } catch (error) {
        if (!(error instanceof UsageError)) {
            throw error;
        }

        throw new UsageError(
            `kixx-dev generated the build id ${ JSON.stringify(buildId) }, and this project's Kixx does not accept `
            + 'it as a build id. Pass --build-id <id> to choose one.',
            { cause: error },
        );
    }

    return buildId;
}

// The Worker's secrets against the project's declared ones. A missing
// required secret is refused; an undeclared one is carried and reported.
async function compareSecrets({ tooling, model, served }) {
    const { secretsManifest, environment, workerName } = model;
    const { compareSecretNames } = await tooling.loadSecretNames();

    const { missing, extra } = compareSecretNames({
        manifest: {
            required: [ ...secretsManifest.required ],
            optional: [ ...secretsManifest.optional ],
            requiredOutsideDevelopment: [ ...secretsManifest.requiredOutsideDevelopment ],
        },
        liveNames: [ ...served.secretNames ],
        environment: environment.name,
    });

    if (missing.length > 0) {
        throw new UsageError(
            `The ${ workerName } Worker lacks ${ missing.length === 1 ? 'a secret' : 'secrets' } the app requires: `
            + `${ [ ...missing ].sort().join(', ') }. Set ${ missing.length === 1 ? 'it' : 'them' } with `
            + `"kixx-dev cloudflare provision -e ${ environment.name }", then run this again.`,
        );
    }

    return { inherited: [ ...served.secretNames ].sort(), extra: [ ...extra ].sort() };
}

/**
 * Step 5. Resolves the mode, and what the mode's steps need: the Publishing
 * API client and the connection for `content` and `code`, and for a
 * contract change the answer of the one check made against the old build.
 */
async function chooseMode(args) {
    const {
        projectDirectory,
        tooling,
        environment,
        git,
        prepared,
        force,
        deployKeySource,
        onProgress,
        stderr,
        site,
        served,
        workerName,
        givenBuildId,
        allowDowntime,
        newestVersionNotServed,
        createClient,
    } = args;

    const none = { client: null, connection: null, liveCommitCheck: null };

    // No Kixx build has been deployed: the placeholder answers every
    // request with 503, so the site is not asked.
    if (served.buildId === null) {
        onProgress(
            'This is the environment\'s first deploy. Pages answer 503 until the code is live and its content is '
            + 'published, usually a few seconds. The upload replaces the code the Worker has now.',
        );

        return { ...none, mode: 'code-first', window: 'first-deploy' };
    }

    const client = createClient();
    let connection;

    try {
        connection = await connectToSite({ tooling, environment, client, deployKeySource, onProgress });
    } catch (error) {
        if (!(error instanceof UnsupportedServerError)) {
            if (!(allowDowntime && isUnansweredRequest(error))) {
                throw describeRunningBuildFailure(error, site);
            }

            onProgress(
                `Build "${ served.buildId }" did not answer in ${ site }: ${ readMessage(error) }\n`
                + '--allow-downtime lets this deploy go on. The code is uploaded first, and pages answer 503, or '
                + 'keep failing, until the new build is live and its content is published. Whether the commit '
                + 'contains the commit the site is serving could not be checked'
                + `${ force ? ', and the override is recorded' : '' }.`,
            );

            return { ...none, mode: 'code-first', window: 'recovery', liveCommitCheck: { forced: force } };
        }

        onProgress(
            'The deployed app and this project don\'t agree on the Publishing API:\n'
            + `${ error.differences.map((difference) => `- ${ difference }`).join('\n') }\n`
            + 'So the content can only be published after the code is live, and pages answer 503 in between, '
            + 'usually for a few seconds.',
        );

        const liveCommitCheck = await checkAgainstOldBuild({
            projectDirectory,
            tooling,
            environment,
            git,
            prepared,
            force,
            onProgress,
            stderr,
            client,
            buildId: served.buildId,
        });

        return { ...none, mode: 'code-first', window: 'contract-change', liveCommitCheck };
    }

    // The content must go to the app this Worker runs, and to no other.
    if (connection.runningBuildId !== served.buildId) {
        throw new UsageError(
            `${ capitalize(site) } reports ${ describeBuild(connection.runningBuildId) }, and the ${ workerName } `
            + `Worker serves build "${ served.buildId }". Nothing was changed. If a deploy has just finished, wait a `
            + `few seconds and run this again. Otherwise check that app.environments.${ environment.name }.origin in `
            + '.kixx/config.json is the site origin of this Worker.',
        );
    }

    if (givenBuildId !== null && givenBuildId === connection.runningBuildId) {
        throw new UsageError(
            `Build "${ givenBuildId }" is already running in ${ site }. Leave --build-id out to publish content `
            + 'to it, or choose a new build id to deploy the code again.',
        );
    }

    const runningCode = connection.runningBuild?.code ?? null;

    if (givenBuildId === null && runningCode?.fingerprint === prepared.fingerprint) {
        // A rolled-back Worker stays rolled back, and refuses every secret
        // write, until an upload replaces its newest version.
        if (newestVersionNotServed) {
            onProgress(
                `This commit's code is the code build "${ served.buildId }" runs, but the code is uploaded anyway, `
                + `so the ${ workerName } Worker's newest version is the one it serves again: ${ CODE_DEPLOY_STEPS }`,
            );

            return { ...none, mode: 'code', window: null, client, connection };
        }

        onProgress(`This commit's code is the code build "${ served.buildId }" runs: publishing content only.`);

        return { ...none, mode: 'content', window: null, client, connection };
    }

    onProgress(describeCodeDeploy({ givenBuildId, connection, served }));

    return { ...none, mode: 'code', window: null, client, connection };
}

function describeCodeDeploy({ givenBuildId, connection, served }) {
    const next = CODE_DEPLOY_STEPS;

    if (givenBuildId !== null) {
        return `Deploying the code as build "${ givenBuildId }": ${ next }`;
    }

    if (connection.runningBuild === null) {
        return `Build "${ served.buildId }" is running with no content assigned: ${ next }`;
    }

    if (!connection.runningBuild.code) {
        return `Build "${ served.buildId }" has no code recorded: ${ next }`;
    }

    return `This commit's code differs from the code build "${ served.buildId }" runs: ${ next }`;
}

// A contract change: the "contains the live commit" check needs the old
// build's answer, and is made only when this client can read it.
async function checkAgainstOldBuild(args) {
    const { projectDirectory, tooling, environment, git, prepared, force, onProgress, stderr, client, buildId } = args;

    let pointer;

    try {
        pointer = await client.getBuild(buildId);
    } catch {
        pointer = undefined;
    }

    const liveSourceRevision = pointer === null ? null : pointer?.liveSourceRevision;
    const readable = liveSourceRevision === null
        || (isNonEmptyString(liveSourceRevision) && tooling.tooling.isValidGitObjectId(liveSourceRevision));

    if (!readable) {
        onProgress(
            'Could not check whether the commit contains the commit the site is serving: the deployed app did not '
            + `answer in a form this kixx-dev reads. Deploying anyway${ force ? ', and recording the override' : '' }.`,
        );

        return { forced: force };
    }

    const forced = await checkContainsLiveCommit({
        projectDirectory,
        tooling,
        environment,
        git,
        head: prepared.head,
        originUrl: prepared.originUrl,
        liveSourceRevision,
        runningBuildId: buildId,
        force,
        onProgress,
        stderr,
    });

    return { forced };
}

// The running build gave no usable answer: no answer at all, an overload,
// or a 5xx. Never a refused deploy key or another 4xx: the new build would
// refuse the same request, so uploading first would only take the site down.
// A 404 from discovery is also "unreachable", and means a wrong site origin.
function isUnansweredRequest(error) {
    if (error instanceof ServerUnreachableError) {
        return error.cause?.name === 'PublishingApiError' && error.cause.status === null;
    }

    return error instanceof ServerOverloadedError || isServerFailure(error);
}

function isServerFailure(error) {
    return error?.name === 'PublishingApiError' && Number.isInteger(error.status) && error.status >= 500;
}

// The Worker runs a Kixx build, and that build can't be asked. Nothing has
// been written. The note names --allow-downtime only where it would help.
function describeRunningBuildFailure(error, site) {
    if (error instanceof ServerUnreachableError || error instanceof ServerOverloadedError) {
        return extendRefusal(error, isUnansweredRequest(error) ? ROLLBACK_NOTE : NOTHING_CHANGED_NOTE);
    }

    if (isServerFailure(error)) {
        return new UsageError(
            `${ capitalize(site) } answered with HTTP status ${ error.status }. ${ ROLLBACK_NOTE }`,
            { cause: error },
        );
    }

    return error;
}

// Asks the site, with no retry and no memo, until the new build answers a
// few times in a row. This finds a moment when this client's requests reach
// the new code. It does not show that every location serves it.
//
// An answer counts only when the new build can also read its own record.
// Discovery touches no storage, and a first deploy creates the content
// store's Durable Object class, which may fail for some seconds.
async function waitForBuild({ client, buildId, origin, wait, intervalMs, limitMs }) {
    const maxAsks = Math.max(ANSWERS_IN_A_ROW, Math.floor(limitMs / intervalMs));
    let inARow = 0;
    let last = 'it never answered';

    for (let asked = 1; asked <= maxAsks; asked += 1) {
        let reading = false;

        try {
            // eslint-disable-next-line no-await-in-loop
            const capabilities = await client.discover({ fresh: true });

            if (capabilities?.runningBuildId === buildId) {
                // Null (never assigned) is an answer too: the read worked.
                reading = true;
                // eslint-disable-next-line no-await-in-loop
                await client.getBuild(buildId, { fresh: true });

                inARow += 1;

                if (inARow === ANSWERS_IN_A_ROW) {
                    return;
                }
            } else {
                inARow = 0;
                last = `its last answer reported ${ describeBuild(capabilities?.runningBuildId ?? null) }`;
            }
        } catch (error) {
            // The placeholder, or the build before it, may still answer.
            if (error?.name !== 'PublishingApiError') {
                throw error;
            }

            inARow = 0;

            if (reading) {
                last = error.status === null
                    ? 'it answered, and its last read of the build\'s record got no answer'
                    : `it answered, but its last read of the build's record was HTTP status ${ error.status }`;
            } else {
                last = error.status === null ? 'its last request got no answer' : `its last answer was HTTP status ${ error.status }`;
            }
        }

        if (asked < maxAsks) {
            // eslint-disable-next-line no-await-in-loop
            await wait(intervalMs);
        }
    }

    throw new UsageError(
        `The site at ${ origin } did not answer steadily as build "${ buildId }" within `
        + `${ Math.round((maxAsks * intervalMs) / 1000) } seconds: ${ last }.`,
    );
}

// The upload failed. Says what Cloudflare said, and what is live.
function describeUploadFailure(error, details) {
    const { mode, buildId, previousBuildId, environment, workerName, credentialSources } = details;

    const again = `Running "kixx-dev deploy -e ${ environment.name }" again is safe.`;

    const untouched = mode === 'code'
        ? `The content is staged under build "${ buildId }", the site still serves build "${ previousBuildId }", and `
            + `nothing live changed. ${ again }`
        : `Nothing was uploaded and nothing was published: the ${ workerName } Worker is as it was. ${ again }`;

    // The request got no answer, so nobody knows whether it was applied.
    if (error instanceof CloudflareUnreachableError) {
        return extendRefusal(
            error,
            'The upload got no answer, so the code may or may not be live. '
            + `${ mode === 'code' ? `The content is staged under build "${ buildId }". ` : '' }`
            + `Run "kixx-dev deploy -e ${ environment.name }" again: it reads what the Worker serves first.`,
        );
    }

    if (error?.name !== 'CloudflareApiError') {
        return extendRefusal(error, untouched);
    }

    // Cloudflare refused the token for this one request. The guidance says
    // what to fix; what is live comes first, because the content is staged.
    const guidance = describeCloudflareAuthFailure(error, credentialSources);

    if (guidance) {
        return new UsageError(`Cloudflare refused the upload. ${ untouched }\n\n${ guidance }`, { cause: error });
    }

    const said = quoteCloudflare(error);

    if (error.hasErrorCode(INHERIT_UNRESOLVED)) {
        return new UsageError(
            `Cloudflare refused the upload: a secret the ${ workerName } Worker had when kixx-dev read it can no `
            + `longer be carried over (${ said }). Someone changed the Worker's secrets while this command ran. `
            + untouched,
            { cause: error },
        );
    }

    if (error.hasErrorCode(EXPORTS_NOT_RECONCILED)) {
        return new UsageError(
            `Cloudflare refused the upload: the Durable Object classes this project declares can't be reconciled `
            + `with the ones the ${ workerName } Worker has (${ said }). A class that is no longer in your code, because `
            + 'you removed its plugin, stays on the Worker until you retire it: add its name to the list '
            + `environments.${ environment.name }.WORKER.deletedDurableObjects in cloudflare-config.jsonc, commit, and `
            + 'deploy again. That permanently deletes the class and everything it stored. Or add the plugin back to '
            + `keep them. kixx-dev can't rename a class. ${ untouched }`,
            { cause: error },
        );
    }

    if (error.hasErrorCode(SCRIPT_INVALID)) {
        return new UsageError(
            `Cloudflare refused the Worker's code (${ said }). The code failed Cloudflare's validation: it threw `
            + `while starting, or took too long to start. ${ untouched }`,
            { cause: error },
        );
    }

    return error;
}

// Cloudflare's own words. The upload sends no secret value, and the client
// keeps one out of its errors anyway.
function quoteCloudflare(error) {
    const details = error.errors
        .filter((detail) => isObjectNotNull(detail) && isNonEmptyString(detail.message))
        .map((detail) => `${ detail.code }: ${ detail.message }`);

    return details.length > 0 ? `Cloudflare error ${ details.join('; ') }` : `HTTP status ${ error.status }`;
}

function describeUpload({ upload, durableObjects, deletedDurableObjects, uploaded }) {
    const { summary } = upload;

    return {
        versionId: uploaded?.versionId ?? null,
        deployed: uploaded ? uploaded.deployed : false,
        readBackFailed: uploaded?.readBackFailed ?? false,
        moduleCount: summary.moduleCount,
        sizeBytes: summary.sizeBytes,
        compatibilityDate: summary.compatibilityDate,
        plainText: [ ...summary.plainTextNames ],
        durableObjects: durableObjects.map(({ className, bindingName, status }) => ({
            className,
            bindingName,
            status: status === 'pending' && uploaded ? 'created' : status,
        })),
        deletedDurableObjects: deletedDurableObjects.map(({ className, status }) => ({
            className,
            status: status === 'pending' && uploaded ? 'deleted' : status,
        })),
    };
}

function describeBuild(buildId) {
    return buildId === null ? 'no running build' : `build "${ buildId }"`;
}

function readMessage(error) {
    const message = isObjectNotNull(error) && isNonEmptyString(error.message) ? error.message : String(error);

    return message.length > MAX_CAUSE_LENGTH ? `${ message.slice(0, MAX_CAUSE_LENGTH) }...` : message;
}

function countOf(count, noun) {
    return `${ count } ${ noun }${ count === 1 ? '' : 's' }`;
}

function capitalize(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

function deepFreeze(value) {
    if (isObjectNotNull(value) && !Object.isFrozen(value)) {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
    }

    return value;
}

function delay(milliseconds) {
    return new Promise((resolve) => {
        setTimeout(resolve, milliseconds);
    });
}
