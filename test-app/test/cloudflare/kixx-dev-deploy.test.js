/**
 * Cloudflare only, and the operator's to run. The real `kixx-dev`, run as a
 * child process the way a developer runs it, deploys a throwaway environment
 * of a copy of the built test app to a real Cloudflare account: a first
 * deploy, an image uploaded and served as media, a code deploy while a client
 * polls the site and must never see a 5xx, a content-only deploy, the
 * refusals, a deploy key rotation, and a deploy that retires two Durable
 * Object classes. Then this file deletes everything the run made for itself.
 *
 * It needs these variables, and fails at once naming them when one is
 * missing:
 *
 *     INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN    a token with the permissions
 *                                               usage-docs/kixx-dev/cloudflare.md lists
 *     INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID   the account
 *
 * Every resource it makes is named with the run id, and it touches no
 * other: the Worker `kixx-test-app-it-<run id>`, its two KV namespaces,
 * `kixx-test-app-it-<run id>-key-value-store` and `-content-store`, its D1
 * database, `kixx-test-app-it-<run id>-document-store`, and its R2 bucket,
 * `kixx-test-app-it-<run id>-files`. A run that is killed leaves them: delete
 * them in the dashboard.
 *
 * The one exception is the media bucket, `kixx-test-app-media`, which every
 * environment of the test app shares. The run may create it, and uploads two
 * fixture images to it, the same on every run. Never delete it. Nothing here
 * writes to the run's own bucket: a bucket that holds an object can't be
 * deleted.
 *
 * The project is a copy of the built test app, made a git repository whose
 * only remote is a bare repository in a temporary directory.
 *
 * The steps run in order and each needs what the one before left. Every
 * block gets 10 seconds, and a deploy can take longer. So a deploy spans
 * steps: one starts it, the next ones wait for it up to 8 seconds each, and
 * a last one requires that it has ended and checks what it reported. The
 * client that polls the site runs across those steps. After a deploy that
 * uploaded code, the steps wait until the site reports the new build
 * steadily before the next deploy starts: `deploy` refuses while the site
 * reports another build than the Worker serves.
 *
 * What it does not cover, and why:
 *
 * - Exit 17 and `--force --reason`: the local publish test covers them
 *   against a server (test/local/kixx-dev-publish.test.js), and `deploy`
 *   shares that code.
 * - Exit 24 and Cloudflare's upload refusals: they need a broken platform
 *   state. The devkit's unit tests cover them against the fake account.
 * - A deploy that changes the Publishing API protocol: no second protocol
 *   exists.
 *
 * The token, the deploy keys, and the secret value are secrets. The token
 * reaches `kixx-dev` in its environment only, the deploy keys stay in the
 * copy's git-ignored `.kixx/secrets.json`, and the value in a git-ignored
 * file. None is printed or put in an assertion message. The account id
 * isn't a secret, but it isn't printed either.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assert, assertEqual, assertMatches } from 'kixx-assert';
import { getRuntimeCommand } from '../../lib/server-process.js';
import { describeOnTarget } from '../test-helpers/target.js';
import { runCommand } from '../test-helpers/run-command.js';
import { createCloudflareApi } from '../test-helpers/cloudflare-api.js';
import { MEDIA_IMAGES, getMediaPath, isSameBytes } from '../test-helpers/media-fixtures.js';
import { describeFailures, startBuildPoller, summarizePoll } from '../test-helpers/build-poller.js';
import {
    copyBuild,
    createServerEnvironment,
    makeTemporaryDirectory,
    removeDirectory,
    report,
} from '../test-helpers/local-server.js';
import { parseJsonc } from '../../../kixx/config/parse-jsonc.js';
import {
    SHARED_MEDIA_BUCKET_NAME,
    createKixxDevEnvironment,
    createKixxDevSession,
    createRunId,
    createSentinel,
    dataOf,
    deleteRunResources,
    nameRunResources,
    readCloudflareCredentials,
    refusalOf,
} from '../test-helpers/kixx-dev-session.js';


const KIXX_DEV = fileURLToPath(new URL('../../../devkit/kixx-dev.js', import.meta.url));

const TITLE = 'cloudflare: kixx-dev deploy';

const API = '/publishing-api/v1';
const MEDIA_API = '/admin-api/v1/media';
const ENVIRONMENT_PATH = '/integration-probe/environment';

// A run that asks Cloudflare gets most of a block's 10 seconds. Git gets
// less: several git commands and a short run share a block.
const CLOUDFLARE_TIMEOUT_MS = 9000;
const GIT_TIMEOUT_MS = 3000;

// How long one step waits for a deploy or for the poller.
const WAIT_STEP_MS = 8000;

// How long one step keeps asking the site. A last request may start at the
// end of the wait and take its whole timeout, and the block must still end
// inside its 10 seconds.
const SITE_WAIT_MS = 7000;
const SITE_REQUEST_TIMEOUT_MS = 2000;

// An upload is a read and a write of R2, and `kixx-dev media upload` starts a
// process too. Each shares its block with one request for the image.
const UPLOAD_TIMEOUT_MS = 6000;

// How many steps wait for a run that bundles the Worker: a deploy (about 96
// seconds; the run itself is killed at 120), and a dry run or a refusal
// that comes after the bundle (about 32).
const DEPLOY_WAIT_STEPS = 12;
const CHECK_WAIT_STEPS = 4;

// The poller asks for the page and for discovery about this often.
const POLL_INTERVAL_MS = 250;

// After a code deploy the new build must answer discovery this many times
// in a row, within this many steps of WAIT_STEP_MS.
const NEW_BUILD_ANSWERS = 10;
const NEW_BUILD_WAIT_STEPS = 4;

// Before the next deploy starts, the site must report the build this many
// times in a row. A new Worker version takes a while to reach every
// location: the poll measured both builds answering for 0.4 to 18.8 seconds
// across runs on 2026-12-14. So the wait (also for a rotated key's version)
// is longer than that.
const STEADY_ANSWERS = 5;
const STEADY_WAIT_STEPS = 5;

// The new key's kixx-dev tries, and the pause between two. Each refused try
// counts against the Worker's limit of 20 in 15 minutes, so the worst case
// stays near 10.
const NEW_KEY_WAIT_STEPS = 5;
const NEW_KEY_RETRY_MS = 3000;

// A content-only deploy gives the running build a new Release, and an
// isolate that read the build just before keeps its old Release for up to
// CONTENT_STORE.indexCacheTtlSeconds (10 by default; see
// usage-docs/kixx-app/configuration.md). So the edit is waited for longer
// than that, over several steps.
const EDIT_WAIT_STEPS = 3;

// Every resource the run makes is named with its id.
const RUN_ID = createRunId();

const {
    environment: ENVIRONMENT,
    worker: WORKER,
    namespaceTitles: NAMESPACE_TITLES,
    databaseName: DATABASE_NAME,
    bucketNames: BUCKET_NAMES,
} = nameRunResources(RUN_ID);

const REQUIRED_SECRET = 'INTEGRATION_TEST_DEPLOY_SECRET';

// The admin plugin requires it, so the Worker has it from the start.
const CSRF_SECRET = 'CSRF_TOKEN_SIGNING_SECRET';

const DURABLE_OBJECT_CLASSES = 'ContentAddressableIndexStore,IntegrationProbeSqlStore,JobQueueStore';

// The plugins the last deploy goes without, in the order their dependencies
// allow, each with the class it declares.
const RETIRED_PLUGINS = Object.freeze({
    'integration-probe': 'IntegrationProbeSqlStore',
    'job-queue': 'JobQueueStore',
});
const RETIRED_CLASSES = Object.values(RETIRED_PLUGINS).sort().join(',');
const REMAINING_CLASSES = 'ContentAddressableIndexStore';

// Whether Cloudflare's list shows a deletion at once isn't documented.
const RETIRED_WAIT_STEPS = 3;

const DEPLOY_KEY_PATTERN = /^kxdk_[0-9a-f]{64}$/;

// What the edited about page shows.
const EDIT_MARKER = `edited-${ RUN_ID }`;

const RUNTIME = process.versions.deno ? `Deno ${ process.versions.deno }` : `Node.js ${ process.versions.node }`;


describeOnTarget([ 'cloudflare' ], TITLE, ({ after, it }) => {
    // The steps, the `kixx-dev` runs, and what no output may show.
    const session = createKixxDevSession({
        title: TITLE,
        runId: RUN_ID,
        runtimeName: RUNTIME,
        runtime: getRuntimeCommand(process),
        kixxDevFile: KIXX_DEV,
        runCommand,
        spawn,
        kill: (pid, signal) => process.kill(pid, signal),
        report,
    });

    const { kixxDev, assertShowsNothingHidden, redact, say } = session;
    const step = (name, fn) => session.step(it, name, fn);

    const secretValue = createSentinel();

    session.hideSecret('the required secret\'s value', secretValue);

    const csrfValue = createSentinel();

    session.hideSecret('the CSRF signing secret\'s value', csrfValue);

    let credentials = null;
    let api = null;

    let gitDirectory = null;
    let projectDirectory = null;
    let gitEnvironment = null;

    let poller = null;

    // Set once a provision run has started: from then on the clean-up has
    // something to look for.
    let provisionStarted = false;

    // What each step learned that a later one checks: the site origin, the
    // deploy key (never printed), the build ids, and the Worker's versions.
    const facts = {};

    // The three that follow run after the last step, also when a step
    // failed, each with 10 seconds of its own. Nothing is left running.
    after(async () => {
        await poller?.stop();
        await session.stopLongRuns();
    });

    // It deletes only what is named with the run id.
    after(async () => {
        if (provisionStarted) {
            await cleanUp();
        }
    });

    after(async () => {
        if (projectDirectory) {
            await removeDirectory(projectDirectory);
        }

        if (gitDirectory) {
            await removeDirectory(gitDirectory);
        }
    });

    // 1. The project.

    step('the credentials are set, and a copy of the test app is a git repository with a bare origin', async () => {
        credentials = readCloudflareCredentials(process.env);
        session.hideSecret('the API token', credentials.apiToken);
        session.hideValue(credentials.accountId);

        api = createCloudflareApi(credentials);

        gitDirectory = await makeTemporaryDirectory('git');
        projectDirectory = await copyBuild();
        gitEnvironment = await createGitEnvironment(gitDirectory);

        session.useProject(projectDirectory, createKixxDevEnvironment(gitEnvironment, credentials));

        const remote = path.join(gitDirectory, 'origin.git');

        await git([ 'init', '--quiet', '--bare', '--initial-branch=main', remote ], gitDirectory);
        await git([ 'init', '--quiet', '--initial-branch=main' ]);
        await git([ 'add', '-A' ]);
        await git([ 'commit', '--quiet', '-m', 'Add the test app' ]);
        await git([ 'remote', 'add', 'origin', remote ]);
        await git([ 'push', '--quiet', '-u', 'origin', 'main' ]);
    });

    step('env create sets up the environment, and the developer commits and pushes it', async () => {
        const created = dataOf(await kixxDev([ 'env', 'create', ENVIRONMENT, '--branch', 'main' ]));

        assertEqual(ENVIRONMENT, created.name);
        assertEqual('main', created.branch);

        // PLUG-3: the copy installs doc-store, so env create names its
        // database. The binding name is the manifest's default, and
        // provision records the id.
        const configFile = path.join(projectDirectory, 'cloudflare-config.jsonc');
        const block = parseJsonc(await fsp.readFile(configFile, 'utf8')).environments?.[ENVIRONMENT];

        assertEqual(JSON.stringify({ databaseName: DATABASE_NAME }), JSON.stringify(block?.DOCUMENT_STORE));

        // And object-store: the environment's own bucket, and the shared one.
        assertEqual(
            JSON.stringify({ buckets: { files: { bucketName: BUCKET_NAMES[0] }, media: { bucketName: SHARED_MEDIA_BUCKET_NAME } } }),
            JSON.stringify(block?.OBJECT_STORE),
        );

        await commitAll('Set up the environment');
        await push();
    });

    // 2. Provisioning: the Worker holds the placeholder.

    step('provision creates the Worker with the placeholder, makes a deploy key, and records the site origin', async () => {
        await fsp.writeFile(path.join(projectDirectory, `.env.${ ENVIRONMENT }.secrets`), `${ CSRF_SECRET }=${ csrfValue }\n`, { mode: 0o600 });

        provisionStarted = true;

        const run = await kixxDev([ 'cloudflare', 'provision', '-e', ENVIRONMENT ], { timeout: CLOUDFLARE_TIMEOUT_MS });

        // Read first, so a failure below can't print it.
        hideDeployKey('the deploy key', await readDeployKey());

        const data = dataOf(run);

        assertShowsNothingHidden(run);

        assertEqual(`${ WORKER } created`, `${ data.worker?.name } ${ data.worker?.action }`);
        assertEqual(DURABLE_OBJECT_CLASSES, classNamesOf(data.durableObjects));
        assert(data.durableObjects.every(({ status }) => status === 'pending'), 'a Durable Object class is not pending');
        assertEqual(`${ DATABASE_NAME } created`, (data.d1Databases ?? []).map(({ databaseName, action }) => `${ databaseName } ${ action }`).join(', '));

        const bucketActions = Object.fromEntries((data.r2Buckets ?? []).map(({ bucketName, action }) => [ bucketName, action ]));

        assertEqual([ ...BUCKET_NAMES, SHARED_MEDIA_BUCKET_NAME ].sort().join(','), Object.keys(bucketActions).sort().join(','));
        assertEqual('created', bucketActions[BUCKET_NAMES[0]]);
        assert(
            [ 'created', 'verified' ].includes(bucketActions[SHARED_MEDIA_BUCKET_NAME]),
            `the shared media bucket was ${ bucketActions[SHARED_MEDIA_BUCKET_NAME] }`,
        );

        assertEqual('set', data.secrets?.deployKeyHash);
        assertEqual('generated', data.secrets?.deployKeySource);
        assertEqual(CSRF_SECRET, data.secrets.set.map(({ name }) => name).join(','));
        assertMatches(new RegExp(`^https://${ WORKER }\\.[a-z0-9-]+\\.workers\\.dev$`), data.workersDev?.url);

        facts.origin = data.workersDev.url;
        facts.deployKey = await readDeployKey();

        assert(DEPLOY_KEY_PATTERN.test(facts.deployKey ?? ''), '.kixx/secrets.json holds no deploy key for the environment');
        assertEqual(facts.origin, (await readJson('.kixx/config.json'))?.app?.environments?.[ENVIRONMENT]?.origin);

    });

    step('the developer commits and pushes what provisioning recorded, and the Worker has the placeholder\'s version', async () => {
        // The namespace and database ids and the site origin are in tracked files.
        await commitAll('Record what provisioning made');
        await push();

        facts.placeholderVersion = await api.getLatestVersionId(WORKER);

        assert(facts.placeholderVersion !== null, `the Worker ${ WORKER } has no version`);
    });

    // 3. A dry run of the first deploy.

    longRun('the dry run of the first deploy', {
        waits: CHECK_WAIT_STEPS,
        args: () => [ 'deploy', '-e', ENVIRONMENT, '--dry-run' ],
        async check(run) {
            const data = dataOf(run);

            assertShowsNothingHidden(run);

            assertEqual(true, data.dryRun);
            assertEqual('code-first first-deploy', `${ data.mode } ${ data.window }`);
            assertEqual(null, data.previousBuildId);
            assertEqual(null, data.publish);
            assertEqual(null, data.upload?.versionId);
            assertEqual(false, data.upload?.deployed);
            assertEqual(DURABLE_OBJECT_CLASSES, classNamesOf(data.upload.durableObjects));
            assert(data.upload.durableObjects.every(({ status }) => status === 'pending'), 'a Durable Object class is not pending');

            // Nothing was written.
            assertEqual(facts.placeholderVersion, await api.getLatestVersionId(WORKER), 'the Worker\'s newest version');
            assertEqual('', await git([ 'status', '--porcelain' ]), 'the working tree after the dry run');

            // The placeholder answers every route with 503. A workers.dev
            // address can take a while to answer at all, and no answer
            // proves nothing either way. Until it reaches the Worker,
            // Cloudflare itself answers 404: the placeholder never does.
            const page = await getPage('/');

            if (page.status === null) {
                say('the placeholder did not answer yet at the workers.dev address');
            } else if (page.status === 404) {
                const start = page.text.replace(/\s+/g, ' ').trim().slice(0, 200);
                say(`the workers.dev address does not reach the Worker yet: Cloudflare answered 404 (${ start })`);
            } else {
                assertEqual(503, page.status, 'the placeholder\'s answer for /');
            }
        },
    });

    // 4. The first deploy: the code goes first.

    longRun('the first deploy', {
        waits: DEPLOY_WAIT_STEPS,
        args: () => [ 'deploy', '-e', ENVIRONMENT ],
        async check(run) {
            const data = dataOf(run);

            assertShowsNothingHidden(run);

            assertEqual(false, data.dryRun);
            assertEqual('code-first first-deploy', `${ data.mode } ${ data.window }`);
            assertEqual(`${ ENVIRONMENT } ${ WORKER } main ${ facts.origin }`, [ data.environment, data.worker, data.branch, data.origin ].join(' '));
            assertEqual(null, data.previousBuildId);
            assertEqual(await git([ 'rev-parse', 'HEAD' ]), data.sourceRevision);
            assertEqual(false, data.forced);
            assertEqual(DURABLE_OBJECT_CLASSES, classNamesOf(data.upload?.durableObjects));
            assert(data.upload.durableObjects.every(({ status }) => status === 'created'), 'a Durable Object class was not created');
            assert(data.secrets?.inherited.includes('DEPLOY_KEY_HASH'), 'DEPLOY_KEY_HASH was not carried over');
            assert(typeof data.publish?.releaseId === 'string', 'the deploy reports no Release');

            facts.firstBuild = data.buildId;
            facts.uploadedVersion = data.upload.versionId;

            say(`the first deploy: read-back failed = ${ data.upload.readBackFailed }, deployed = ${ JSON.stringify(data.upload.deployed) }`);
        },
    });

    step('after the first deploy the site serves its pages from the new build, and the Worker keeps its secret', async () => {
        assert(await waitFor(async () => (await getPage('/')).status === 200, 4000), 'GET / did not answer 200 after the first deploy');
        assertEqual(facts.firstBuild, await readRunningBuildId(), 'the build discovery reports');

        const version = await api.getLatestVersionId(WORKER);

        assert(version !== facts.placeholderVersion, 'the Worker\'s newest version is still the placeholder\'s');

        if (facts.uploadedVersion !== null) {
            assertEqual(facts.uploadedVersion, version, 'the Worker\'s newest version');
        }

        assert((await api.listSecretNames(WORKER)).includes('DEPLOY_KEY_HASH'), 'the Worker lost DEPLOY_KEY_HASH');

        // The plugin's route: its Durable Object class is bound, and the
        // Worker's environment holds the build and the environment's name.
        const probe = await fetchWithKey(ENVIRONMENT_PATH, facts.deployKey);

        assertEqual(200, probe.status, `GET ${ ENVIRONMENT_PATH }`);
        assertEqual(`cloudflare ${ ENVIRONMENT } ${ facts.firstBuild }`, [ probe.body?.target, probe.body?.environment, probe.body?.buildId ].join(' '));
    });

    waitForSteadyBuild('the first build', () => facts.firstBuild);

    // The two bindings: the Worker can use only a bucket the deploy bound.
    // The image is a fixture, so the shared bucket holds the same object
    // after every run.
    step('the Worker stores an image in the media bucket and serves it (CF-2, DATA-3)', async () => {
        const [ image ] = MEDIA_IMAGES;
        const pathname = await getMediaPath(image);

        const uploaded = await fetchWithKey(MEDIA_API, facts.deployKey, {
            method: 'POST',
            body: image.bytes,
            timeoutMs: UPLOAD_TIMEOUT_MS,
        });

        assert([ 200, 201 ].includes(uploaded.status), `POST ${ MEDIA_API } answered ${ uploaded.status }`);
        assertEqual(pathname, uploaded.body?.data?.attributes?.path);

        await assertServesImage(pathname, image);
    });

    step('kixx-dev media upload sends an image to the site (CLI-5)', async () => {
        const image = MEDIA_IMAGES[1];
        const pathname = await getMediaPath(image);

        // Outside the project, whose working tree must stay clean.
        const file = path.join(gitDirectory, image.name);

        await fsp.writeFile(file, image.bytes);

        const run = await kixxDev([ 'media', 'upload', '-e', ENVIRONMENT, '--file', file ], { timeout: UPLOAD_TIMEOUT_MS });
        const data = dataOf(run);

        assertShowsNothingHidden(run);

        assertEqual(`${ ENVIRONMENT } ${ facts.origin }`, `${ data.environment } ${ data.origin }`);
        assertEqual(`${ file } ${ pathname }`, data.uploaded.map((uploaded) => `${ uploaded.file } ${ uploaded.path }`).join(', '));

        await assertServesImage(pathname, image);
    });

    // 5. A code deploy, while a client polls the site.

    step('a client starts polling the page and discovery, and sees the first build', async () => {
        poller = startBuildPoller({
            fetch: (...args) => fetch(...args),
            pageUrl: `${ facts.origin }/`,
            discoveryUrl: `${ facts.origin }${ API }/`,
            deployKey: facts.deployKey,
            intervalMs: POLL_INTERVAL_MS,
        });

        assert(await poller.waitForBuild(facts.firstBuild, 3, WAIT_STEP_MS), 'the poller did not see the first build three times in a row');
    });

    longRun('the code deploy', {
        waits: DEPLOY_WAIT_STEPS,
        async prepare() {
            await appendToFile('virtual-hosts.js', `\n// A code change made by the integration suite: ${ RUN_ID }\n`);
            await commitAll('Change the code');
            await push();

            facts.codeDeployStartedAt = Date.now();
        },
        args: () => [ 'deploy', '-e', ENVIRONMENT ],
        async check(run) {
            const data = dataOf(run);

            assertShowsNothingHidden(run);

            assertEqual('code null', `${ data.mode } ${ data.window }`);
            assertEqual(facts.firstBuild, data.previousBuildId);
            assert(data.buildId !== facts.firstBuild, 'the code deploy reports the first build\'s id');
            assert(data.upload.durableObjects.every(({ status }) => status === 'present'), 'a Durable Object class is not present');
            assert(data.secrets.inherited.includes('DEPLOY_KEY_HASH'), 'DEPLOY_KEY_HASH was not carried over');

            facts.secondBuild = data.buildId;
        },
    });

    async function pollForTheSecondBuild() {
        facts.newBuildSteady ||= await poller.waitForBuild(facts.secondBuild, NEW_BUILD_ANSWERS, WAIT_STEP_MS);
    }

    for (let wait = 1; wait <= NEW_BUILD_WAIT_STEPS; wait += 1) {
        step(
            `the polling goes on until the new build has answered ${ NEW_BUILD_ANSWERS } times in a row (wait ${ wait } of ${ NEW_BUILD_WAIT_STEPS })`,
            pollForTheSecondBuild,
        );
    }

    step('no answer in the whole poll was a 5xx, and the site went from the first build to the second', async () => {
        const samples = await poller.stop();

        poller = null;

        const summary = summarizePoll(samples, {
            oldBuildId: facts.firstBuild,
            newBuildId: facts.secondBuild,
            since: facts.codeDeployStartedAt,
        });

        // The measured propagation overlap: how long both builds answered.
        say(
            `on ${ RUNTIME }: the poll made ${ summary.total } requests; ${ summary.failures.length } answered 5xx; `
            + `${ summary.unanswered } got no answer; both builds answered for ${ summary.overlapMs } ms `
            + '(from the first answer of the new build to the last answer of the old one)',
        );

        assertEqual(
            0,
            summary.failures.length,
            `answers with a 5xx status, with their time from the start of the deploy: ${ describeFailures(summary) }`,
        );
        assert(summary.sawOld, 'the poll never saw the first build');
        assert(summary.sawNew, 'the poll never saw the second build');
        assert(summary.oldBeforeNew, 'the poll saw the second build before the first');
        assertEqual(0, summary.otherBuilds, 'discovery answers that named neither build');
        assert(facts.newBuildSteady, `the second build did not answer ${ NEW_BUILD_ANSWERS } times in a row within the wait`);

        facts.secondVersion = await api.getLatestVersionId(WORKER);

        assert(facts.secondVersion !== facts.uploadedVersion, 'the code deploy made no new version');
    });

    // 6. A content-only deploy.

    longRun('the content-only deploy', {
        waits: DEPLOY_WAIT_STEPS,
        async prepare() {
            await appendToFile('pages/about/page.html', `<p>${ EDIT_MARKER }</p>\n`);
            await commitAll('Edit the about page');
            await push();
        },
        args: () => [ 'deploy', '-e', ENVIRONMENT ],
        async check(run) {
            const data = dataOf(run);

            assertShowsNothingHidden(run);

            assertEqual('content null', `${ data.mode } ${ data.window }`);
            assertEqual(null, data.upload);
            assertEqual(facts.secondBuild, data.buildId);
            assertEqual(await git([ 'rev-parse', 'HEAD' ]), data.sourceRevision);

            // No upload: the Worker serves the version it served.
            assertEqual(facts.secondVersion, await api.getLatestVersionId(WORKER), 'the Worker\'s newest version');
        },
    });

    let editShown = false;

    async function waitForTheEdit() {
        editShown ||= await waitFor(async () => (await getPage('/about')).text.includes(EDIT_MARKER), SITE_WAIT_MS);
    }

    for (let wait = 1; wait <= EDIT_WAIT_STEPS; wait += 1) {
        step(`the page shows the edit (wait ${ wait } of ${ EDIT_WAIT_STEPS })`, waitForTheEdit);
    }

    step('the page shows the edit', async () => {
        assert(editShown, `GET /about does not show the edit within ${ EDIT_WAIT_STEPS } waits`);
    });

    // 7. The refusals. Each leaves the Worker's newest version as it was.

    step('a dirty working tree is refused (exit 15)', async () => {
        const untracked = path.join(projectDirectory, 'pages', `untracked-${ RUN_ID }.html`);

        await fsp.writeFile(untracked, '<p>untracked</p>\n');

        try {
            refusalOf(await kixxDev([ 'deploy', '-e', ENVIRONMENT ], { timeout: CLOUDFLARE_TIMEOUT_MS }), 15, 'WorkingTreeDirty');
        } finally {
            await fsp.rm(untracked, { force: true });
        }

        assertEqual(facts.secondVersion, await api.getLatestVersionId(WORKER), 'the Worker\'s newest version');
    });

    step('a commit that is not pushed is refused (exit 16)', async () => {
        await appendToFile('pages/about/page.html', '<p>not pushed</p>\n');
        await commitAll('A commit that is never pushed');

        try {
            refusalOf(await kixxDev([ 'deploy', '-e', ENVIRONMENT ], { timeout: CLOUDFLARE_TIMEOUT_MS }), 16, 'CommitNotPushed');
        } finally {
            await git([ 'reset', '--quiet', '--hard', 'origin/main' ]);
        }

        assertEqual(facts.secondVersion, await api.getLatestVersionId(WORKER), 'the Worker\'s newest version');
    });

    longRun('a deploy under the running build\'s id', {
        waits: CHECK_WAIT_STEPS,
        args: () => [ 'deploy', '-e', ENVIRONMENT, '--build-id', facts.secondBuild ],
        async check(run) {
            const refused = refusalOf(run, 2, 'UsageError');

            assertShowsNothingHidden(run);
            assertMatches('--build-id', refused.error.message);
            assertEqual(facts.secondVersion, await api.getLatestVersionId(WORKER), 'the Worker\'s newest version');
        },
    });

    longRun('a deploy of a commit that declares a secret the Worker lacks', {
        waits: CHECK_WAIT_STEPS,
        async prepare() {
            await declareSecret({ name: REQUIRED_SECRET, description: 'A secret the integration suite deploys with.', required: 'outsideDevelopment' });

            dataOf(await kixxDev([ 'generate' ]));

            await commitAll('Declare a required secret');
            await push();
        },
        args: () => [ 'deploy', '-e', ENVIRONMENT ],
        async check(run) {
            const refused = refusalOf(run, 2, 'UsageError');

            assertShowsNothingHidden(run);
            assertMatches(REQUIRED_SECRET, refused.error.message);
            assertMatches(`kixx-dev cloudflare provision -e ${ ENVIRONMENT }`, refused.error.message);
            assertEqual(facts.secondVersion, await api.getLatestVersionId(WORKER), 'the Worker\'s newest version');
        },
    });

    step('provision sets the secret from the secrets file, and Cloudflare serves that version', async () => {
        await fsp.writeFile(path.join(projectDirectory, `.env.${ ENVIRONMENT }.secrets`), `${ REQUIRED_SECRET }=${ secretValue }\n`, { mode: 0o600 });

        const run = await kixxDev([ 'cloudflare', 'provision', '-e', ENVIRONMENT ], { timeout: CLOUDFLARE_TIMEOUT_MS });
        const data = dataOf(run);

        assertShowsNothingHidden(run);

        assertEqual(REQUIRED_SECRET, data.secrets.set.map(({ name }) => name).join(','));

        say(`provision's secret write: deployed = ${ JSON.stringify(data.secrets.deployed) }`);

        // A version that is not served would make the next deploy exit 22.
        assert(data.secrets.deployed !== false, 'Cloudflare did not put the secret\'s version live, so the next deploy would be refused with exit 22');
        assertEqual('', await git([ 'status', '--porcelain' ]), 'the working tree after provision');
    });

    longRun('the deploy of that commit, now the Worker has the secret', {
        waits: DEPLOY_WAIT_STEPS,
        args: () => [ 'deploy', '-e', ENVIRONMENT ],
        async check(run) {
            const data = dataOf(run);

            assertShowsNothingHidden(run);

            assertEqual('code null', `${ data.mode } ${ data.window }`);
            assertEqual(facts.secondBuild, data.previousBuildId);
            assert(data.secrets.inherited.includes(REQUIRED_SECRET), `${ REQUIRED_SECRET } was not carried over`);
            assert(data.secrets.inherited.includes('DEPLOY_KEY_HASH'), 'DEPLOY_KEY_HASH was not carried over');
            assertEqual(0, data.secrets.extra.length, 'secrets the project does not declare');

            facts.thirdBuild = data.buildId;

            const names = await api.listSecretNames(WORKER);

            assert([ REQUIRED_SECRET, CSRF_SECRET, 'DEPLOY_KEY_HASH' ].every((name) => names.includes(name)), `the Worker has ${ names.join(', ') }`);
        },
    });

    waitForSteadyBuild('the third build', () => facts.thirdBuild);

    // 8. The deploy key is rotated.

    step('deploy-key rotate saves a new key and sets its hash on the Worker', async () => {
        const before = await api.getLatestVersionId(WORKER);

        const run = await kixxDev([ 'deploy-key', 'rotate', '-e', ENVIRONMENT ], { timeout: CLOUDFLARE_TIMEOUT_MS });

        // Read first, so a failure below can't print it.
        const newKey = await readDeployKey();

        hideDeployKey('the new deploy key', newKey);

        const data = dataOf(run);

        assertShowsNothingHidden(run);

        assertEqual(`${ ENVIRONMENT } ${ WORKER } replaced`, [ data.environment, data.worker, data.action ].join(' '));
        assertEqual('.kixx/secrets.json', data.savedTo);
        assertEqual(false, data.environmentVariableSet);
        assertEqual(true, data.deployed, 'whether Cloudflare serves the version with the new hash');

        assert(DEPLOY_KEY_PATTERN.test(newKey ?? ''), '.kixx/secrets.json holds no deploy key after the rotation');
        assert(await digest(newKey) !== await digest(facts.deployKey), 'the deploy key in .kixx/secrets.json did not change');
        assert(await api.getLatestVersionId(WORKER) !== before, 'the rotation made no new version');
        assertEqual('', await git([ 'status', '--porcelain' ]), 'the working tree after the rotation');

        facts.oldDeployKey = facts.deployKey;
        facts.deployKey = newKey;
    });

    // Cloudflare takes a few seconds to serve the new version everywhere.
    // The requests are few and far apart: each refused one counts against
    // the rate limit of this run's own Worker.
    async function waitForTheOldKeyToBeRefused() {
        facts.oldKeyRefused ||= await waitFor(
            async () => (await fetchWithKey(ENVIRONMENT_PATH, facts.oldDeployKey)).status === 401,
            SITE_WAIT_MS,
            2000,
        );
    }

    for (let wait = 1; wait <= STEADY_WAIT_STEPS; wait += 1) {
        step(`the old key stops working (wait ${ wait } of ${ STEADY_WAIT_STEPS })`, waitForTheOldKeyToBeRefused);
    }

    // One refusal of the old key shows one location serves the new version,
    // not every one. This process's requests share one connection, so many
    // answers in a row from it still show only one location: each kixx-dev
    // run makes its own. So the check is kixx-dev's own, asked again for a
    // few seconds. Each refused try counts against this run's Worker's rate
    // limit, which allows 20 in 15 minutes: the tries are few and far apart.
    async function tryKixxDevWithTheNewKey() {
        const deadline = Date.now() + SITE_WAIT_MS;

        while (facts.newKeyRun?.exitCode !== 0 && Date.now() < deadline) {
            // eslint-disable-next-line no-await-in-loop
            facts.newKeyRun = await kixxDev([ 'release', 'list', '-e', ENVIRONMENT ], { timeout: CLOUDFLARE_TIMEOUT_MS });

            if (facts.newKeyRun.exitCode !== 0 && Date.now() + NEW_KEY_RETRY_MS < deadline) {
                // eslint-disable-next-line no-await-in-loop
                await new Promise((resolve) => {
                    setTimeout(resolve, NEW_KEY_RETRY_MS);
                });
            }
        }
    }

    for (let wait = 1; wait <= NEW_KEY_WAIT_STEPS; wait += 1) {
        step(`kixx-dev passes with the new key (wait ${ wait } of ${ NEW_KEY_WAIT_STEPS })`, tryKixxDevWithTheNewKey);
    }

    step('the old key is refused, the new key passes, and kixx-dev reads the new one from the file', async () => {
        assert(facts.oldKeyRefused, 'a request with the old deploy key was not answered 401 within the wait');
        assertEqual(200, (await fetchWithKey(ENVIRONMENT_PATH, facts.deployKey)).status, 'a request with the new deploy key');

        // The runs were in the steps before, so the failure names the last one here.
        const lastTry = facts.newKeyRun?.envelope?.error?.message ?? 'it never ran';

        assertEqual(0, facts.newKeyRun?.exitCode, `kixx-dev release list with the new key; its last try: ${ lastTry }`);
        dataOf(facts.newKeyRun);
        assertShowsNothingHidden(facts.newKeyRun);
    });

    // 9. Two Durable Object classes are retired (CF-2). The list goes in this
    // run's own environment, in this run's copy of the project, and names
    // classes of this run's own Worker.

    step('the developer removes the probe and job-queue, and each run prints the entry that retires its class', async () => {
        assertEqual(DURABLE_OBJECT_CLASSES, (await api.listDurableObjectClasses(WORKER)).join(','), 'the Worker\'s classes before');

        for (const [ plugin, className ] of Object.entries(RETIRED_PLUGINS)) {
            // eslint-disable-next-line no-await-in-loop
            const removed = dataOf(await kixxDev([ 'remove', plugin ]));

            assert(
                removed.nextSteps.some((text) => text.endsWith(`"deletedDurableObjects": [ "${ className }" ]`)),
                `remove ${ plugin } does not print the entry for ${ className }`,
            );
        }
    });

    longRun('the deploy that retires both classes', {
        waits: DEPLOY_WAIT_STEPS,
        async prepare() {
            await retireClasses(Object.values(RETIRED_PLUGINS));
            await commitAll('Remove the probe and the job queue');
            await push();
        },
        args: () => [ 'deploy', '-e', ENVIRONMENT ],
        async check(run) {
            const data = dataOf(run);

            assertShowsNothingHidden(run);

            assertEqual('code null', `${ data.mode } ${ data.window }`);
            assertEqual(facts.thirdBuild, data.previousBuildId);
            assertEqual(REMAINING_CLASSES, classNamesOf(data.upload?.durableObjects));
            assertEqual(RETIRED_CLASSES, classNamesOf(data.upload?.deletedDurableObjects));
            assertEqual('deleted,deleted', data.upload.deletedDurableObjects.map(({ status }) => status).join(','));

            facts.fourthBuild = data.buildId;
        },
    });

    async function waitForTheClassesToGo() {
        facts.classesRetired ||= await waitFor(async () => {
            facts.lastClasses = (await api.listDurableObjectClasses(WORKER)).join(',');

            return facts.lastClasses === REMAINING_CLASSES;
        }, SITE_WAIT_MS, 1000);
    }

    for (let wait = 1; wait <= RETIRED_WAIT_STEPS; wait += 1) {
        step(`Cloudflare no longer holds the two classes (wait ${ wait } of ${ RETIRED_WAIT_STEPS })`, waitForTheClassesToGo);
    }

    step('Cloudflare no longer holds the two classes, and still holds the content store\'s', async () => {
        assert(facts.classesRetired, `the Worker still has the classes ${ facts.lastClasses }`);
    });

    waitForSteadyBuild('the build without the two plugins', () => facts.fourthBuild);

    step('the site still serves its pages, with the edit', async () => {
        assertEqual(200, (await getPage('/')).status, 'GET /');

        const about = await getPage('/about');

        assertEqual(200, about.status, 'GET /about');
        assertMatches(EDIT_MARKER, about.text);
    });

    // A run that may take longer than a block: one step starts it, `waits`
    // steps wait for it, and one requires that it has ended and checks it.
    function longRun(what, { waits, prepare, args, check }) {
        let handle = null;

        step(`${ what } starts`, async () => {
            if (prepare) {
                await prepare();
            }

            handle = session.startRun(args());
        });

        // Passes either way: the last step is the one that requires an end.
        async function waitForIt() {
            await handle.settled(WAIT_STEP_MS);
        }

        for (let wait = 1; wait <= waits; wait += 1) {
            step(`${ what } is running or has finished (wait ${ wait } of ${ waits })`, waitForIt);
        }

        step(`${ what } has finished, and reports what it should`, async () => {
            await check(handle.finish());
        });
    }

    // `deploy` refuses while the site reports another build than the Worker
    // serves, which it can for a few seconds after an upload. So the next
    // deploy waits until discovery has reported the build several times in
    // a row.
    function waitForSteadyBuild(what, getBuildId) {
        let steady = false;

        async function waitForIt() {
            let inARow = 0;

            steady ||= await waitFor(async () => {
                inARow = await readRunningBuildId() === getBuildId() ? inARow + 1 : 0;

                return inARow >= STEADY_ANSWERS;
            }, SITE_WAIT_MS, 400);
        }

        for (let wait = 1; wait <= STEADY_WAIT_STEPS; wait += 1) {
            step(`the site reports ${ what } steadily (wait ${ wait } of ${ STEADY_WAIT_STEPS })`, waitForIt);
        }

        step(`the site reported ${ what } ${ STEADY_ANSWERS } times in a row`, async () => {
            assert(steady, `discovery did not report ${ what } ${ STEADY_ANSWERS } times in a row within the wait`);
        });
    }

    // Deletes, through the API, what the run made: the Worker, the run's two
    // KV namespaces, its D1 database, and its own R2 bucket, each found by the
    // run's own names, so a run that failed half way is cleaned up too. What
    // can't be deleted is printed by name, and the block fails. The shared
    // media bucket stays.
    async function cleanUp() {
        const leftBehind = (await deleteRunResources({
            api,
            worker: WORKER,
            namespaceTitles: NAMESPACE_TITLES,
            databaseNames: [ DATABASE_NAME ],
            bucketNames: BUCKET_NAMES,
        })).map(redact);

        for (const line of leftBehind) {
            say(`the clean-up left behind ${ line }: delete it in the Cloudflare dashboard`);
        }

        assertEqual(0, leftBehind.length, 'what the clean-up could not delete (printed above)');
    }

    // Asks until `fn` resolves true or the time is up. A throw counts as
    // "not yet".
    async function waitFor(fn, timeoutMs, intervalMs = 500) {
        const deadline = Date.now() + timeoutMs;

        for (;;) {
            try {
                // eslint-disable-next-line no-await-in-loop
                if (await fn()) {
                    return true;
                }
            } catch {
                // Not yet.
            }

            if (Date.now() + intervalMs >= deadline) {
                return false;
            }

            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => {
                setTimeout(resolve, intervalMs);
            });
        }
    }

    // A page of the site. `status` is null when no answer came.
    async function getPage(pathname) {
        try {
            const response = await fetch(`${ facts.origin }${ pathname }`, { redirect: 'manual', signal: AbortSignal.timeout(SITE_REQUEST_TIMEOUT_MS) });

            return { status: response.status, text: await response.text() };
        } catch {
            return { status: null, text: '' };
        }
    }

    // The image at its public path, with the type and the bytes it was sent
    // with.
    async function assertServesImage(pathname, image) {
        const response = await fetch(`${ facts.origin }${ pathname }`, { redirect: 'manual', signal: AbortSignal.timeout(SITE_REQUEST_TIMEOUT_MS) });
        const bytes = new Uint8Array(await response.arrayBuffer());

        assertEqual(200, response.status, `GET ${ pathname }`);
        assertEqual(image.contentType, response.headers.get('content-type'));
        assertEqual('public, max-age=31536000, immutable', response.headers.get('cache-control'));
        assert(isSameBytes(image.bytes, bytes), `GET ${ pathname } served other bytes`);
    }

    // A protected route, with a deploy key as a bearer token. An error from
    // here names the method and the path and nothing else.
    async function fetchWithKey(pathname, deployKey, options = {}) {
        const { method = 'GET', body: requestBody, timeoutMs = SITE_REQUEST_TIMEOUT_MS } = options;
        let response;

        try {
            response = await fetch(`${ facts.origin }${ pathname }`, {
                method,
                body: requestBody,
                headers: { authorization: `Bearer ${ deployKey }`, accept: 'application/json' },
                redirect: 'manual',
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch {
            throw new Error(`The request failed: ${ method } ${ pathname }`);
        }

        let body = null;

        try {
            body = JSON.parse(await response.text());
        } catch {
            // Not JSON: the status says what happened.
        }

        return { status: response.status, body };
    }

    // The build the site says it runs, or null when discovery did not say.
    async function readRunningBuildId() {
        const { status, body } = await fetchWithKey(`${ API }/`, facts.deployKey);

        return status === 200 ? body?.data?.attributes?.runningBuildId ?? null : null;
    }

    function hideDeployKey(what, deployKey) {
        if (typeof deployKey === 'string' && deployKey.length > 0) {
            session.hideSecret(what, deployKey);
        }
    }

    // The key `kixx-dev` saved for the environment. Never print it.
    async function readDeployKey() {
        return (await readJson('.kixx/secrets.json'))?.app?.environments?.[ENVIRONMENT]?.deployKey ?? null;
    }

    async function readJson(pathname) {
        try {
            return JSON.parse(await fsp.readFile(path.join(projectDirectory, pathname), 'utf8'));
        } catch {
            return null;
        }
    }

    // Adds a secret to the copy's app manifest.
    async function declareSecret(secret) {
        const filepath = path.join(projectDirectory, 'app', 'app.json');
        const manifest = JSON.parse(await fsp.readFile(filepath, 'utf8'));

        manifest.secrets = [ ...(manifest.secrets ?? []), secret ];

        await fsp.writeFile(filepath, `${ JSON.stringify(manifest, null, 4) }\n`);
    }

    // Marks classes deleted in this run's environment, and in no other. The
    // copy's config loses its comments, which nothing reads.
    async function retireClasses(classNames) {
        const filepath = path.join(projectDirectory, 'cloudflare-config.jsonc');
        const config = parseJsonc(await fsp.readFile(filepath, 'utf8'));
        const { WORKER: worker } = config.environments[ENVIRONMENT];

        assertEqual(WORKER, worker.name);

        worker.deletedDurableObjects = classNames;

        await fsp.writeFile(filepath, `${ JSON.stringify(config, null, 4) }\n`);
    }

    function appendToFile(pathname, text) {
        return fsp.appendFile(path.join(projectDirectory, pathname), text);
    }

    // Runs git in the project, or in another directory, and resolves what it
    // printed. Git gets no credential.
    async function git(args, directory = projectDirectory) {
        const result = await runCommand({
            command: 'git',
            args,
            cwd: directory,
            env: gitEnvironment,
            timeout: GIT_TIMEOUT_MS,
        });

        assertEqual(0, result.exitCode, `git ${ args.join(' ') }: ${ result.stderr.trim() }`);

        return result.stdout.trim();
    }

    async function commitAll(message) {
        await git([ 'add', '-A' ]);
        await git([ 'commit', '--quiet', '-m', message ]);
    }

    function push() {
        return git([ 'push', '--quiet', 'origin', 'main' ]);
    }
});


function classNamesOf(durableObjects) {
    return (durableObjects ?? []).map(({ className }) => className).sort().join(',');
}

// A SHA-256 digest, to compare two keys without holding them side by side
// in a message.
async function digest(text) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));

    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The environment of every git command this file runs, and of `kixx-dev`
 * once the run's credentials are added: the runner's own, without the
 * integration suite's variables, without a deploy key or Cloudflare settings
 * of the developer's, and without anything that points git at another
 * repository.
 *
 * Git gets a commit identity, and no system or user config, so the result
 * doesn't depend on the machine. The config it does get stops git tidying a
 * repository in the background: that process could still be writing when
 * the directories are removed.
 *
 * @param {string} directory - Where the config files are written
 * @returns {Promise<Object<string, string>>}
 */
async function createGitEnvironment(directory) {
    const globalConfig = path.join(directory, 'gitconfig');
    const systemConfig = path.join(directory, 'gitconfig-system');
    const excludesFile = path.join(directory, 'gitignore');

    await fsp.writeFile(systemConfig, '');
    await fsp.writeFile(excludesFile, '');

    await fsp.writeFile(globalConfig, [
        '[gc]',
        '\tauto = 0',
        '[maintenance]',
        '\tauto = false',
        '[core]',
        `\texcludesFile = ${ excludesFile }`,
        '',
    ].join('\n'));

    const inherited = Object.entries(createServerEnvironment(process.env)).filter(([ name ]) => {
        return !name.startsWith('GIT_') && !name.startsWith('CLOUDFLARE_') && name !== 'KIXX_DEPLOY_KEY';
    });

    return {
        ...Object.fromEntries(inherited),
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_CONFIG_SYSTEM: systemConfig,
        GIT_AUTHOR_NAME: 'Kixx Integration Suite',
        GIT_AUTHOR_EMAIL: 'integration-suite@kixx.invalid',
        GIT_COMMITTER_NAME: 'Kixx Integration Suite',
        GIT_COMMITTER_EMAIL: 'integration-suite@kixx.invalid',
    };
}
