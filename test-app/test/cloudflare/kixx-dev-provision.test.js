/**
 * Cloudflare only. The real `kixx-dev`, run as a child process the way a
 * developer runs it, provisions a throwaway environment of a copy of the
 * built test app on a real Cloudflare account; then this file checks through
 * the Cloudflare API that what it reported is what exists (the document
 * store's D1 database and the two R2 buckets among it), runs it again to see
 * that nothing is made twice, has it set a secret on the existing Worker,
 * sets and rotates a secret with `kixx-dev secrets`, meets two
 * refusals, and deletes everything the run made for itself.
 *
 * It needs these variables, and fails at once naming them when one is
 * missing:
 *
 *     INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN    a token with the permissions
 *                                               usage-docs/kixx-dev/cloudflare.md lists
 *     INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID   the account
 *     INTEGRATION_TESTS_CLOUDFLARE_ZONE         optional: an active zone in the account,
 *                                               for the custom domain steps
 *
 * Every resource it makes is named with the run id, and it touches no other,
 * with one exception: the media bucket, `kixx-test-app-media`, which every
 * environment of the test app shares. The first run on an account creates it,
 * and nothing deletes it. This file writes no object to any bucket.
 * It deploys nothing: the Worker holds the placeholder the whole time.
 *
 * The steps run in order and each needs what the one before left. A step is
 * a block of its own, with at most two `kixx-dev` runs, because every block
 * gets 10 seconds. Each run's duration is printed, and so is whether each
 * secret write put its version live (`deployed`): Cloudflare doesn't
 * document it.
 *
 * The token, the deploy key provisioning makes, and the secret values are
 * secrets. The token reaches `kixx-dev` in its environment only, and a value
 * on its stdin or in a git-ignored file of the copy. None is printed or put
 * in an assertion message. The account id isn't a secret, but it isn't
 * printed either.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assert, assertEqual, assertMatches, isNonEmptyString } from 'kixx-assert';
import { parseJsonc } from '../../../kixx/config/parse-jsonc.js';
import { getRuntimeCommand } from '../../lib/server-process.js';
import { describeOnTarget } from '../test-helpers/target.js';
import { runCommand } from '../test-helpers/run-command.js';
import { createCloudflareApi } from '../test-helpers/cloudflare-api.js';
import { copyBuild, createServerEnvironment, removeDirectory, report } from '../test-helpers/local-server.js';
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

const TITLE = 'cloudflare: kixx-dev provision';

// A provision run makes a dozen or more requests to Cloudflare, so it gets
// most of a block's 10 seconds. A run that makes none gets less.
const PROVISION_TIMEOUT_MS = 9000;

const ZONE_VARIABLE = 'INTEGRATION_TESTS_CLOUDFLARE_ZONE';

// Every resource the run makes is named with its id.
const RUN_ID = createRunId();

const {
    environment: ENVIRONMENT,
    worker: WORKER,
    namespaceTitles: NAMESPACE_TITLES,
    databaseName: DATABASE_NAME,
    bucketNames: BUCKET_NAMES,
} = nameRunResources(RUN_ID);

// As describeBucket() shows them: the run's own, and the one it shares.
const BUCKETS = `files ${ BUCKET_NAMES[0] }, media ${ SHARED_MEDIA_BUCKET_NAME } shared`;

const REQUIRED_SECRET = 'INTEGRATION_TEST_REQUIRED_SECRET';
const LATER_SECRET = 'INTEGRATION_TEST_LATER_SECRET';
const OPTIONAL_SECRET = 'INTEGRATION_TEST_SECRET';

// What the admin plugin declares.
const CSRF_SECRET = 'CSRF_TOKEN_SIGNING_SECRET';
const BOOTSTRAP_SECRET = 'ADMIN_BOOTSTRAP_TOKEN';

const DURABLE_OBJECT_CLASSES = 'ContentAddressableIndexStore,IntegrationProbeSqlStore,JobQueueStore';

const DEPLOY_KEY_PATTERN = /^kxdk_[0-9a-f]{64}$/;

// The files a re-run must leave byte for byte.
const PROJECT_FILES = Object.freeze([
    '.gitignore',
    '.kixx/config.json',
    '.kixx/secrets.json',
    'cloudflare-config.jsonc',
]);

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

    const { kixxDev, assertShowsNothingHidden, redact } = session;
    const step = (name, fn) => session.step(it, name, fn);

    // The secret values, one per write. None may show up in any output.
    const sentinels = {
        csrf: createSentinel(),
        required: createSentinel(),
        later: createSentinel(),
        added: createSentinel(),
        rotated: createSentinel(),
    };

    for (const [ name, value ] of Object.entries(sentinels)) {
        session.hideSecret(`the ${ name } secret's value`, value);
    }

    let credentials = null;
    let zone = null;
    let hostname = null;
    let api = null;

    let projectDirectory = null;

    // Set once a provision run has started: from then on the clean-up has
    // something to look for.
    let provisionStarted = false;

    // What each step learned that a later one checks.
    const facts = {};

    after(async () => {
        if (!provisionStarted) {
            return;
        }

        await cleanUp();
    });

    after(async () => {
        if (projectDirectory) {
            await removeDirectory(projectDirectory);
        }
    });

    step('the credentials are set, and a copy of the test app declares the run\'s secrets', async () => {
        credentials = readCloudflareCredentials(process.env);
        session.hideSecret('the API token', credentials.apiToken);
        session.hideValue(credentials.accountId);

        zone = readZone(process.env);
        hostname = zone ? `${ ENVIRONMENT }.${ zone }` : null;

        api = createCloudflareApi(credentials);

        projectDirectory = await copyBuild();

        const recorded = (await readCloudflareConfig()).accountId;
        facts.recordedAccountId = /^[0-9a-f]{32}$/.test(recorded ?? '') ? recorded : null;

        // The child's environment: the runner's own, without the suite's
        // variables, without a deploy key or Cloudflare settings of the
        // developer's, and with the run's credentials under the names
        // kixx-dev reads.
        session.useProject(projectDirectory, createKixxDevEnvironment(createServerEnvironment(process.env), credentials));

        await declareSecrets([
            { name: OPTIONAL_SECRET, description: 'An optional secret the integration suite sets.', required: false },
            { name: REQUIRED_SECRET, description: 'A secret the integration suite provisions.', required: 'outsideDevelopment' },
        ]);

        dataOf(await kixxDev([ 'generate' ]));

        const manifest = await readText('example.env.secrets');

        assertMatches(REQUIRED_SECRET, manifest);
        assertMatches(OPTIONAL_SECRET, manifest);
    });

    step('env create sets up the environment, and its secrets file holds the required value', async () => {
        const args = [ 'env', 'create', ENVIRONMENT, '--branch', 'main' ];

        if (hostname) {
            args.push('--origin', `https://${ hostname }`);
        }

        const created = dataOf(await kixxDev(args));

        assertEqual(ENVIRONMENT, created.name);

        const block = (await readCloudflareConfig()).environments?.[ENVIRONMENT];

        assertEqual(WORKER, block?.WORKER?.name);
        assertEqual(NAMESPACE_TITLES.join(','), [ block?.CONTENT_STORE?.kvNamespace?.namespaceName, block?.KEY_VALUE_STORE?.namespaceName ].join(','));

        // PLUG-3: the copy installs doc-store, so env create names its
        // database. The binding name is the manifest's default, and
        // provision records the id.
        assertEqual(JSON.stringify({ databaseName: DATABASE_NAME }), JSON.stringify(block?.DOCUMENT_STORE));

        // And object-store: one bucket is the environment's own, and media is
        // the app's, under the same name in every environment (CF-1).
        assertEqual(
            JSON.stringify({ buckets: { files: { bucketName: BUCKET_NAMES[0] }, media: { bucketName: SHARED_MEDIA_BUCKET_NAME } } }),
            JSON.stringify(block?.OBJECT_STORE),
        );

        await writeSecretsFile(`${ CSRF_SECRET }=${ sentinels.csrf }\n${ REQUIRED_SECRET }=${ sentinels.required }\n`);
    });

    step('provision creates the Worker, its namespaces, database, buckets, and secrets, and workers.dev, and records what it made', async () => {
        provisionStarted = true;

        const run = await kixxDev([ 'cloudflare', 'provision', '-e', ENVIRONMENT ], { timeout: PROVISION_TIMEOUT_MS });
        const data = dataOf(run);

        // Read first, so a failure below can't print it.
        const deployKey = (await readJson('.kixx/secrets.json'))?.app?.environments?.[ENVIRONMENT]?.deployKey;

        if (typeof deployKey === 'string' && deployKey.length > 0) {
            session.hideSecret('the deploy key', deployKey);
        }

        assertShowsNothingHidden(run);

        assertEqual(ENVIRONMENT, data.environment);
        assert(data.accountId === credentials.accountId, 'data.accountId is not the account given');
        assertEqual(`${ WORKER } created`, `${ data.worker?.name } ${ data.worker?.action }`);

        assertEqual(
            NAMESPACE_TITLES.map((title) => `${ title } created`).join(', '),
            sortedBy(data.kvNamespaces, 'namespaceName').map(({ namespaceName, action }) => `${ namespaceName } ${ action }`).join(', '),
        );

        assertEqual(
            `DOCUMENT_STORE ${ DATABASE_NAME } created`,
            (data.d1Databases ?? []).map(({ config, databaseName, action }) => `${ config } ${ databaseName } ${ action }`).join(', '),
        );

        // The run's own bucket is new. An earlier run, or the deployed test
        // app, may have made the shared one already (CF-1).
        const buckets = sortedBy(data.r2Buckets, 'bucket');

        assertEqual(BUCKETS, buckets.map(describeBucket).join(', '));

        const [ files, media ] = buckets;

        assertEqual('created', files.action, 'the run\'s own bucket');
        assert([ 'created', 'verified' ].includes(media.action), `the shared media bucket was ${ media.action }`);

        facts.hasMediaBucket = true;

        report(`[${ TITLE }] the shared media bucket was ${ media.action }`);

        assertEqual(DURABLE_OBJECT_CLASSES, sortedBy(data.durableObjects, 'className').map(({ className }) => className).join(','));
        assert(data.durableObjects.every(({ status }) => status === 'pending'), 'a Durable Object class is not pending');

        assertEqual('set', data.secrets?.deployKeyHash);
        assertEqual('generated', data.secrets?.deployKeySource);
        assertEqual(
            `${ CSRF_SECRET } from secrets-file, ${ REQUIRED_SECRET } from secrets-file`,
            data.secrets.set.map(({ name, source }) => `${ name } from ${ source }`).join(', '),
        );
        assertEqual(`${ BOOTSTRAP_SECRET },${ OPTIONAL_SECRET }`, data.secrets.optionalNotSet.join(','));

        assertMatches(new RegExp(`^https://${ WORKER }\\.[a-z0-9-]+\\.workers\\.dev$`), data.workersDev?.url);
        assertEqual('enabled', data.workersDev?.action);

        assert(DEPLOY_KEY_PATTERN.test(deployKey ?? ''), `.kixx/secrets.json holds no deploy key at app.environments.${ ENVIRONMENT }.deployKey`);

        const config = await readCloudflareConfig();
        const block = config.environments[ENVIRONMENT];

        // The test app's config records the operator's test account, and
        // provision never overwrites a recorded account id: it uses
        // CLOUDFLARE_ACCOUNT_ID and warns when the two differ.
        assert(
            config.accountId === (facts.recordedAccountId ?? credentials.accountId),
            'cloudflare-config.jsonc does not record the account it should',
        );
        assertEqual(namespaceIdOf(data, 'KEY_VALUE_STORE'), block.KEY_VALUE_STORE.namespaceId);
        assertEqual(namespaceIdOf(data, 'CONTENT_STORE.kvNamespace'), block.CONTENT_STORE.kvNamespace.namespaceId);
        assert(isNonEmptyString(data.d1Databases[0].databaseId), 'provision reported no database id');
        assertEqual(data.d1Databases[0].databaseId, block.DOCUMENT_STORE.databaseId);

        const origin = (await readJson('.kixx/config.json'))?.app?.environments?.[ENVIRONMENT]?.origin;

        if (hostname) {
            assertEqual(`${ hostname } attached`, `${ data.customDomain?.hostname } ${ data.customDomain?.action }`);
            assertEqual(zone, data.customDomain?.zoneName);
            assertEqual(`https://${ hostname } unchanged`, `${ data.origin?.value } ${ data.origin?.action }`);
            assertEqual(`https://${ hostname }`, origin);
        } else {
            assertEqual(null, data.customDomain);
            assertEqual(`${ data.workersDev.url } recorded`, `${ data.origin?.value } ${ data.origin?.action }`);
            assertEqual(data.workersDev.url, origin);
        }

        const expectedFiles = [ '.kixx/secrets.json created', 'cloudflare-config.jsonc updated' ];

        if (!hostname) {
            expectedFiles.push('.kixx/config.json updated');
        }

        assertEqual(expectedFiles.sort().join(', '), data.files.map((file) => `${ file.path } ${ file.action }`).sort().join(', '));

        facts.workersDevUrl = data.workersDev.url;
        facts.namespaces = data.kvNamespaces.map(({ namespaceName, namespaceId }) => ({ namespaceName, namespaceId }));
        facts.databaseId = data.d1Databases[0].databaseId;
    });

    step('Cloudflare holds what provision reported', async () => {
        facts.versionId = await api.getLatestVersionId(WORKER);

        assert(facts.versionId !== null, `the Worker ${ WORKER } has no version`);

        const secretNames = await api.listSecretNames(WORKER);

        assert(secretNames.includes('DEPLOY_KEY_HASH'), `the Worker lacks DEPLOY_KEY_HASH; it has ${ secretNames.join(', ') || 'no secret' }`);
        assert(secretNames.includes(CSRF_SECRET), `the Worker lacks ${ CSRF_SECRET }; it has ${ secretNames.join(', ') }`);
        assert(secretNames.includes(REQUIRED_SECRET), `the Worker lacks ${ REQUIRED_SECRET }; it has ${ secretNames.join(', ') }`);

        for (const { namespaceName, namespaceId } of facts.namespaces) {
            // eslint-disable-next-line no-await-in-loop
            const namespace = await api.getKvNamespace(namespaceId);

            assertEqual(namespaceName, namespace?.title, `the title of the namespace provision recorded for ${ namespaceName }`);
        }

        const database = await api.getD1Database(facts.databaseId);

        assertEqual(DATABASE_NAME, database?.name, 'the name of the D1 database provision recorded');

        for (const name of [ ...BUCKET_NAMES, SHARED_MEDIA_BUCKET_NAME ]) {
            // eslint-disable-next-line no-await-in-loop
            assertEqual(name, (await api.getR2Bucket(name))?.name, `the R2 bucket ${ name }`);
        }

        assertEqual(true, await api.isOnWorkersDev(WORKER), 'the Worker is on workers.dev');

        if (hostname) {
            const domains = await api.listWorkerDomains(hostname);

            assertEqual(WORKER, domains.map(({ service }) => service).join(','), `the Workers attached to ${ hostname }`);
        }
    });

    // With nothing to set, provisioning reads no secrets file, so it names
    // no unused value: the secrets file's value shows up as unused in the
    // next provision run, which does set something.
    step('provision run again verifies everything and writes nothing', async () => {
        const before = await readProjectFiles();

        const run = await kixxDev([ 'cloudflare', 'provision', '-e', ENVIRONMENT ], { timeout: PROVISION_TIMEOUT_MS });
        const data = dataOf(run);

        assertShowsNothingHidden(run);

        assertEqual('verified', data.worker.action);
        assertEqual('verified,verified', data.kvNamespaces.map(({ action }) => action).join(','));
        assertEqual(`${ facts.databaseId } verified`, data.d1Databases.map(({ databaseId, action }) => `${ databaseId } ${ action }`).join(','));
        assertEqual(BUCKETS, sortedBy(data.r2Buckets, 'bucket').map(describeBucket).join(', '));
        assertEqual('verified,verified', data.r2Buckets.map(({ action }) => action).join(','));
        assertEqual('verified', data.secrets.deployKeyHash);
        assertEqual(null, data.secrets.deployKeySource);
        assertEqual(0, data.secrets.set.length, 'secrets set');
        assertEqual(0, data.secrets.unchangedFromFile.length, 'values reported unused');
        assertEqual(null, data.secrets.versionId);
        assertEqual('verified', data.workersDev.action);
        assertEqual('unchanged', data.origin.action);
        assertEqual(hostname ? 'verified' : null, data.customDomain?.action ?? null);
        assertEqual(0, data.files.length, 'files written');

        const after = await readProjectFiles();

        for (const pathname of PROJECT_FILES) {
            assert(before[pathname].equals(after[pathname]), `${ pathname } changed`);
        }

        assertEqual(facts.versionId, await api.getLatestVersionId(WORKER), 'the Worker\'s newest version');
    });

    step('a second required secret is declared, with its value in the secrets file', async () => {
        await declareSecrets([
            { name: LATER_SECRET, description: 'A secret the integration suite provisions on an existing Worker.', required: 'outsideDevelopment' },
        ]);

        dataOf(await kixxDev([ 'generate' ]));

        assertMatches(LATER_SECRET, await readText('example.env.secrets'));

        await writeSecretsFile([
            `${ CSRF_SECRET }=${ sentinels.csrf }`,
            `${ REQUIRED_SECRET }=${ sentinels.required }`,
            `${ LATER_SECRET }=${ sentinels.later }`,
            '',
        ].join('\n'));
    });

    step('provision sets the new secret on the existing Worker in one write, and leaves the set ones unchanged', async () => {
        const run = await kixxDev([ 'cloudflare', 'provision', '-e', ENVIRONMENT ], { timeout: PROVISION_TIMEOUT_MS });
        const data = dataOf(run);

        assertShowsNothingHidden(run);

        assertEqual('verified', data.worker.action);
        assertEqual(`${ LATER_SECRET } from secrets-file`, data.secrets.set.map(({ name, source }) => `${ name } from ${ source }`).join(', '));
        assertEqual(`${ CSRF_SECRET },${ REQUIRED_SECRET }`, [ ...data.secrets.unchangedFromFile ].sort().join(','));
        assert(typeof data.secrets.versionId === 'string' && data.secrets.versionId !== facts.versionId, 'the secret write made no new version');

        facts.deployed = data.secrets.deployed;

        report(`[${ TITLE }] provision's secret write on an existing Worker: deployed = ${ JSON.stringify(data.secrets.deployed) }`);

        const secretNames = await api.listSecretNames(WORKER);

        assert(secretNames.includes(LATER_SECRET), `the Worker lacks ${ LATER_SECRET }; it has ${ secretNames.join(', ') }`);
    });

    step('secrets set adds the optional secret from stdin', async () => {
        const run = await kixxDev([ 'secrets', 'set', '-e', ENVIRONMENT, OPTIONAL_SECRET ], {
            input: `${ sentinels.added }\n`,
            timeout: PROVISION_TIMEOUT_MS,
        });

        assertShowsNothingHidden(run);

        // The Worker serves an older version than its newest, so a secret
        // write is refused.
        if (facts.deployed === false) {
            const refused = refusalOf(run, 22, 'WorkerVersionNotDeployed');

            report(`[${ TITLE }] secrets set after an undeployed secret write: exit 22, ${ JSON.stringify(refused.error.message) }`);

            facts.skipRotate = true;
            return;
        }

        const data = dataOf(run);

        assertEqual(`${ ENVIRONMENT } ${ WORKER } ${ OPTIONAL_SECRET } added stdin`, [ data.environment, data.worker, data.name, data.action, data.source ].join(' '));

        facts.deployed = data.deployed;

        report(`[${ TITLE }] secrets set: deployed = ${ JSON.stringify(data.deployed) }`);

        const secretNames = await api.listSecretNames(WORKER);

        assert(secretNames.includes(OPTIONAL_SECRET), `the Worker lacks ${ OPTIONAL_SECRET }; it has ${ secretNames.join(', ') }`);
    });

    step('secrets rotate replaces the optional secret', async () => {
        if (facts.skipRotate) {
            report(`[${ TITLE }] secrets rotate: not run, because secrets set was refused with exit 22`);
            return;
        }

        const run = await kixxDev([ 'secrets', 'rotate', '-e', ENVIRONMENT, OPTIONAL_SECRET ], {
            input: `${ sentinels.rotated }\n`,
            timeout: PROVISION_TIMEOUT_MS,
        });

        assertShowsNothingHidden(run);

        if (facts.deployed === false) {
            const refused = refusalOf(run, 22, 'WorkerVersionNotDeployed');

            report(`[${ TITLE }] secrets rotate after an undeployed secret write: exit 22, ${ JSON.stringify(refused.error.message) }`);
            return;
        }

        const data = dataOf(run);

        assertEqual(`${ OPTIONAL_SECRET } replaced stdin`, [ data.name, data.action, data.source ].join(' '));

        report(`[${ TITLE }] secrets rotate: deployed = ${ JSON.stringify(data.deployed) }`);
    });

    step('secrets set refuses DEPLOY_KEY_HASH and an undeclared name, and writes nothing', async () => {
        const before = await api.getLatestVersionId(WORKER);

        const hash = refusalOf(await kixxDev([ 'secrets', 'set', '-e', ENVIRONMENT, 'DEPLOY_KEY_HASH' ]), 2, 'UsageError');

        assertMatches('DEPLOY_KEY_HASH', hash.error.message);

        refusalOf(await kixxDev([ 'secrets', 'set', '-e', ENVIRONMENT, 'NOT_DECLARED' ]), 2, 'UsageError');

        assertEqual(before, await api.getLatestVersionId(WORKER), 'the Worker\'s newest version');
    });

    // Deletes, through the API, what the run made: the custom domain, the
    // Worker, the run's two KV namespaces, its D1 database, and its own R2
    // bucket. Each is found by the run's own names, so a run that failed half
    // way is cleaned up too. What can't be deleted is printed by name, and the
    // block fails. The shared media bucket must still be there afterwards.
    async function cleanUp() {
        const leftBehind = (await deleteRunResources({
            api,
            worker: WORKER,
            namespaceTitles: NAMESPACE_TITLES,
            databaseNames: [ DATABASE_NAME ],
            bucketNames: BUCKET_NAMES,
            hostname,
        })).map(redact);

        for (const line of leftBehind) {
            report(`[${ TITLE }] the clean-up left behind ${ line }`);
        }

        assertEqual(0, leftBehind.length, 'what the clean-up could not delete (printed above)');

        // CF-1, SEC-5. Not asked when provision never got as far as the
        // bucket.
        if (facts.hasMediaBucket) {
            assertEqual(
                SHARED_MEDIA_BUCKET_NAME,
                (await api.getR2Bucket(SHARED_MEDIA_BUCKET_NAME))?.name,
                'the shared media bucket after the clean-up',
            );
        }
    }

    // Adds secrets to the copy's app manifest.
    async function declareSecrets(secrets) {
        const filepath = path.join(projectDirectory, 'app', 'app.json');
        const manifest = JSON.parse(await fsp.readFile(filepath, 'utf8'));

        manifest.secrets = [ ...(manifest.secrets ?? []), ...secrets ];

        await fsp.writeFile(filepath, `${ JSON.stringify(manifest, null, 4) }\n`);
    }

    // The copy's git-ignored `.env.<environment>.secrets`.
    function writeSecretsFile(text) {
        return fsp.writeFile(path.join(projectDirectory, `.env.${ ENVIRONMENT }.secrets`), text, { mode: 0o600 });
    }

    function readText(pathname) {
        return fsp.readFile(path.join(projectDirectory, pathname), 'utf8');
    }

    async function readJson(pathname) {
        try {
            return JSON.parse(await readText(pathname));
        } catch {
            return null;
        }
    }

    async function readCloudflareConfig() {
        return parseJsonc(await readText('cloudflare-config.jsonc'));
    }

    async function readProjectFiles() {
        const files = {};

        for (const pathname of PROJECT_FILES) {
            // eslint-disable-next-line no-await-in-loop
            files[pathname] = await fsp.readFile(path.join(projectDirectory, pathname));
        }

        return files;
    }
});


// The zone for the custom domain steps, or null to leave them out.
function readZone(env) {
    const zone = env[ZONE_VARIABLE]?.trim().toLowerCase();

    if (!zone) {
        return null;
    }

    assert(
        /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(zone),
        `${ ZONE_VARIABLE } must be a zone name, such as example.com`,
    );

    return zone;
}

function sortedBy(items, key) {
    return [ ...(items ?? []) ].sort((a, b) => String(a[key]).localeCompare(String(b[key])));
}

function describeBucket({ bucket, bucketName, shared }) {
    return `${ bucket } ${ bucketName }${ shared ? ' shared' : '' }`;
}

function namespaceIdOf(data, config) {
    return data.kvNamespaces.find((namespace) => namespace.config === config)?.namespaceId;
}
