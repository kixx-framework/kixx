import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { rotateDeployKey } from '../../../lib/cloudflare/rotate-deploy-key.js';
import CloudflareApiError from '../../../lib/cloudflare/cloudflare-api-error.js';
import { CloudflareUnreachableError } from '../../../lib/cloudflare/errors.js';
import { hashDeployKey } from '../../../lib/environments/deploy-key-hash.js';
import { describeError } from '../../../lib/exit-codes.js';
import { CLOUDFLARE_CONFIG_TEXT, CLOUDFLARE_TOOLING } from '../../helpers/cloudflare-project.js';
import createFakeCloudflareAccount from '../../helpers/fake-cloudflare-account.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


const PROJECT = '/work/my-site';
const SECRETS_FILE = `${ PROJECT }/.kixx/secrets.json`;
const GITIGNORE = `${ PROJECT }/.gitignore`;
const SECRETS_URL = 'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-site/secrets';

// Sentinels: no result, error, or file but the secrets file may hold one.
const TOKEN = `sentinel-token-${ Math.random().toString(16).slice(2) }`;
const OLD_KEY = `kxdk_sentinel-old-key-${ Math.random().toString(16).slice(2) }`;

const MANIFEST = '# @required-outside-development\nDEPLOY_KEY_HASH=\nAPI_KEY=\n';

const WRITE_METHODS = Object.freeze([ 'createKVNamespace', 'patchScriptSecrets', 'uploadScript', 'enableScriptSubdomain', 'attachWorkerDomain' ]);

function makeScript(secrets, options) {
    const { servedVersion = 'v1' } = options ?? {};

    return {
        versions: [ 'v1' ],
        deployments: [ { id: 'd1', versions: [ { version_id: servedVersion, percentage: 100 } ] } ],
        secrets,
        workersDev: true,
    };
}

// A rotation with everything it talks to. `events` holds each file write and
// each Cloudflare call, in order. `generated` holds each key the project's
// stand-in made.
function makeSubject(options) {
    const {
        account = createFakeCloudflareAccount({ scripts: { 'my-site': makeScript([ 'DEPLOY_KEY_HASH', 'API_KEY' ]) } }),
        files = { [GITIGNORE]: '.kixx/*\n!.kixx/config.json\n' },
        env = { CLOUDFLARE_API_TOKEN: TOKEN },
        generateDeployKey,
    } = options ?? {};

    const events = [];
    const generated = [];

    const fileSystem = createMemoryFileSystem({
        [`${ PROJECT }/cloudflare-config.jsonc`]: CLOUDFLARE_CONFIG_TEXT,
        [`${ PROJECT }/example.env.secrets`]: MANIFEST,
        ...files,
    });

    const writeFile = fileSystem.writeFile;

    fileSystem.writeFile = (filepath, ...rest) => {
        events.push(`write:${ filepath }`);
        return writeFile(filepath, ...rest);
    };

    for (const [ name, method ] of Object.entries(account)) {
        if (typeof method === 'function' && name !== 'callsTo' && name !== 'wasSecretTextSent') {
            account[name] = (...methodArgs) => {
                events.push(`cf.${ name }`);
                return method(...methodArgs);
            };
        }
    }

    const tooling = {
        ...CLOUDFLARE_TOOLING,
        loadDeployKey: async () => ({
            generateDeployKey: generateDeployKey ?? (async () => {
                const key = `kxdk_sentinel-new-key-${ Math.random().toString(16).slice(2) }`;
                generated.push(key);
                return { key, hash: await hashDeployKey(key) };
            }),
        }),
    };

    const run = (extra) => rotateDeployKey({
        projectDirectory: PROJECT,
        environment: 'production',
        tooling,
        config: {},
        secrets: {},
        secretsFilepaths: [ SECRETS_FILE ],
        env,
        createClient: () => account,
        fileSystem,
        ...extra,
    });

    const readSecrets = () => JSON.parse(fileSystem.files.get(SECRETS_FILE));
    const savedKey = () => readSecrets().app.environments.production.deployKey;

    return { account, events, generated, fileSystem, run, readSecrets, savedKey };
}

function writeCalls(account) {
    return account.calls.filter(({ method }) => WRITE_METHODS.includes(method));
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }

    return null;
}

// Everything a failure says, for a sentinel search.
function said(error) {
    return JSON.stringify({ message: error.message, data: error.data ?? null, cause: error.cause?.message ?? null });
}


describe('cloudflare/rotate-deploy-key', ({ describe }) => {

    describe('a rotation', ({ it }) => {
        it('saves the new key before the one secret write, and sets only DEPLOY_KEY_HASH', async () => {
            const subject = makeSubject({
                files: {
                    [GITIGNORE]: '.kixx/*\n!.kixx/config.json\n',
                    [SECRETS_FILE]: JSON.stringify({
                        cloudflare: { apiToken: 'kept' },
                        app: { environments: { production: { deployKey: OLD_KEY, other: 'kept' }, staging: { deployKey: 'kept' } } },
                    }),
                },
            });

            const result = await subject.run();

            // The order: the file, then Cloudflare.
            const saved = subject.events.indexOf(`write:${ SECRETS_FILE }`);
            const sent = subject.events.indexOf('cf.patchScriptSecrets');

            assert(saved !== -1 && sent !== -1, subject.events.join('\n'));
            assert(saved < sent, 'the key was saved after the secret write');

            // One write, of one name.
            const writes = writeCalls(subject.account);

            assertEqual(1, writes.length);
            assertEqual('patchScriptSecrets', writes[0].method);
            assertEqual('my-site', writes[0].args[0]);
            assertEqual('DEPLOY_KEY_HASH', Object.keys(writes[0].args[1]).join(','));
            assertEqual('API_KEY,DEPLOY_KEY_HASH', Array.from(subject.account.state.scripts.get('my-site').secrets).sort().join(','));

            // The saved key is the generated one, and its hash is what was
            // sent. The key itself never was.
            const key = subject.savedKey();
            const hash = await hashDeployKey(key);

            assertEqual(subject.generated[0], key);
            assert(key !== OLD_KEY, 'the recorded key was not replaced');
            assert(subject.account.wasSecretTextSent((text) => text === hash), 'the hash of the saved key was not sent');
            assert(!subject.account.wasSecretTextSent((text) => text === key), 'the key was sent');

            // Every other key of the file is kept.
            const secrets = subject.readSecrets();

            assertEqual('kept', secrets.cloudflare.apiToken);
            assertEqual('kept', secrets.app.environments.production.other);
            assertEqual('kept', secrets.app.environments.staging.deployKey);

            assertEqual(
                JSON.stringify({
                    environment: 'production',
                    worker: 'my-site',
                    action: 'replaced',
                    versionId: result.versionId,
                    deployed: true,
                    readBackFailed: false,
                    savedTo: '.kixx/secrets.json',
                    files: [ { path: '.kixx/secrets.json', action: 'updated' } ],
                    environmentVariableSet: false,
                }),
                JSON.stringify(result),
            );
            assert(result.versionId !== 'v1', 'a new version');
            assert(Object.isFrozen(result), 'the result is frozen');
        });

        it('never returns the key or its hash', async () => {
            const subject = makeSubject({ env: { CLOUDFLARE_API_TOKEN: TOKEN, KIXX_DEPLOY_KEY: OLD_KEY } });
            const result = await subject.run();
            const text = JSON.stringify(result);

            assertNotMatches(subject.savedKey(), text);
            assertNotMatches(await hashDeployKey(subject.savedKey()), text);
            assertNotMatches(OLD_KEY, text);
            assertNotMatches(TOKEN, text);
            assertEqual(true, result.environmentVariableSet);
        });

        it('creates a missing secrets file, and adds the .kixx lines to a .gitignore that lacks them', async () => {
            const subject = makeSubject({ files: { [GITIGNORE]: 'node_modules\n' } });
            const result = await subject.run();

            assertEqual(subject.generated[0], subject.savedKey());
            assertMatches('.kixx/*\n!.kixx/config.json', subject.fileSystem.files.get(GITIGNORE));
            assertMatches('node_modules', subject.fileSystem.files.get(GITIGNORE));
            assertEqual('.gitignore,.kixx/secrets.json', result.files.map(({ path }) => path).join(','));
            assertEqual('created', result.files[1].action);

            // The ignore rule is in place before the key is on disk.
            assert(
                subject.events.indexOf(`write:${ GITIGNORE }`) < subject.events.indexOf(`write:${ SECRETS_FILE }`),
                subject.events.join('\n'),
            );
        });

        it('adds the hash to a Worker that has none', async () => {
            const account = createFakeCloudflareAccount({ scripts: { 'my-site': makeScript([ 'API_KEY' ]) } });
            const subject = makeSubject({ account });
            const result = await subject.run();

            assertEqual('added', result.action);
            assert(account.state.scripts.get('my-site').secrets.has('DEPLOY_KEY_HASH'), 'the hash was not set');
        });

        it('reports a version that is not serving, and a read that failed, without failing', async () => {
            const notDeploying = createFakeCloudflareAccount({
                secretWritesDeploy: false,
                scripts: { 'my-site': makeScript([ 'DEPLOY_KEY_HASH' ]) },
            });

            const first = await makeSubject({ account: notDeploying }).run();

            assertEqual(false, first.deployed);
            assertEqual(false, first.readBackFailed);

            const subject = makeSubject();
            const reads = subject.account.getLatestScriptVersionId;
            let count = 0;

            // The reads before the write succeed; the one after it fails.
            subject.account.getLatestScriptVersionId = async (...args) => {
                count += 1;

                if (count > 2) {
                    throw new CloudflareApiError('API error', { status: 500, method: 'GET', url: SECRETS_URL });
                }

                return reads(...args);
            };

            const second = await subject.run();

            assertEqual(true, second.readBackFailed);
            assertEqual(null, second.versionId);
            assertEqual(null, second.deployed);
            assertEqual(1, writeCalls(subject.account).length);
        });
    });

    describe('refusals, with nothing saved and nothing sent', ({ it }) => {
        function assertNothingDone(subject) {
            assertEqual(0, writeCalls(subject.account).length);
            assertEqual(0, subject.generated.length, 'a key was generated');
            assertEqual(0, subject.events.filter((event) => event.startsWith('write:')).length, 'a file was written');
        }

        it('refuses an environment with no Worker, and names provisioning', async () => {
            const subject = makeSubject({ account: createFakeCloudflareAccount() });
            const error = await catchAsyncError(() => subject.run());

            assertEqual('UsageError', error?.name);
            assertMatches('has no Worker on Cloudflare yet (my-site)', error.message);
            assertMatches('"kixx-dev cloudflare provision -e production"', error.message);
            assertNothingDone(subject);
        });

        it('refuses with exit 22 when the newest version is not the one served, before it reads a secret name', async () => {
            const account = createFakeCloudflareAccount({
                scripts: { 'my-site': { ...makeScript([ 'DEPLOY_KEY_HASH' ], { servedVersion: 'v0' }), versions: [ 'v1', 'v0' ] } },
            });

            const subject = makeSubject({ account });
            const error = await catchAsyncError(() => subject.run());

            assertEqual(22, describeError(error).exitCode);
            assertMatches('or run "kixx-dev deploy -e production --allow-downtime" to replace it.', error.message);
            assertEqual(0, account.callsTo('listScriptSecretNames').length);
            assertNothingDone(subject);
        });

        it('refuses a secrets file whose app, environments, or environment is not an object', async () => {
            const cases = [
                [ { app: 'text' }, '"app"' ],
                [ { app: { environments: [] } }, '"app.environments"' ],
                [ { app: { environments: { production: 'text' } } }, '"app.environments.production"' ],
            ];

            for (const [ data, expected ] of cases) {
                const subject = makeSubject({ files: { [SECRETS_FILE]: JSON.stringify(data) } });
                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => subject.run());

                assertEqual('UsageError', error?.name, expected);
                assertMatches(`the value at ${ expected } is not an object. Nothing was written.`, error.message);
                assertNothingDone(subject);
            }
        });

        it('refuses a project with no cloudflare-config.jsonc, before any request', async () => {
            const subject = makeSubject();

            subject.fileSystem.files.delete(`${ PROJECT }/cloudflare-config.jsonc`);

            const error = await catchAsyncError(() => subject.run());

            assertEqual('UsageError', error?.name);
            assertMatches('This project has no cloudflare-config.jsonc', error.message);
            assertEqual(0, subject.account.calls.length);
            assertNothingDone(subject);
        });

        it('refuses a missing environment or API token, before any request', async () => {
            const noName = makeSubject();
            const noToken = makeSubject({ env: {} });

            const first = await catchAsyncError(() => noName.run({ environment: undefined }));
            const second = await catchAsyncError(() => noToken.run());

            assertMatches('Name the environment with --environment', first.message);
            assertMatches('CLOUDFLARE_API_TOKEN', second.message);
            assertEqual(0, noName.account.calls.length);
            assertEqual(0, noToken.account.calls.length);
        });

        it('saves nothing when the project\'s generateDeployKey() makes no usable pair, and says neither value', async () => {
            const bad = 'sentinel-not-a-hash';
            const subject = makeSubject({ generateDeployKey: async () => ({ key: OLD_KEY, hash: bad }) });
            const error = await catchAsyncError(() => subject.run());

            assertMatches('did not resolve a key and a 64-character lowercase hex hash', error.message);
            assertNotMatches(OLD_KEY, said(error));
            assertNotMatches(bad, said(error));
            assertEqual(0, writeCalls(subject.account).length);
            assertEqual(0, subject.events.filter((event) => event.startsWith('write:')).length);
        });

        it('turns a refused token into guidance, with nothing saved', async () => {
            const subject = makeSubject();

            subject.account.failures.getLatestScriptVersionId = new CloudflareApiError('API error', {
                status: 403,
                method: 'GET',
                url: SECRETS_URL,
                tokenStatus: 'valid',
            });

            const error = await catchAsyncError(() => subject.run());

            assertEqual('UsageError', error?.name);
            assertMatches('The token is missing a permission', error.message);
            assertNotMatches(TOKEN, said(error));
            assertNothingDone(subject);
        });
    });

    describe('a failed secret write', ({ it }) => {
        it('leaves the new key saved, says to run it again, and a second run finishes', async () => {
            const subject = makeSubject({ files: { [SECRETS_FILE]: JSON.stringify({ app: { environments: { production: { deployKey: OLD_KEY } } } }) } });

            subject.account.failures.patchScriptSecrets = {
                once: true,
                error: new CloudflareApiError('API error "boom"', { status: 500, errors: [ { code: 10000, message: 'boom' } ], method: 'PATCH', url: SECRETS_URL }),
            };

            const error = await catchAsyncError(() => subject.run());
            const firstKey = subject.savedKey();

            assertEqual('UsageError', error?.name);
            assertEqual(2, describeError(error).exitCode);
            assertMatches('Cloudflare refused the secret change with HTTP status 500.', error.message);
            assertMatches('The new deploy key is saved in .kixx/secrets.json, and the my-site Worker still has the old key\'s hash.', error.message);
            assertMatches('Run "kixx-dev deploy-key rotate -e production" again to finish', error.message);

            assertEqual(subject.generated[0], firstKey);
            assertNotMatches(firstKey, said(error));
            assertNotMatches(await hashDeployKey(firstKey), said(error));
            assertNotMatches(OLD_KEY, said(error));
            assert(!subject.account.wasSecretTextSent(() => true), 'a secret reached the Worker');

            const result = await subject.run();
            const secondKey = subject.savedKey();
            const secondHash = await hashDeployKey(secondKey);

            assertEqual('replaced', result.action);
            assert(secondKey !== firstKey, 'the second run reused the key');
            assert(subject.account.wasSecretTextSent((text) => text === secondHash), 'the hash of the saved key was not sent');
        });

        it('keeps the token guidance when Cloudflare refuses the token for the write', async () => {
            const subject = makeSubject();

            subject.account.failures.patchScriptSecrets = new CloudflareApiError('API error', {
                status: 403,
                method: 'PATCH',
                url: SECRETS_URL,
                tokenStatus: 'valid',
            });

            const error = await catchAsyncError(() => subject.run());

            assertEqual('UsageError', error?.name);
            assertMatches('The new deploy key is saved in .kixx/secrets.json', error.message);
            assertMatches('The token is missing a permission', error.message);
            assertNotMatches(TOKEN, said(error));
            assertNotMatches(subject.savedKey(), said(error));
        });

        it('says the outcome is unknown when the write gets no answer', async () => {
            const subject = makeSubject();

            subject.account.failures.patchScriptSecrets = new CloudflareUnreachableError('Could not reach Cloudflare.');

            const error = await catchAsyncError(() => subject.run());

            assertEqual('CloudflareUnreachableError', error?.name);
            assertMatches('the my-site Worker may have its hash or may not', error.message);
            assertMatches('Run "kixx-dev deploy-key rotate -e production" again', error.message);
            assertNotMatches('still has', error.message);
        });
    });
});
