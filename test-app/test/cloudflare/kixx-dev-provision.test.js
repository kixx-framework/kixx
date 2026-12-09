/**
 * Cloudflare only. The real `kixx-dev`, run as a child process the way a
 * developer runs it, provisions a throwaway environment of a copy of the
 * built test app on a real Cloudflare account; then this file checks through
 * the Cloudflare API that what it reported is what exists, runs it again to
 * see that nothing is made twice, has it set a secret on the existing
 * Worker, sets and rotates a secret with `kixx-dev secrets`, meets two
 * refusals, and deletes everything the run made.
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
 * Every resource it makes is named with the run id, and it touches no other.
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
import { fileURLToPath } from 'node:url';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';
import { parseJsonc } from '../../../kixx/config/parse-jsonc.js';
import { getRuntimeCommand } from '../../lib/server-process.js';
import { describeOnTarget } from '../test-helpers/target.js';
import { runCommand } from '../test-helpers/run-command.js';
import { createCloudflareApi } from '../test-helpers/cloudflare-api.js';
import { copyBuild, createServerEnvironment, removeDirectory, report } from '../test-helpers/local-server.js';


const KIXX_DEV = fileURLToPath(new URL('../../../devkit/kixx-dev.js', import.meta.url));

const TITLE = 'cloudflare: kixx-dev provision';

// A provision run makes a dozen or more requests to Cloudflare, so it gets
// most of a block's 10 seconds. A run that makes none gets less.
const PROVISION_TIMEOUT_MS = 9000;
const LOCAL_TIMEOUT_MS = 4500;

const TOKEN_VARIABLE = 'INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN';
const ACCOUNT_VARIABLE = 'INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID';
const ZONE_VARIABLE = 'INTEGRATION_TESTS_CLOUDFLARE_ZONE';

// Lowercase letters and digits only, and short: the environment's name is
// `it-<run id>`, at most 32 characters, and its Worker
// `kixx-test-app-it-<run id>`, at most 63.
const RUN_ID = `${ Date.now().toString(36) }${ Math.random().toString(36).slice(2, 6) }`.replace(/[^a-z0-9]/g, '');

const ENVIRONMENT = `it-${ RUN_ID }`;
const WORKER = `kixx-test-app-${ ENVIRONMENT }`;
const NAMESPACE_TITLES = Object.freeze([ `${ WORKER }-content-store`, `${ WORKER }-key-value-store` ]);

const REQUIRED_SECRET = 'INTEGRATION_TEST_REQUIRED_SECRET';
const LATER_SECRET = 'INTEGRATION_TEST_LATER_SECRET';
const OPTIONAL_SECRET = 'INTEGRATION_TEST_SECRET';

const DURABLE_OBJECT_CLASSES = 'ContentAddressableIndexStore,IntegrationProbeSqlStore';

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
    const runtime = getRuntimeCommand(process);

    // The secret values, one per write. None may show up in any output.
    const sentinels = {
        required: createSentinel(),
        later: createSentinel(),
        added: createSentinel(),
        rotated: createSentinel(),
    };

    // What kixx-dev must never print, by what each is: the secret values,
    // the token, and the deploy key once provisioning has made it.
    const secrets = new Map(Object.entries(sentinels).map(([ name, value ]) => [ `the ${ name } secret's value`, value ]));

    // What this file's output never shows: the secrets, and the account id,
    // which kixx-dev does print (it isn't a secret).
    const hidden = [ ...secrets.values() ];

    let credentials = null;
    let zone = null;
    let hostname = null;
    let api = null;

    let projectDirectory = null;
    let childEnvironment = null;

    // Set once a provision run has started: from then on the clean-up has
    // something to look for.
    let provisionStarted = false;

    // What each step learned that a later one checks.
    const facts = {};

    let lastRun = null;
    let failedStep = null;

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
        credentials = readCredentials(process.env);
        secrets.set('the API token', credentials.apiToken);
        hidden.push(credentials.apiToken, credentials.accountId);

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
        const inherited = Object.entries(createServerEnvironment(process.env)).filter(([ name ]) => {
            return name !== 'KIXX_DEPLOY_KEY' && !name.startsWith('CLOUDFLARE_');
        });

        childEnvironment = {
            ...Object.fromEntries(inherited),
            CLOUDFLARE_API_TOKEN: credentials.apiToken,
            CLOUDFLARE_ACCOUNT_ID: credentials.accountId,
        };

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

        await writeSecretsFile(`${ REQUIRED_SECRET }=${ sentinels.required }\n`);
    });

    step('provision creates the Worker, its namespaces and secrets, and workers.dev, and records what it made', async () => {
        provisionStarted = true;

        const run = await kixxDev([ 'cloudflare', 'provision', '-e', ENVIRONMENT ], { timeout: PROVISION_TIMEOUT_MS });
        const data = dataOf(run);

        // Read first, so a failure below can't print it.
        const deployKey = (await readJson('.kixx/secrets.json'))?.app?.environments?.[ENVIRONMENT]?.deployKey;

        if (typeof deployKey === 'string' && deployKey.length > 0) {
            secrets.set('the deploy key', deployKey);
            hidden.push(deployKey);
        }

        assertShowsNothingHidden(run);

        assertEqual(ENVIRONMENT, data.environment);
        assert(data.accountId === credentials.accountId, 'data.accountId is not the account given');
        assertEqual(`${ WORKER } created`, `${ data.worker?.name } ${ data.worker?.action }`);

        assertEqual(
            NAMESPACE_TITLES.map((title) => `${ title } created`).join(', '),
            sortedBy(data.kvNamespaces, 'namespaceName').map(({ namespaceName, action }) => `${ namespaceName } ${ action }`).join(', '),
        );

        assertEqual(DURABLE_OBJECT_CLASSES, sortedBy(data.durableObjects, 'className').map(({ className }) => className).join(','));
        assert(data.durableObjects.every(({ status }) => status === 'pending'), 'a Durable Object class is not pending');

        assertEqual('set', data.secrets?.deployKeyHash);
        assertEqual('generated', data.secrets?.deployKeySource);
        assertEqual(`${ REQUIRED_SECRET } from secrets-file`, data.secrets.set.map(({ name, source }) => `${ name } from ${ source }`).join(', '));
        assertEqual(OPTIONAL_SECRET, data.secrets.optionalNotSet.join(','));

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
    });

    step('Cloudflare holds what provision reported', async () => {
        facts.versionId = await api.getLatestVersionId(WORKER);

        assert(facts.versionId !== null, `the Worker ${ WORKER } has no version`);

        const secretNames = await api.listSecretNames(WORKER);

        assert(secretNames.includes('DEPLOY_KEY_HASH'), `the Worker lacks DEPLOY_KEY_HASH; it has ${ secretNames.join(', ') || 'no secret' }`);
        assert(secretNames.includes(REQUIRED_SECRET), `the Worker lacks ${ REQUIRED_SECRET }; it has ${ secretNames.join(', ') }`);

        for (const { namespaceName, namespaceId } of facts.namespaces) {
            // eslint-disable-next-line no-await-in-loop
            const namespace = await api.getKvNamespace(namespaceId);

            assertEqual(namespaceName, namespace?.title, `the title of the namespace provision recorded for ${ namespaceName }`);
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

        await writeSecretsFile(`${ REQUIRED_SECRET }=${ sentinels.required }\n${ LATER_SECRET }=${ sentinels.later }\n`);
    });

    step('provision sets the new secret on the existing Worker in one write, and leaves the set one unchanged', async () => {
        const run = await kixxDev([ 'cloudflare', 'provision', '-e', ENVIRONMENT ], { timeout: PROVISION_TIMEOUT_MS });
        const data = dataOf(run);

        assertShowsNothingHidden(run);

        assertEqual('verified', data.worker.action);
        assertEqual(`${ LATER_SECRET } from secrets-file`, data.secrets.set.map(({ name, source }) => `${ name } from ${ source }`).join(', '));
        assertEqual(REQUIRED_SECRET, data.secrets.unchangedFromFile.join(','));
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
    // Worker, and the run's two KV namespaces. Each is found by the run's own
    // names, so a run that failed half way is cleaned up too. What can't be
    // deleted is printed by name, and the block fails.
    async function cleanUp() {
        const leftBehind = [];

        const attempt = async (what, fn) => {
            try {
                await fn();
            } catch (error) {
                leftBehind.push(`${ what } (${ redact(error.message) })`);
            }
        };

        if (hostname) {
            await attempt(`the custom domain ${ hostname }`, async () => {
                for (const domain of await api.listWorkerDomains(hostname)) {
                    if (domain.service === WORKER) {
                        // eslint-disable-next-line no-await-in-loop
                        await api.deleteWorkerDomain(domain.id);
                    }
                }
            });
        }

        await attempt(`the Worker ${ WORKER }`, () => api.deleteWorker(WORKER));

        await attempt(`the KV namespaces ${ NAMESPACE_TITLES.join(' and ') }`, async () => {
            for (const namespace of await api.findKvNamespacesByTitle(NAMESPACE_TITLES)) {
                // eslint-disable-next-line no-await-in-loop
                await api.deleteKvNamespace(namespace.id);
            }
        });

        for (const line of leftBehind) {
            report(`[${ TITLE }] the clean-up left behind ${ line }`);
        }

        assertEqual(0, leftBehind.length, 'what the clean-up could not delete (printed above)');
    }

    // A step, as a test of its own. One that fails stops the ones after it,
    // which could only fail for the same reason, and its error shows the
    // step's last `kixx-dev` run.
    function step(name, fn) {
        it(name, async () => {
            assert(failedStep === null, `Not run: it needs what the step "${ failedStep }" left, and that step failed`);

            lastRun = null;

            try {
                await fn();
            } catch (error) {
                failedStep = name;

                throw describeFailure(error, lastRun);
            }
        });
    }

    // Runs `kixx-dev <args> --json <copy>`, and prints how long it took.
    async function kixxDev(args, options = {}) {
        const { input, timeout = LOCAL_TIMEOUT_MS } = options;
        const started = Date.now();

        let result = null;
        let failure = null;

        try {
            result = await runCommand({
                command: runtime.command,
                args: [ ...runtime.args, KIXX_DEV, ...args, '--json', projectDirectory ],
                cwd: projectDirectory,
                env: childEnvironment,
                input,
                timeout,
            });
        } catch (error) {
            failure = error;
        }

        const milliseconds = Date.now() - started;
        const shown = `kixx-dev ${ args.join(' ') }`.replaceAll(RUN_ID, '<run id>');

        // A run that was killed at its timeout: what it wrote says how far it
        // got. The error is a new one with no cause, because the runner
        // prints a cause with its `stdout` and `stderr` as they are.
        if (failure) {
            report(`[${ TITLE }] on ${ RUNTIME }: ${ shown } did not finish in ${ milliseconds } ms`);

            throw new Error(redact([
                failure.message,
                `stdout: ${ failure.stdout?.trim() || '(nothing)' }`,
                `stderr: ${ failure.stderr?.trim() || '(nothing)' }`,
            ].join('\n')));
        }

        report(`[${ TITLE }] on ${ RUNTIME }: ${ shown } exited ${ result.exitCode } in ${ milliseconds } ms`);

        let envelope = null;

        try {
            envelope = JSON.parse(result.stdout);
        } catch {
            // Not the one JSON object: describeRun() shows what it wrote.
        }

        lastRun = { args, envelope, ...result };

        return lastRun;
    }

    // The data of a run that succeeded.
    function dataOf(run) {
        assertEqual(0, run.exitCode, 'the exit code');
        assertEqual(true, run.envelope?.ok, 'the envelope\'s "ok"');
        assert(run.envelope.data, 'the envelope has no data');

        return run.envelope.data;
    }

    // The envelope of a run that was refused.
    function refusalOf(run, exitCode, errorCode) {
        assertEqual(exitCode, run.exitCode, 'the exit code');
        assertEqual(false, run.envelope?.ok, 'the envelope\'s "ok"');
        assertEqual(errorCode, run.envelope.error?.code, 'the envelope\'s error code');
        assertEqual(exitCode, run.envelope.error?.exitCode, 'the envelope\'s exit code');

        return run.envelope;
    }

    // Says which secret showed up, never the secret.
    function assertShowsNothingHidden(run) {
        for (const [ what, value ] of secrets) {
            assertFalsy(run.stdout.includes(value), `kixx-dev wrote ${ what } to stdout`);
            assertFalsy(run.stderr.includes(value), `kixx-dev wrote ${ what } to stderr`);
        }
    }

    // The error of a failed step, with the step's last run: its exit code,
    // its envelope, and what it printed, with every hidden value taken out.
    // Never its environment. The new error has no cause, so the runner can't
    // print the original's message as it was.
    function describeFailure(error, run) {
        const lines = [ redact(error.message) ];

        if (run) {
            lines.push('', 'The step\'s last kixx-dev run:', describeRun(run));
        }

        const described = new Error(lines.join('\n'));

        described.name = error.name;

        return described;
    }

    function describeRun({ args, exitCode, stdout, stderr }) {
        return redact([
            `kixx-dev ${ args.join(' ') }`,
            `exit code: ${ exitCode }`,
            `stdout: ${ stdout.trim() || '(nothing)' }`,
            `stderr: ${ stderr.trim() || '(nothing)' }`,
        ].join('\n'));
    }

    function redact(text) {
        return hidden.reduce((redacted, value) => redacted.replaceAll(value, '[hidden]'), String(text));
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


/**
 * The run's credentials, from the suite's variables. The message names the
 * variables and shows no value.
 * @param {Object} env
 * @returns {{ apiToken: string, accountId: string }}
 */
function readCredentials(env) {
    const apiToken = env[TOKEN_VARIABLE]?.trim();
    const accountId = env[ACCOUNT_VARIABLE]?.trim();

    assert(
        Boolean(apiToken) && Boolean(accountId),
        `This test needs ${ TOKEN_VARIABLE } and ${ ACCOUNT_VARIABLE }. See "Environment Variables" in test-app/README.md.`,
    );
    assert(/^[0-9a-f]{32}$/.test(accountId), `${ ACCOUNT_VARIABLE } must be 32 lowercase hex characters`);
    assert(!/\s/.test(apiToken), `${ TOKEN_VARIABLE } must hold no whitespace`);

    return { apiToken, accountId };
}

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

function createSentinel() {
    return `sentinel-secret-value-${ crypto.randomUUID() }`;
}

function sortedBy(items, key) {
    return [ ...(items ?? []) ].sort((a, b) => String(a[key]).localeCompare(String(b[key])));
}

function namespaceIdOf(data, config) {
    return data.kvNamespaces.find((namespace) => namespace.config === config)?.namespaceId;
}
