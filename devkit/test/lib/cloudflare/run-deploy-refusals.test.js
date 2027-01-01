import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import runDeploy from '../../../lib/cloudflare/run-deploy.js';
import CloudflareApiError from '../../../lib/cloudflare/cloudflare-api-error.js';
import { CloudflareUnreachableError } from '../../../lib/cloudflare/errors.js';
import { describeError } from '../../../lib/exit-codes.js';
import PublishingApiError from '../../../lib/publishing/publishing-api-error.js';
import {
    CONFIG_TEXT,
    DEPLOY_KEY,
    HEAD,
    NEW_BUILD_ID,
    ORIGIN,
    PROJECT,
    RUNNING_BUILD_ID,
    TOKEN,
    catchAsyncError,
    makeDeployScenario,
    makePointer,
} from '../../helpers/deploy-scenario.js';


const OTHER_COMMIT = 'c'.repeat(40);

const UPLOAD_URL = 'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-site';


describe('cloudflare/run-deploy, refusals', ({ describe }) => {

    describe('before any request', ({ it }) => {
        it('refuses a build id the project\'s Kixx does not accept, given or generated', async () => {
            const given = makeDeployScenario({ args: { buildId: '.hidden' } });
            const generated = makeDeployScenario({ args: { generateUniqueId: () => 'a..b' } });

            const givenError = await catchAsyncError(() => runDeploy(given.args));
            const generatedError = await catchAsyncError(() => runDeploy(generated.args));

            assertEqual('UsageError', givenError?.name);
            assertMatches('The --build-id value ".hidden" is not a build id.', givenError.message);
            assertEqual(0, given.events.length);

            assertEqual('UsageError', generatedError?.name);
            assertMatches('kixx-dev generated the build id', generatedError.message);
            assertMatches('Pass --build-id <id> to choose one.', generatedError.message);
            assertEqual(0, generated.events.length);
        });

        it('refuses an environment with no site origin, no deploy key, or no API token', async () => {
            const cases = [
                [ { args: { config: { app: { environments: { production: { branch: 'main' } } } } } }, 'No site origin is recorded' ],
                [ { args: { env: { CLOUDFLARE_API_TOKEN: TOKEN } } }, 'No deploy key for the "production" environment' ],
                [ { args: { env: { KIXX_DEPLOY_KEY: DEPLOY_KEY } } }, 'CLOUDFLARE_API_TOKEN' ],
            ];

            for (const [ options, expected ] of cases) {
                const scenario = makeDeployScenario(options);
                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => runDeploy(scenario.args));

                assertEqual('UsageError', error?.name, expected);
                assertMatches(expected, error.message);
                assertEqual(0, scenario.events.length, expected);
            }
        });

        it('refuses a dirty working tree (15) and a commit that is not pushed (16)', async () => {
            const dirty = makeDeployScenario({ dirty: true });
            const unpushed = makeDeployScenario({ pushed: false });

            const dirtyError = await catchAsyncError(() => runDeploy(dirty.args));
            const unpushedError = await catchAsyncError(() => runDeploy(unpushed.args));

            assertEqual(15, describeError(dirtyError).exitCode);
            assertEqual('git.describeRepository,git.assertCleanWorkingTree', dirty.events.join(','));
            assertEqual(16, describeError(unpushedError).exitCode);
            assert(!unpushed.events.includes('bundle'), 'bundled an unpushed commit');
            assertEqual(0, unpushed.events.filter((event) => /^(?:cf|site)\./.test(event)).length);
        });

        it('refuses content with problems (10)', async () => {
            const scenario = makeDeployScenario({
                problems: [ { code: 'template-syntax-error', filepath: 'pages/about/page.html', message: 'Failed to close block', page: '/about' } ],
            });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('ContentCheckFailed', error?.code);
            assertEqual(10, describeError(error).exitCode);
            assertEqual(0, scenario.events.filter((event) => /^(?:cf|site)\./.test(event)).length);
        });

        it('refuses a KV namespace with no recorded id, before it bundles', async () => {
            const scenario = makeDeployScenario({ worker: 'running' });
            const placeholder = makeDeployScenario({
                configText: scenario.fileSystem.files.get(`${ PROJECT }/cloudflare-config.jsonc`)
                    .replace('kv-content-id', 'replace-with-content-namespace-id'),
            });

            const error = await catchAsyncError(() => runDeploy(placeholder.args));

            assertEqual('UsageError', error?.name);
            assertMatches('kixx-dev cloudflare provision -e production', error.message);
            assert(!placeholder.events.includes('bundle'), 'bundled');
            assertEqual(0, placeholder.events.filter((event) => /^(?:cf|site)\./.test(event)).length);
        });

        it('refuses a .env name that is reserved, and a WORKER_VERSION key kixx-dev does not send', async () => {
            const reserved = makeDeployScenario({ files: { [`${ PROJECT }/.env.production`]: 'BUILD_ID=mine\n' } });
            const base = makeDeployScenario();
            const setting = makeDeployScenario({
                configText: base.fileSystem.files.get(`${ PROJECT }/cloudflare-config.jsonc`)
                    .replace('"WORKER": { "name": "my-site" },', '"WORKER": { "name": "my-site" }, "WORKER_VERSION": { "tags": [] },'),
            });

            const reservedError = await catchAsyncError(() => runDeploy(reserved.args));
            const settingError = await catchAsyncError(() => runDeploy(setting.args));

            assertEqual('UsageError', reservedError?.name);
            assertMatches('BUILD_ID', reservedError.message);
            assertEqual('UsageError', settingError?.name);
            assertMatches('environments.production.WORKER_VERSION.tags', settingError.message);
            assert(!setting.events.includes('bundle'), 'bundled');
        });

        it('refuses modules that can\'t be bundled (23), after it wrote the generated config', async () => {
            const scenario = makeDeployScenario({ bundleFails: true });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('BundleError', error?.name);
            assertEqual('BundleFailed', error.code);
            assertEqual(23, describeError(error).exitCode);
            assertEqual(1, error.data.diagnostics.length);
            assert(scenario.fileSystem.files.has(`${ PROJECT }/cloudflare-config.generated.js`), 'the generated config');
            assertEqual(0, scenario.events.filter((event) => /^(?:cf|site)\./.test(event)).length);
        });
    });

    describe('from what the Worker serves, before any write', ({ it }) => {
        it('refuses an environment with no Worker, and names provision', async () => {
            const scenario = makeDeployScenario({ worker: 'none' });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('UsageError', error?.name);
            assertMatches('has no Worker on Cloudflare yet (my-site)', error.message);
            assertMatches('"kixx-dev cloudflare provision -e production"', error.message);
            assertEqual(0, scenario.writes().length);
            assertEqual(0, scenario.site.requests().length);
        });

        it('refuses a Worker that has no version, and names provision', async () => {
            const scenario = makeDeployScenario({
                account: { scripts: { 'my-site': { versions: [], deployments: [], secrets: [] } }, durableObjectNamespaces: [] },
            });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('UsageError', error?.name);
            assertMatches('"kixx-dev cloudflare provision -e production"', error.message);
            assertEqual(0, scenario.writes().length);
            assertEqual(0, scenario.site.requests().length);
        });

        it('refuses a Worker whose newest version is not the one it serves (22)', async () => {
            const scenario = makeDeployScenario();
            const script = scenario.account.state.scripts.get('my-site');

            // Someone uploaded a version and did not deploy it.
            script.versions.unshift('v2');
            script.versionRecords.set('v2', { ...script.versionRecords.get('v1'), id: 'v2' });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('WorkerVersionNotDeployed', error?.code);
            assertEqual(22, describeError(error).exitCode);
            assertMatches('In the Cloudflare dashboard, deploy the newest version, then run this again.', error.message);
            assertMatches('Or run this again with --allow-downtime', error.message);
            assertEqual(0, scenario.writes().length);
            assertEqual(0, scenario.site.requests().length);
            assert(!scenario.events.includes('cf.listScriptSecretNames'), 'read the secret names');
        });

        it('refuses a Worker that lacks a required secret, and names each one and provision', async () => {
            const scenario = makeDeployScenario({ workerSecrets: [ 'API_KEY' ] });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('UsageError', error?.name);
            assertMatches('lacks a secret the app requires: DEPLOY_KEY_HASH.', error.message);
            assertMatches('"kixx-dev cloudflare provision -e production"', error.message);
            assertEqual(0, scenario.writes().length);
            assertEqual(0, scenario.site.requests().length);
        });

        it('refuses a .env name the Worker has as a secret', async () => {
            const scenario = makeDeployScenario({
                workerSecrets: [ 'API_KEY', 'DEPLOY_KEY_HASH', 'LEGACY_TOKEN' ],
                files: { [`${ PROJECT }/.env.production`]: 'LEGACY_TOKEN=plain\n' },
            });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('UsageError', error?.name);
            assertMatches('LEGACY_TOKEN', error.message);
            assertNotMatches('plain', error.message);
            assertEqual(0, scenario.writes().length);
            assertEqual(0, scenario.site.requests().length);
        });

        it('turns a refused token into guidance that never holds the token', async () => {
            const scenario = makeDeployScenario();

            scenario.account.failures.getLatestScriptVersionId = new CloudflareApiError('API error', {
                status: 403,
                method: 'GET',
                url: `${ UPLOAD_URL }/versions`,
                tokenStatus: 'valid',
            });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('UsageError', error?.name);
            assertMatches('missing a permission', error.message);
            assertMatches(`${ PROJECT }/.kixx/secrets.json`, error.message);
            assert(!error.message.includes(TOKEN), 'the message holds the token');
        });
    });

    describe('from what the site answers, before any write', ({ it }) => {
        it('refuses --build-id equal to the running build', async () => {
            const scenario = makeDeployScenario({ args: { buildId: RUNNING_BUILD_ID } });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('UsageError', error?.name);
            assertMatches(`Build "${ RUNNING_BUILD_ID }" is already running`, error.message);
            assertMatches('Leave --build-id out to publish content to it', error.message);
            assertEqual(0, scenario.writes().length);
        });

        it('refuses a commit that does not contain the live commit (17), and --force overrides only that', async () => {
            const refused = makeDeployScenario({ contained: false });
            const forcedDirty = makeDeployScenario({
                contained: false,
                dirty: true,
                args: { force: true, forceReason: 'Replacing a Studio edit.' },
            });

            const error = await catchAsyncError(() => runDeploy(refused.args));
            const dirtyError = await catchAsyncError(() => runDeploy(forcedDirty.args));

            assertEqual('LiveCommitNotContained', error?.code);
            assertEqual(17, describeError(error).exitCode);
            assertEqual(0, refused.writes().length);
            assertEqual(15, describeError(dirtyError).exitCode);
        });

        it('refuses a build id that already names other code (20)', async () => {
            const scenario = makeDeployScenario({
                builds: {
                    [RUNNING_BUILD_ID]: makePointer(),
                    'build-2': makePointer({ code: { revision: OTHER_COMMIT, fingerprint: `kxfp1:${ '9'.repeat(64) }` } }),
                },
                args: { buildId: 'build-2' },
            });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('BuildCodeMismatch', error?.code);
            assertEqual(20, describeError(error).exitCode);
            assertEqual(0, scenario.writes().length);
        });

        it('refuses a running build that can\'t be reached, is overloaded, or fails, and names --allow-downtime', async () => {
            const cases = [
                [ null, 'ServerUnreachableError', 'Could not reach' ],
                [ 503, 'ServerOverloadedError', 'is overloaded' ],
                [ 500, 'UsageError', 'answered with HTTP status 500' ],
            ];

            for (const [ status, name, expected ] of cases) {
                const scenario = makeDeployScenario({ siteFailures: { discover: makeApiError(status) } });
                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => runDeploy(scenario.args));

                assertEqual(name, error?.name, expected);
                assertMatches(expected, error.message);
                assertMatches('The running build could not take the content, so nothing was changed.', error.message);
                assertMatches('To deploy anyway, run this again with --allow-downtime, which uploads the code first.', error.message);
                assertMatches('Or roll the Worker back to an earlier version in the Cloudflare dashboard, then deploy with --allow-downtime.', error.message);
                assertEqual(2, describeError(error).exitCode, expected);
                assertEqual(0, scenario.writes().length, expected);
            }
        });

        it('refuses a rejected deploy key as a publish does, with no recovery advice', async () => {
            const scenario = makeDeployScenario({ siteFailures: { getBuild: makeApiError(401) } });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('DeployKeyRejectedError', error?.name);
            assertNotMatches('roll the Worker back', error.message);
            assertNotMatches('--allow-downtime', error.message);
            assert(!error.message.includes(DEPLOY_KEY), 'the message holds the deploy key');
            assertEqual(0, scenario.writes().length);
        });

        it('refuses when the site reports another build than the Worker serves', async () => {
            const scenario = makeDeployScenario({ readRunningBuildId: () => 'build-elsewhere' });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('UsageError', error?.name);
            assertMatches(`reports build "build-elsewhere", and the my-site Worker serves build "${ RUNNING_BUILD_ID }"`, error.message);
            assertMatches('app.environments.production.origin in .kixx/config.json', error.message);
            assertEqual(0, scenario.writes().length);
        });
    });

    describe('WORKER.deletedDurableObjects', ({ it }) => {
        it('is refused before any request', async () => {
            const scenario = makeDeployScenario({
                configText: CONFIG_TEXT.replace(
                    '"WORKER": { "name": "my-site" }',
                    '"WORKER": { "name": "my-site", "deletedDurableObjects": [ "ContentAddressableIndexStore" ] }',
                ),
            });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('UsageError', error?.name);
            assertMatches('environments.production.WORKER.deletedDurableObjects', error.message);
            assertEqual(0, scenario.events.filter((event) => event.startsWith('cf.')).length);
        });
    });

    describe('an upload Cloudflare refuses', ({ it }) => {
        const cases = [
            [ 10057, 'binding API_KEY cannot be inherited', 'can no longer be carried over' ],
            [ 100402, 'exports reconciliation failed', 'environments.production.WORKER.deletedDurableObjects in cloudflare-config.jsonc' ],
            [ 10021, 'Uncaught Error: boom', 'failed Cloudflare\'s validation' ],
        ];

        it('says what Cloudflare said, that the content is staged, and that nothing live changed', async () => {
            for (const [ code, message, expected ] of cases) {
                const scenario = makeDeployScenario();

                scenario.account.failures.uploadScript = makeUploadRefusal(code, message);

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => runDeploy(scenario.args));

                assertEqual('UsageError', error?.name, String(code));
                assertEqual(2, describeError(error).exitCode);
                assertMatches(expected, error.message);
                assertMatches(`Cloudflare error ${ code }: ${ message }`, error.message);
                assertMatches(
                    `The content is staged under build "${ NEW_BUILD_ID }", the site still serves build "${ RUNNING_BUILD_ID }", and nothing live changed.`,
                    error.message,
                );
                assertMatches('Running "kixx-dev deploy -e production" again is safe.', error.message);

                assertEqual('v1', scenario.servedVersion().id, String(code));
                assertEqual(1, scenario.account.callsTo('uploadScript').length, 'the upload is never retried');
                assertEqual(HEAD, scenario.site.state.builds.get(NEW_BUILD_ID).liveSourceRevision);
            }
        });

        it('says the Worker is as it was when the code goes first', async () => {
            const scenario = makeDeployScenario({ worker: 'placeholder', builds: {} });

            scenario.account.failures.uploadScript = makeUploadRefusal(10021, 'Uncaught Error: boom');

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('UsageError', error?.name);
            assertMatches('Nothing was uploaded and nothing was published: the my-site Worker is as it was.', error.message);
            assertNotMatches('is staged', error.message);
            assertEqual(0, scenario.site.requests().length);
        });

        it('is refused by the fake account itself when a secret is gone', async () => {
            const scenario = makeDeployScenario();
            const publish = scenario.site.createClient;

            // Someone deletes a secret after kixx-dev read the Worker.
            scenario.site.createClient = () => {
                scenario.account.state.scripts.get('my-site').secrets.delete('API_KEY');
                return publish();
            };

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('UsageError', error?.name);
            assertMatches('Cloudflare error 10057', error.message);
            assertEqual('v1', scenario.servedVersion().id);
        });

        it('says the outcome is unknown when the upload gets no answer', async () => {
            const scenario = makeDeployScenario();

            scenario.account.failures.uploadScript = new CloudflareUnreachableError('Could not reach Cloudflare.');

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('CloudflareUnreachableError', error?.name);
            assertMatches('the code may or may not be live', error.message);
            assertMatches(`The content is staged under build "${ NEW_BUILD_ID }".`, error.message);
            assertNotMatches('nothing live changed', error.message);
        });

        it('says what is live, and keeps the token guidance, when Cloudflare refuses the token for the upload', async () => {
            for (const status of [ 401, 403 ]) {
                const scenario = makeDeployScenario();

                scenario.account.failures.uploadScript = new CloudflareApiError('API error "Authentication error"', {
                    status,
                    errors: [ { code: 10000, message: 'Authentication error' } ],
                    method: 'PUT',
                    url: UPLOAD_URL,
                    tokenStatus: status === 401 ? 'invalid' : 'valid',
                });

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => runDeploy(scenario.args));

                assertEqual('UsageError', error?.name, String(status));
                assertEqual(2, describeError(error).exitCode);
                assertMatches(
                    `The content is staged under build "${ NEW_BUILD_ID }", the site still serves build "${ RUNNING_BUILD_ID }", and nothing live changed.`,
                    error.message,
                );
                assertMatches('Running "kixx-dev deploy -e production" again is safe.', error.message);

                // The guidance, with where the token came from.
                assertMatches(
                    status === 401 ? 'Cloudflare rejected the API token.' : 'The token is missing a permission',
                    error.message,
                );
                assertMatches('The token came from the CLOUDFLARE_API_TOKEN environment variable', error.message);
                assertMatches('Manage tokens at', error.message);
                assertNotMatches(TOKEN, scenario.everythingSaid(null, error));

                assertEqual('v1', scenario.servedVersion().id, String(status));
                assertEqual(1, scenario.account.callsTo('uploadScript').length, 'the upload is never retried');
                assertEqual(HEAD, scenario.site.state.builds.get(NEW_BUILD_ID).liveSourceRevision);
            }
        });

        it('says the Worker is as it was when Cloudflare refuses the token and the code goes first', async () => {
            const scenario = makeDeployScenario({ worker: 'placeholder', builds: {} });

            scenario.account.failures.uploadScript = new CloudflareApiError('API error "Authentication error"', {
                status: 403,
                errors: [ { code: 10000, message: 'Authentication error' } ],
                method: 'PUT',
                url: UPLOAD_URL,
                tokenStatus: 'valid',
            });

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assertEqual('UsageError', error?.name);
            assertMatches('Nothing was uploaded and nothing was published: the my-site Worker is as it was.', error.message);
            assertMatches('The token is missing a permission', error.message);
            assertNotMatches('is staged', error.message);
        });

        it('leaves any other failure of Cloudflare as it is', async () => {
            const scenario = makeDeployScenario();
            const failure = makeUploadRefusal(10000, 'Something else');

            scenario.account.failures.uploadScript = failure;

            const error = await catchAsyncError(() => runDeploy(scenario.args));

            assert(error === failure, 'the same error');
        });
    });
});


function makeUploadRefusal(code, message) {
    return new CloudflareApiError(`API error "${ message }"`, {
        status: 400,
        errors: [ { code, message } ],
        method: 'PUT',
        url: UPLOAD_URL,
    });
}

// What the real client throws: `status` is null for a request that got no
// answer.
function makeApiError(status) {
    return new PublishingApiError(`Publishing API returned HTTP ${ status }`, {
        status,
        errors: [],
        method: 'GET',
        url: `${ ORIGIN }/publishing-api/v1/`,
        attempts: 1,
    });
}
