import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertUndefined } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    DEFAULT_COMPATIBILITY_DATE,
    MODULE_CONTENT_TYPE,
    buildWorkerUpload,
    readWorkerVersionSettings,
} from '../../../lib/cloudflare/worker-upload.js';
import { PLACEHOLDER_COMPATIBILITY_DATE, buildPlaceholderUpload } from '../../../lib/cloudflare/provision/worker.js';
import { readServedWorker } from '../../../lib/cloudflare/worker-secrets.js';
import { CONFIG_FILEPATH, makeCloudflareModel } from '../../helpers/cloudflare-model.js';
import createFakeCloudflareAccount from '../../helpers/fake-cloudflare-account.js';


const BUILD_ID = '2026-12-09T10-00-00Z-4fK9aB2c';
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

const PACKAGED = Object.freeze({
    mainModule: 'cloudflare-server.js',
    modules: [
        { name: 'cloudflare-server.js', content: 'import "./app/app.js";\nexport default {};\n' },
        { name: 'app/app.js', content: '// é\n' },
    ],
});

function build(options) {
    const { model = makeCloudflareModel(), ...rest } = options ?? {};
    return buildWorkerUpload({ model, buildId: BUILD_ID, commit: COMMIT, packaged: PACKAGED, ...rest });
}

function withWorkerVersion(value) {
    return makeCloudflareModel({ block: { WORKER_VERSION: value } });
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('cloudflare/worker-upload', ({ describe }) => {

    describe('buildWorkerUpload()', ({ it }) => {
        it('builds the metadata of a deploy and nothing Cloudflare would merge or migrate', () => {
            const { metadata } = build({ secretNames: [ 'DEPLOY_KEY_HASH' ], envars: { TRUST_PROXY: 'true' } });

            assertEqual('main_module,compatibility_date,bindings,exports,annotations', Object.keys(metadata).join(','));
            assertEqual('cloudflare-server.js', metadata.main_module);
            assertEqual(DEFAULT_COMPATIBILITY_DATE, metadata.compatibility_date);
            assertEqual(
                'BRANCH:plain_text,BUILD_ID:plain_text,CA_STORE_DURABLE_OBJECT:durable_object_namespace,'
                + 'CA_STORE_KV_STORE:kv_namespace,DEPLOY_KEY_HASH:inherit,ENVIRONMENT:plain_text,'
                + 'KEY_VALUE_STORE:kv_namespace,TRUST_PROXY:plain_text',
                metadata.bindings.map(({ name, type }) => `${ name }:${ type }`).join(','),
            );
            assertEqual(BUILD_ID, metadata.bindings.find(({ name }) => name === 'BUILD_ID').text);
            assertEqual(
                '{"ContentAddressableIndexStore":{"type":"durable-object","storage":"sqlite"}}',
                JSON.stringify(metadata.exports),
            );

            for (const key of [ 'keep_bindings', 'migrations', 'tags' ]) {
                assertUndefined(metadata[key]);
            }
        });

        it('carries a plugin\'s D1 database binding in the metadata', () => {
            const model = makeCloudflareModel({
                d1Databases: [ { owner: 'doc-store', config: 'DOCUMENT_STORE', bindingName: 'DOCUMENT_STORE', databaseName: 'db', databaseId: 'd1-uuid' } ],
            });

            const { metadata } = build({ model });
            const binding = metadata.bindings.find(({ name }) => name === 'DOCUMENT_STORE');

            assertEqual('{"type":"d1","name":"DOCUMENT_STORE","database_id":"d1-uuid"}', JSON.stringify(binding));
        });

        it('gives every module the module content type, in the bundler\'s order', () => {
            const { modules } = build();

            assertEqual('cloudflare-server.js,app/app.js', modules.map(({ name }) => name).join(','));
            assert(modules.every(({ contentType }) => contentType === MODULE_CONTENT_TYPE), 'the content type');
            assertEqual('application/javascript+module', MODULE_CONTENT_TYPE);
            assertEqual(PACKAGED.modules[0].content, modules[0].content);
        });

        it('annotates the version with the commit and the build', () => {
            const { metadata } = build();

            assertEqual(`kixx-dev deploy: 0123456789ab build ${ BUILD_ID }`, metadata.annotations['workers/message']);
            assertEqual(BUILD_ID, metadata.annotations['workers/tag']);
        });

        it('leaves out a tag over 100 bytes and cuts the message to 1,000 characters', () => {
            // 34 characters, 102 bytes.
            const wide = build({ buildId: '€'.repeat(34) });
            const long = build({ buildId: 'b'.repeat(1200) });

            assertUndefined(wide.metadata.annotations['workers/tag']);
            assertEqual(1000, long.metadata.annotations['workers/message'].length);
            assertUndefined(long.metadata.annotations['workers/tag']);
            assertEqual('b'.repeat(100), build({ buildId: 'b'.repeat(100) }).metadata.annotations['workers/tag']);
        });

        it('summarizes the upload for a report', () => {
            const model = makeCloudflareModel({
                durableObjects: [ {
                    owner: 'integration-probe',
                    className: 'IntegrationProbeSqlStore',
                    config: 'INTEGRATION_PROBE.sqlStore',
                    bindingName: 'INTEGRATION_PROBE_SQL_STORE',
                } ],
            });

            const { summary, metadata } = build({ model, secretNames: [ 'ZED', 'API_KEY' ], envars: { TRUST_PROXY: 'true' } });
            const size = new TextEncoder().encode(PACKAGED.modules.map(({ content }) => content).join('')).length;

            assertEqual(2, summary.moduleCount);
            assertEqual(size, summary.sizeBytes);
            assertEqual(DEFAULT_COMPATIBILITY_DATE, summary.compatibilityDate);
            assertEqual('BRANCH,BUILD_ID,ENVIRONMENT,TRUST_PROXY', summary.plainTextNames.join(','));
            assertEqual('API_KEY,ZED', summary.inheritedSecretNames.join(','));
            assertEqual('ContentAddressableIndexStore,IntegrationProbeSqlStore', summary.durableObjectClasses.join(','));
            assertEqual('ContentAddressableIndexStore,IntegrationProbeSqlStore', Object.keys(metadata.exports).join(','));
            assertEqual(
                'IntegrationProbeSqlStore',
                metadata.bindings.find(({ name }) => name === 'INTEGRATION_PROBE_SQL_STORE').class_name,
            );
        });

        it('copies the environment\'s WORKER_VERSION settings into the metadata', () => {
            const settings = {
                observability: { enabled: true },
                compatibility_flags: [ 'nodejs_compat' ],
                compatibility_date: '2027-01-15',
                limits: { cpu_ms: 50 },
                placement: { mode: 'smart' },
                cache_options: { enabled: true },
            };

            const { metadata, summary } = build({ model: withWorkerVersion(settings) });

            assertEqual(
                'main_module,compatibility_date,compatibility_flags,limits,placement,cache_options,observability,'
                + 'bindings,exports,annotations',
                Object.keys(metadata).join(','),
            );
            assertEqual('2027-01-15', metadata.compatibility_date);
            assertEqual('2027-01-15', summary.compatibilityDate);
            assertEqual('nodejs_compat', metadata.compatibility_flags.join(','));
            assertEqual('{"cpu_ms":50}', JSON.stringify(metadata.limits));
            assertEqual('{"mode":"smart"}', JSON.stringify(metadata.placement));
            assertEqual('{"enabled":true}', JSON.stringify(metadata.cache_options));
            assertEqual('{"enabled":true}', JSON.stringify(metadata.observability));
        });

        it('shares its default compatibility date with the placeholder', () => {
            assertEqual(DEFAULT_COMPATIBILITY_DATE, PLACEHOLDER_COMPATIBILITY_DATE);
            assertEqual(DEFAULT_COMPATIBILITY_DATE, buildPlaceholderUpload({}).metadata.compatibility_date);
            assertEqual(DEFAULT_COMPATIBILITY_DATE, build().metadata.compatibility_date);
        });

        it('requires the main module among the modules', () => {
            const error = catchError(() => build({ packaged: { mainModule: 'missing.js', modules: PACKAGED.modules } }));

            assertMatches('main module', error?.message);
        });
    });

    describe('an upload sent to the fake account', ({ it }) => {
        const SCRIPT = {
            versions: [ 'v1' ],
            deployments: [ { id: 'd1', versions: [ { version_id: 'v1', percentage: 100 } ] } ],
            secrets: [ 'DEPLOY_KEY_HASH', 'UNDECLARED' ],
        };

        it('keeps every secret, creates the Durable Object namespaces, and is served at 100%', async () => {
            const account = createFakeCloudflareAccount({ scripts: { 'my-site': SCRIPT } });
            const before = await readServedWorker({ client: account, workerName: 'my-site' });

            assertEqual(null, before.buildId);

            const upload = build({ secretNames: before.secretNames });
            await account.uploadScript('my-site', upload, { bindingsInherit: 'strict' });

            const after = await readServedWorker({ client: account, workerName: 'my-site' });

            assert(after.versionId !== before.versionId, 'a new version');
            assertEqual(BUILD_ID, after.buildId);
            assertEqual('production', after.environment);
            assertEqual('DEPLOY_KEY_HASH,UNDECLARED', after.secretNames.join(','));
            assertEqual(
                'ContentAddressableIndexStore',
                account.state.durableObjectNamespaces.map((namespace) => namespace.class).join(','),
            );
        });

        it('is refused with 10057 when a secret it names is gone, and drops a secret it doesn\'t name', async () => {
            const account = createFakeCloudflareAccount({ scripts: { 'my-site': SCRIPT } });

            const error = await catchAsyncError(() => {
                return account.uploadScript('my-site', build({ secretNames: [ 'DEPLOY_KEY_HASH', 'GONE' ] }), { bindingsInherit: 'strict' });
            });

            assertEqual(10057, error?.errors[0].code);
            assertEqual('v1', await account.getLatestScriptVersionId('my-site'));
            assertEqual('DEPLOY_KEY_HASH,UNDECLARED', (await account.listScriptSecretNames('my-site')).join(','));

            await account.uploadScript('my-site', build({ secretNames: [ 'DEPLOY_KEY_HASH' ] }), { bindingsInherit: 'strict' });

            assertEqual('DEPLOY_KEY_HASH', (await account.listScriptSecretNames('my-site')).join(','));
        });
    });

    describe('readWorkerVersionSettings()', ({ it }) => {
        it('reads no settings when the block is absent', () => {
            assertEqual('{}', JSON.stringify(readWorkerVersionSettings(makeCloudflareModel())));
        });

        it('refuses a key it doesn\'t send, naming the path and the allowed keys', () => {
            for (const key of [ 'keep_bindings', 'migrations', 'tags', 'bindings', 'main_module', 'usage_model' ]) {
                const error = catchError(() => readWorkerVersionSettings(withWorkerVersion({ [key]: [] })));

                assertEqual('UsageError', error?.name, key);
                assertMatches(`environments.production.WORKER_VERSION.${ key } in ${ CONFIG_FILEPATH }`, error.message);
                assertMatches(
                    'compatibility_date, compatibility_flags, limits, placement, cache_options, observability',
                    error.message,
                );
            }
        });

        it('refuses a malformed compatibility_date', () => {
            for (const value of [ '2026-1-1', '12/01/2026', '2026-13-40', '2026-02-30', 20261201, null, '' ]) {
                const error = catchError(() => readWorkerVersionSettings(withWorkerVersion({ compatibility_date: value })));

                assertEqual('UsageError', error?.name, String(value));
                assertMatches('environments.production.WORKER_VERSION.compatibility_date', error.message);
                assertMatches('YYYY-MM-DD', error.message);
            }
        });

        it('refuses malformed flags, a setting that is not an object, and a block that is not one', () => {
            const cases = [
                [ { compatibility_flags: 'nodejs_compat' }, 'WORKER_VERSION.compatibility_flags' ],
                [ { compatibility_flags: [ '' ] }, 'WORKER_VERSION.compatibility_flags' ],
                [ { limits: 50 }, 'WORKER_VERSION.limits' ],
                [ { observability: [ true ] }, 'WORKER_VERSION.observability' ],
                [ [], 'WORKER_VERSION in' ],
                [ 'smart', 'WORKER_VERSION in' ],
            ];

            for (const [ value, expected ] of cases) {
                const error = catchError(() => readWorkerVersionSettings(withWorkerVersion(value)));

                assertEqual('UsageError', error?.name, expected);
                assertMatches(expected, error.message);
            }
        });

        it('reads only the environment\'s own block', () => {
            const model = makeCloudflareModel({ environment: { name: 'constructor', branch: 'main', origin: null } });

            assertEqual('{}', JSON.stringify(readWorkerVersionSettings(model)));
        });
    });
});
