import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import runDeploy from '../../../lib/cloudflare/run-deploy.js';
import { GENERATED_CONFIG_FILE_NAME } from '../../../lib/cloudflare/generated-config.js';
import { CLOUDFLARE_CONFIG_TEXT, CLOUDFLARE_TOOLING } from '../../helpers/cloudflare-project.js';
import {
    CONFIG_TEXT,
    DEPLOY_KEY,
    FINGERPRINT,
    HEAD,
    LIVE,
    NEW_BUILD_ID,
    ORIGIN,
    PROJECT,
    RUNNING_BUILD_ID,
    TOKEN,
    makeDeployScenario,
    makePointer,
} from '../../helpers/deploy-scenario.js';


const LOCAL_CHECKS = [
    'git.describeRepository',
    'git.assertCleanWorkingTree',
    'compile',
    'git.listTree',
    'git.assertPushed',
    'bundle',
];

const WORKER_READS = [
    'cf.getLatestScriptVersionId',
    'cf.listScriptDeployments',
    'cf.listScriptSecretNames',
    'cf.getScriptVersion',
    'cf.listDurableObjectNamespaces',
];

const RESULT_KEYS = [
    'environment',
    'origin',
    'branch',
    'worker',
    'dryRun',
    'mode',
    'window',
    'recovery',
    'buildId',
    'previousBuildId',
    'sourceRevision',
    'codeFingerprint',
    'forced',
    'forceReason',
    'publish',
    'upload',
    'secrets',
];

const RELEASE_ID = 'release-of-hash-css-hash-page';

// The running build runs this commit's code.
const SAME_CODE = { [RUNNING_BUILD_ID]: makePointer({ code: { revision: LIVE, fingerprint: FINGERPRINT } }) };


describe('cloudflare/run-deploy', ({ describe }) => {

    describe('a content deploy', ({ it }) => {
        it('publishes content only when the running build runs this commit\'s code, and uploads nothing', async () => {
            const scenario = makeDeployScenario({ builds: SAME_CODE });

            const result = await runDeploy(scenario.args);

            assertEqual([
                ...LOCAL_CHECKS,
                ...WORKER_READS,
                'site.discover',
                `site.getBuild:${ RUNNING_BUILD_ID }`,
                'git.containsCommit',
                'site.getObjectStatus',
                'site.uploadObject:hash-page',
                'site.createRelease',
                `site.assignBuild:${ RUNNING_BUILD_ID }`,
            ].join('\n'), scenario.events.join('\n'));

            assertEqual(0, scenario.account.callsTo('uploadScript').length);
            assertEqual(RESULT_KEYS.join(','), Object.keys(result).join(','));
            assertEqual('content', result.mode);
            assertEqual(null, result.window);
            assertEqual(null, result.recovery);
            assertEqual(null, result.upload);
            assertEqual(RUNNING_BUILD_ID, result.buildId);
            assertEqual(RUNNING_BUILD_ID, result.previousBuildId);
            assertEqual('publish', result.publish.intent);
            assertEqual(RELEASE_ID, result.publish.releaseId);
            assertEqual(false, result.dryRun);
            assert(Object.isFrozen(result) && Object.isFrozen(result.publish), 'the result is frozen');
        });

        it('sends a content-only assignment, and says why nothing is uploaded', async () => {
            const scenario = makeDeployScenario({ builds: SAME_CODE });

            await runDeploy(scenario.args);

            const { assignment } = scenario.site.state.assignments[0];

            assertEqual('publish', assignment.intent);
            assertEqual(FINGERPRINT, assignment.codeFingerprint);
            assertEqual(HEAD, assignment.sourceRevision);
            assertMatches(
                `This commit's code is the code build "${ RUNNING_BUILD_ID }" runs: publishing content only.`,
                scenario.progress.join('\n'),
            );
        });
    });

    describe('a code deploy', ({ it }) => {
        it('stages the content under the new build through the running build, then uploads', async () => {
            const scenario = makeDeployScenario();

            const result = await runDeploy(scenario.args);

            assertEqual([
                ...LOCAL_CHECKS,
                ...WORKER_READS,
                'site.discover',
                `site.getBuild:${ RUNNING_BUILD_ID }`,
                'git.containsCommit',
                `site.getBuild:${ NEW_BUILD_ID }`,
                'site.getObjectStatus',
                'site.uploadObject:hash-page',
                'site.createRelease',
                `site.assignBuild:${ NEW_BUILD_ID }`,
                'cf.uploadScript',
                'cf.getLatestScriptVersionId',
                'cf.listScriptDeployments',
            ].join('\n'), scenario.events.join('\n'));

            assertEqual('code', result.mode);
            assertEqual(null, result.window);
            assertEqual(NEW_BUILD_ID, result.buildId);
            assertEqual(RUNNING_BUILD_ID, result.previousBuildId);
            assertEqual(HEAD, result.sourceRevision);
            assertEqual(FINGERPRINT, result.codeFingerprint);
            assertEqual('prestage', result.publish.intent);
            assertEqual(NEW_BUILD_ID, result.publish.buildId);
        });

        it('sends the pre-stage with the commit\'s code before the upload', async () => {
            const scenario = makeDeployScenario();

            await runDeploy(scenario.args);

            const { buildId, assignment } = scenario.site.state.assignments[0];

            assertEqual(NEW_BUILD_ID, buildId);
            assertEqual(JSON.stringify({
                intent: 'prestage',
                releaseId: RELEASE_ID,
                expectedAssignmentId: null,
                reason: 'publish',
                sourceRevision: HEAD,
                code: { revision: HEAD, fingerprint: FINGERPRINT },
            }), JSON.stringify(assignment));

            assert(
                scenario.events.indexOf(`site.assignBuild:${ NEW_BUILD_ID }`) < scenario.events.indexOf('cf.uploadScript'),
                'the assignment precedes the upload',
            );
        });

        it('binds each R2 bucket, one only the config declares included, and asks for none (DATA-2)', async () => {
            const buckets = {
                files: { bucketName: 'my-site-files' },
                reports: { bindingName: 'REPORTS_BUCKET', bucketName: 'my-site-reports' },
            };
            const configText = CLOUDFLARE_CONFIG_TEXT
                .replace('replace-with-key-value-namespace-id', 'kv-key-value-id')
                .replace('replace-with-content-namespace-id', 'kv-content-id')
                .replace('"WORKER": { "name": "my-site" },', `$&\n"ALBUMS": ${ JSON.stringify({ buckets }) },`);
            const scenario = makeDeployScenario({ configText });
            const core = await CLOUDFLARE_TOOLING.tooling.readInstallation();
            const { configDefaults } = core.targets.cloudflare;

            const installation = {
                ...core,
                r2Buckets: [ { owner: 'albums', configMap: 'ALBUMS.buckets', shared: [] } ],
                targets: {
                    cloudflare: {
                        configDefaults: { ...configDefaults, ALBUMS: { buckets: { files: { bindingName: 'FILES_BUCKET' } } } },
                    },
                },
            };
            const { tooling } = scenario.args;

            await runDeploy({
                ...scenario.args,
                tooling: { ...tooling, tooling: { ...tooling.tooling, readInstallation: async () => installation } },
            });

            const [ , upload ] = scenario.account.callsTo('uploadScript')[0].args;

            assertEqual(JSON.stringify([
                { type: 'r2_bucket', name: 'FILES_BUCKET', bucket_name: 'my-site-files' },
                { type: 'r2_bucket', name: 'REPORTS_BUCKET', bucket_name: 'my-site-reports' },
            ]), JSON.stringify(upload.metadata.bindings.filter(({ type }) => type === 'r2_bucket')));
            assertEqual(0, scenario.account.calls.filter(({ method }) => /R2/.test(method)).length);
        });

        it('uploads once, with strict inheritance, the build id, and a binding for each secret', async () => {
            const scenario = makeDeployScenario({
                files: { [`${ PROJECT }/.env.production`]: 'SITE_NAME=My Site\nENVIRONMENT=ignored\n' },
            });

            const result = await runDeploy(scenario.args);

            const uploads = scenario.account.callsTo('uploadScript');
            const [ name, upload, options ] = uploads[0].args;
            const describeBinding = ({ type, name: bindingName, text }) => `${ type } ${ bindingName }${ text ? `=${ text }` : '' }`;

            assertEqual(1, uploads.length);
            assertEqual('my-site', name);
            assertEqual('strict', options.bindingsInherit);
            assertEqual('cloudflare-server.js', upload.metadata.main_module);
            assertEqual([
                'inherit API_KEY',
                `plain_text BRANCH=main`,
                `plain_text BUILD_ID=${ NEW_BUILD_ID }`,
                'durable_object_namespace CA_STORE_DURABLE_OBJECT',
                'kv_namespace CA_STORE_KV_STORE',
                'inherit DEPLOY_KEY_HASH',
                'plain_text ENVIRONMENT=production',
                'kv_namespace KEY_VALUE_STORE',
                'plain_text SITE_NAME=My Site',
            ].join('\n'), upload.metadata.bindings.map(describeBinding).join('\n'));
            assertEqual(
                `kixx-dev deploy: ${ HEAD.slice(0, 12) } build ${ NEW_BUILD_ID }`,
                upload.metadata.annotations['workers/message'],
            );
            assert(!upload.metadata.bindings.some(({ type }) => type === 'secret_text'), 'no secret_text binding');

            assertEqual('BRANCH,BUILD_ID,ENVIRONMENT,SITE_NAME', result.upload.plainText.join(','));
            assertEqual(2, result.upload.moduleCount);
        });

        it('leaves the Worker serving the new build with every secret', async () => {
            const scenario = makeDeployScenario();

            const result = await runDeploy(scenario.args);

            const served = scenario.servedVersion();

            assertEqual(NEW_BUILD_ID, served.bindings.find(({ name }) => name === 'BUILD_ID').text);
            assertEqual('API_KEY,DEPLOY_KEY_HASH', [ ...scenario.account.state.scripts.get('my-site').secrets ].sort().join(','));
            assertEqual(served.id, result.upload.versionId);
            assertEqual(true, result.upload.deployed);
            assertEqual(false, result.upload.readBackFailed);
            assertEqual('2026-12-01', result.upload.compatibilityDate);
            assertEqual(
                JSON.stringify([ { className: 'ContentAddressableIndexStore', bindingName: 'CA_STORE_DURABLE_OBJECT', status: 'present' } ]),
                JSON.stringify(result.upload.durableObjects),
            );
        });

        it('carries a secret the project doesn\'t declare, and reports it', async () => {
            const scenario = makeDeployScenario({ workerSecrets: [ 'API_KEY', 'DEPLOY_KEY_HASH', 'LEGACY_TOKEN' ] });

            const result = await runDeploy(scenario.args);

            const [ , upload ] = scenario.account.callsTo('uploadScript')[0].args;

            assert(upload.metadata.bindings.some(({ type, name }) => type === 'inherit' && name === 'LEGACY_TOKEN'), 'inherited');
            assertEqual('API_KEY,DEPLOY_KEY_HASH,LEGACY_TOKEN', result.secrets.inherited.join(','));
            assertEqual('LEGACY_TOKEN', result.secrets.extra.join(','));
            assert(scenario.account.state.scripts.get('my-site').secrets.has('LEGACY_TOKEN'), 'the secret is kept');
        });

        it('uploads the code of a running build that has no content assigned, or no code recorded', async () => {
            const noPointer = makeDeployScenario({ builds: {} });
            const noCode = makeDeployScenario({ builds: { [RUNNING_BUILD_ID]: makePointer({ code: null }) } });

            const first = await runDeploy(noPointer.args);
            const second = await runDeploy(noCode.args);

            assertEqual('code', first.mode);
            assertEqual(0, noPointer.git.calls.containsCommit.length);
            assertMatches('is running with no content assigned', noPointer.progress.join('\n'));
            assertEqual('code', second.mode);
            assertMatches('has no code recorded', noCode.progress.join('\n'));
        });

        it('deploys unchanged code under a given build id', async () => {
            const scenario = makeDeployScenario({ builds: SAME_CODE, args: { buildId: 'rebuild-2' } });

            const result = await runDeploy(scenario.args);

            assertEqual('code', result.mode);
            assertEqual('rebuild-2', result.buildId);
            assertEqual('rebuild-2', scenario.servedVersion().bindings.find(({ name }) => name === 'BUILD_ID').text);
        });

        it('records a carry-forward when the new build serves the Release the running build serves', async () => {
            const scenario = makeDeployScenario({ builds: { [RUNNING_BUILD_ID]: makePointer({ releaseId: RELEASE_ID }) } });

            const result = await runDeploy(scenario.args);

            assertEqual('carry-forward', result.publish.reason);
            assertEqual('carry-forward', scenario.site.state.assignments[0].assignment.reason);
        });

        it('does not fail when Cloudflare fails the read after the upload', async () => {
            const scenario = makeDeployScenario();
            const upload = scenario.account.uploadScript;

            // The read-back is the first request after the upload.
            scenario.account.uploadScript = async (...args) => {
                const answer = await upload(...args);

                scenario.account.failures.getLatestScriptVersionId = makeCloudflareError(500);

                return answer;
            };

            const result = await runDeploy(scenario.args);

            assertEqual(null, result.upload.versionId);
            assertEqual(null, result.upload.deployed);
            assertEqual(true, result.upload.readBackFailed);
            assertMatches('the new version\'s id is not known', scenario.progress.join('\n'));
        });

        it('reports each phase as it starts', async () => {
            const scenario = makeDeployScenario();

            await runDeploy(scenario.args);

            const served = scenario.servedVersion();

            assertEqual([
                'Checking the git repository.',
                'Compiling the content.',
                'Checking that the commit is on the branch "main" of the git remote "origin".',
                'Bundling the Worker.',
                'Bundled 2 modules.',
                'Reading the my-site Worker from Cloudflare.',
                `Connecting to the "production" environment at ${ ORIGIN }.`,
                'Checking the commit against what the site is serving.',
                `This commit's code differs from the code build "${ RUNNING_BUILD_ID }" runs: staging the content for a new build, then uploading the code.`,
                'Comparing the content with what the server stores.',
                'Uploading 1 content object and creating the Release.',
                `Assigning Release ${ RELEASE_ID } to build "${ NEW_BUILD_ID }".`,
                'Uploading 2 modules to the my-site Worker.',
                `The code is uploaded as version ${ served.id }.`,
            ].join('\n'), scenario.progress.join('\n'));
        });
    });

    describe('--force', ({ it }) => {
        it('overrides only the "contains the live commit" check, and records the reason', async () => {
            const scenario = makeDeployScenario({
                contained: false,
                args: { force: true, forceReason: 'Replacing a Studio edit.' },
            });

            const result = await runDeploy(scenario.args);

            assertEqual(true, result.forced);
            assertEqual('Replacing a Studio edit.', result.forceReason);
            assertEqual(true, scenario.site.state.assignments[0].assignment.force);
            assertEqual('Replacing a Studio edit.', scenario.site.state.assignments[0].assignment.forceReason);
        });

        it('records nothing when the check passes', async () => {
            const scenario = makeDeployScenario({ args: { force: true, forceReason: 'Not needed.' } });

            const result = await runDeploy(scenario.args);

            assertEqual(false, result.forced);
            assertEqual(null, result.forceReason);
            assertEqual(undefined, scenario.site.state.assignments[0].assignment.force);
        });
    });

    describe('a class the environment marks deleted', ({ it }) => {
        const configText = CONFIG_TEXT.replace(
            '"WORKER": { "name": "my-site" }',
            '"WORKER": { "name": "my-site", "deletedDurableObjects": [ "JobQueueStore" ] }',
        );
        const durableObjectNamespaces = [ 'ContentAddressableIndexStore', 'JobQueueStore' ].map((className, index) => ({
            id: `do-${ index }`,
            class: className,
            name: `my-site_${ className }`,
            script: 'my-site',
            use_sqlite: true,
        }));
        const classesOf = ({ account }) => account.state.durableObjectNamespaces.map((namespace) => namespace.class).join(',');
        const WARNING = 'permanently delete the Durable Object class JobQueueStore of the my-site Worker, and everything it stored';

        it('is deleted with everything it stored, and reported as absent by the next deploy (CF-2)', async () => {
            const scenario = makeDeployScenario({ configText, account: { durableObjectNamespaces } });

            const first = await runDeploy(scenario.args);

            assertEqual('[{"className":"JobQueueStore","status":"deleted"}]', JSON.stringify(first.upload.deletedDurableObjects));
            assertEqual('ContentAddressableIndexStore', first.upload.durableObjects.map(({ className }) => className).join(','));
            assertEqual('ContentAddressableIndexStore', classesOf(scenario));

            // Said before the first write.
            const warned = scenario.progress.findIndex((message) => message.includes(`will ${ WARNING }`));
            const uploading = scenario.progress.findIndex((message) => message.startsWith('Uploading'));

            assert(warned !== -1 && warned < uploading, 'the warning comes before the upload');

            const said = scenario.progress.length;
            const second = await runDeploy({ ...scenario.args, buildId: 'build-again' });

            assertEqual('[{"className":"JobQueueStore","status":"absent"}]', JSON.stringify(second.upload.deletedDurableObjects));
            assertEqual('ContentAddressableIndexStore', classesOf(scenario));
            assertEqual(false, scenario.progress.slice(said).some((message) => message.includes('permanently delete')));

            // Only the deploy that had a class to delete asked Cloudflare to.
            const uploadedExports = scenario.account.state.scripts.get('my-site').uploads.map(({ metadata }) => Object.keys(metadata.exports).join(','));

            assertEqual('ContentAddressableIndexStore,JobQueueStore|ContentAddressableIndexStore', uploadedExports.join('|'));
        });

        it('is only announced by a dry run', async () => {
            const scenario = makeDeployScenario({ configText, account: { durableObjectNamespaces }, args: { dryRun: true } });

            const result = await runDeploy(scenario.args);

            assertEqual('[{"className":"JobQueueStore","status":"pending"}]', JSON.stringify(result.upload.deletedDurableObjects));
            assert(scenario.progress.some((message) => message.includes(`would ${ WARNING }`)));
            assertEqual(0, scenario.writes().length);
            assertEqual('ContentAddressableIndexStore,JobQueueStore', classesOf(scenario));
        });

        it('stops the deploy with Cloudflare\'s 100402 while no entry names it', async () => {
            const scenario = makeDeployScenario({ account: { durableObjectNamespaces } });
            let error = null;

            try {
                await runDeploy(scenario.args);
            } catch (caught) {
                error = caught;
            }

            assertMatches('environments.production.WORKER.deletedDurableObjects', error?.message);
            assertMatches('permanently deletes the class and everything it stored', error.message);
            assertEqual('ContentAddressableIndexStore,JobQueueStore', classesOf(scenario));
        });
    });

    describe('--dry-run', ({ it }) => {
        it('reports a content deploy and writes nothing', async () => {
            const scenario = makeDeployScenario({ builds: SAME_CODE, args: { dryRun: true } });

            const result = await runDeploy(scenario.args);

            assertEqual(0, scenario.writes().length);
            assertEqual(true, result.dryRun);
            assertEqual('content', result.mode);
            assertEqual(null, result.upload);
            assertEqual(true, result.publish.dryRun);
            assertEqual(null, result.publish.releaseId);
        });

        it('reports a code deploy with the upload it would send, and writes nothing', async () => {
            const scenario = makeDeployScenario({
                args: { dryRun: true },
                account: { durableObjectNamespaces: [] },
            });

            const result = await runDeploy(scenario.args);

            assertEqual(0, scenario.writes().length);
            assertEqual('code', result.mode);
            assertEqual(NEW_BUILD_ID, result.buildId);
            assertEqual(true, result.publish.dryRun);
            assertEqual('prestage', result.publish.intent);
            assertEqual(null, result.upload.versionId);
            assertEqual(false, result.upload.deployed);
            assertEqual(2, result.upload.moduleCount);
            assertEqual('pending', result.upload.durableObjects[0].status);
            assertEqual(RUNNING_BUILD_ID, scenario.servedVersion().bindings.find(({ name }) => name === 'BUILD_ID').text);
        });

        it('still writes the generated config file, for the selected environment only', async () => {
            const scenario = makeDeployScenario({ args: { dryRun: true } });

            await runDeploy(scenario.args);

            const text = scenario.fileSystem.files.get(`${ PROJECT }/${ GENERATED_CONFIG_FILE_NAME }`);

            assertMatches('// Generated from cloudflare-config.jsonc by "kixx-dev deploy".', text);
            assertMatches('"production"', text);
        });
    });

    describe('what a run says', ({ it }) => {
        it('holds neither the API token nor the deploy key, in any mode', async () => {
            const scenarios = [
                makeDeployScenario(),
                makeDeployScenario({ builds: SAME_CODE }),
                makeDeployScenario({ worker: 'placeholder' }),
                makeDeployScenario({ args: { dryRun: true } }),
            ];

            for (const scenario of scenarios) {
                // eslint-disable-next-line no-await-in-loop
                const result = await runDeploy(scenario.args);
                const said = scenario.everythingSaid(result);

                assert(!said.includes(TOKEN), `${ result.mode }: the token`);
                assert(!said.includes(DEPLOY_KEY), `${ result.mode }: the deploy key`);

                for (const [ filepath, text ] of scenario.fileSystem.files) {
                    assert(!String(text).includes(TOKEN) && !String(text).includes(DEPLOY_KEY), filepath);
                }
            }
        });

        it('never reads a secret\'s text from the version the Worker serves', async () => {
            const sentinel = `sentinel-secret-text-${ Math.random().toString(16).slice(2) }`;
            const scenario = makeDeployScenario();
            const read = scenario.account.getScriptVersion;

            // What Cloudflare's schema allows, and the real client strips.
            scenario.account.getScriptVersion = async (...args) => {
                const version = await read(...args);

                for (const binding of version.resources.bindings) {
                    if (binding.type === 'secret_text') {
                        binding.text = sentinel;
                    }
                }

                return version;
            };

            const result = await runDeploy(scenario.args);

            assert(!scenario.everythingSaid(result).includes(sentinel), 'what was said');
            assert(!JSON.stringify(scenario.account.callsTo('uploadScript')).includes(sentinel), 'the upload');
        });
    });
});


function makeCloudflareError(status) {
    const error = new Error(`Unexpected HTTP status ${ status }`);

    error.name = 'CloudflareApiError';
    error.status = status;
    error.errors = [];

    return error;
}
