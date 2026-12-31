import { describe } from 'kixx-test';
import { assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { bindingNamesOfType, buildWorkerBindings } from '../../../lib/cloudflare/worker-bindings.js';
import { CONFIG_FILEPATH, makeCloudflareModel } from '../../helpers/cloudflare-model.js';


const BUILD_ID = '2026-12-09T10-00-00Z-4fK9aB2c';

function build(options) {
    const { model = makeCloudflareModel(), ...rest } = options ?? {};
    return buildWorkerBindings({ model, buildId: BUILD_ID, ...rest });
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('cloudflare/worker-bindings', ({ it }) => {
    it('binds the stores, the Durable Objects, the three names of the deploy, the values, and the secrets, sorted by name', () => {
        const bindings = build({
            envars: { TRUST_PROXY: 'false', APP_NAME: '' },
            secretNames: [ 'DEPLOY_KEY_HASH', 'API_KEY' ],
        });

        assertEqual(
            [
                '{"type":"inherit","name":"API_KEY"}',
                '{"type":"plain_text","name":"APP_NAME","text":""}',
                '{"type":"plain_text","name":"BRANCH","text":"main"}',
                `{"type":"plain_text","name":"BUILD_ID","text":"${ BUILD_ID }"}`,
                '{"type":"durable_object_namespace","name":"CA_STORE_DURABLE_OBJECT","class_name":"ContentAddressableIndexStore"}',
                '{"type":"kv_namespace","name":"CA_STORE_KV_STORE","namespace_id":"kv-content-id"}',
                '{"type":"inherit","name":"DEPLOY_KEY_HASH"}',
                '{"type":"plain_text","name":"ENVIRONMENT","text":"production"}',
                '{"type":"kv_namespace","name":"KEY_VALUE_STORE","namespace_id":"kv-key-value-id"}',
                '{"type":"plain_text","name":"TRUST_PROXY","text":"false"}',
            ].join('\n'),
            bindings.map((binding) => JSON.stringify(binding)).join('\n'),
        );
    });

    it('binds the environment\'s own name and branch', () => {
        const model = makeCloudflareModel({ environment: { name: 'staging', branch: 'release/next', origin: null } });
        const bindings = build({ model });
        const text = (name) => bindings.find((binding) => binding.name === name).text;

        assertEqual('staging', text('ENVIRONMENT'));
        assertEqual('release/next', text('BRANCH'));
    });

    it('binds a plugin\'s Durable Object', () => {
        const model = makeCloudflareModel({
            durableObjects: [ {
                owner: 'integration-probe',
                className: 'IntegrationProbeSqlStore',
                config: 'INTEGRATION_PROBE.sqlStore',
                bindingName: 'INTEGRATION_PROBE_SQL_STORE',
            } ],
        });

        const binding = build({ model }).find(({ name }) => name === 'INTEGRATION_PROBE_SQL_STORE');

        assertEqual('durable_object_namespace', binding.type);
        assertEqual('IntegrationProbeSqlStore', binding.class_name);
    });

    it('never emits a secret_text binding, and carries each secret once', () => {
        const bindings = build({ secretNames: [ 'API_KEY', 'API_KEY', 'UNDECLARED' ] });

        assertEqual('', bindingNamesOfType(bindings, 'secret_text').join(','));
        assertEqual('API_KEY,UNDECLARED', bindingNamesOfType(bindings, 'inherit').join(','));
        assertEqual('BRANCH,BUILD_ID,ENVIRONMENT', bindingNamesOfType(bindings, 'plain_text').join(','));
    });

    it('refuses a KV namespace with no recorded id, naming its path and provision', () => {
        const model = makeCloudflareModel({
            kvNamespaces: [ {
                owner: 'kixx',
                config: 'CONTENT_STORE.kvNamespace',
                bindingName: 'CA_STORE_KV_STORE',
                namespaceName: 'my-site-content-store',
                namespaceId: null,
            } ],
        });

        const error = catchError(() => build({ model }));

        assertEqual('UsageError', error?.name);
        assertMatches('environments.production.CONTENT_STORE.kvNamespace.namespaceId', error.message);
        assertMatches(CONFIG_FILEPATH, error.message);
        assertMatches('kixx-dev cloudflare provision -e production', error.message);
    });

    it('binds a plugin\'s D1 database by its recorded id', () => {
        const model = makeCloudflareModel({
            d1Databases: [ {
                owner: 'doc-store',
                config: 'DOCUMENT_STORE',
                bindingName: 'DOCUMENT_STORE',
                databaseName: 'my-site-document-store',
                databaseId: 'd1-uuid',
            } ],
        });

        const binding = build({ model }).find(({ name }) => name === 'DOCUMENT_STORE');

        assertEqual('{"type":"d1","name":"DOCUMENT_STORE","database_id":"d1-uuid"}', JSON.stringify(binding));
    });

    it('binds no D1 database for a model with none, or with no d1Databases field', () => {
        const model = makeCloudflareModel();
        const { d1Databases, ...withoutField } = model;

        assertEqual(0, d1Databases.length);
        assertEqual('', bindingNamesOfType(build({ model }), 'd1').join(','));
        assertEqual('', bindingNamesOfType(build({ model: withoutField }), 'd1').join(','));
    });

    it('binds each R2 bucket by its name, and none for a model with no r2Buckets field', () => {
        const model = makeCloudflareModel({
            r2Buckets: [
                { owner: 'albums', config: 'ALBUMS.buckets.files', bucket: 'files', bindingName: 'FILES_BUCKET', bucketName: 'my-site-files', shared: false },
                { owner: 'albums', config: 'ALBUMS.buckets.media', bucket: 'media', bindingName: 'MEDIA_BUCKET', bucketName: 'my-site-media', shared: true },
            ],
        });
        const { r2Buckets, ...withoutField } = model;
        const buckets = build({ model }).filter(({ type }) => type === 'r2_bucket');

        assertEqual(2, r2Buckets.length);
        assertEqual(JSON.stringify([
            { type: 'r2_bucket', name: 'FILES_BUCKET', bucket_name: 'my-site-files' },
            { type: 'r2_bucket', name: 'MEDIA_BUCKET', bucket_name: 'my-site-media' },
        ]), JSON.stringify(buckets));
        assertEqual('', bindingNamesOfType(build({ model: withoutField }), 'r2_bucket').join(','));

        const error = catchError(() => build({ model, envars: { FILES_BUCKET: 'x' } }));

        assertMatches('also the binding name of ALBUMS.buckets.files.bindingName', error.message);
    });

    it('refuses a D1 database with no recorded id, naming its path and provision', () => {
        const model = makeCloudflareModel({
            d1Databases: [ {
                owner: 'doc-store',
                config: 'DOCUMENT_STORE',
                bindingName: 'DOCUMENT_STORE',
                databaseName: 'my-site-document-store',
                databaseId: null,
            } ],
        });

        const error = catchError(() => build({ model }));

        assertEqual('UsageError', error?.name);
        assertMatches('environments.production.DOCUMENT_STORE.databaseId', error.message);
        assertMatches('records no D1 database id', error.message);
        assertMatches('kixx-dev cloudflare provision -e production', error.message);
    });

    it('refuses a name in .env.<env> that a D1 database binds', () => {
        const model = makeCloudflareModel({
            d1Databases: [ { owner: 'doc-store', config: 'DOCUMENT_STORE', bindingName: 'DOCUMENT_STORE', databaseName: 'db', databaseId: 'id' } ],
        });

        const error = catchError(() => build({ model, envars: { DOCUMENT_STORE: 'x' } }));

        assertMatches('also the binding name of DOCUMENT_STORE.bindingName', error.message);
    });

    it('refuses a name in .env.<env> that the deploy binds itself', () => {
        for (const name of [ 'BUILD_ID', 'ENVIRONMENT', 'BRANCH' ]) {
            const error = catchError(() => build({ envars: { [name]: 'x' } }));

            assertEqual('UsageError', error?.name, name);
            assertMatches(`"${ name }" in .env.production`, error.message);
            assertMatches('kixx-dev binds itself', error.message);
        }
    });

    it('refuses a name in .env.<env> that another binding, a declared secret, or a secret on the Worker has', () => {
        const sentinel = `sentinel-value-${ Math.random().toString(16).slice(2) }`;
        const cases = [
            [ 'KEY_VALUE_STORE', 'KEY_VALUE_STORE.bindingName' ],
            [ 'CA_STORE_DURABLE_OBJECT', 'CONTENT_STORE.durableObject.bindingName' ],
            [ 'API_KEY', 'declared in example.env.secrets' ],
            [ 'DEPLOY_KEY_HASH', 'declared in example.env.secrets' ],
            [ 'STRIPE_KEY', 'a secret on the my-site Worker' ],
        ];

        for (const [ name, expected ] of cases) {
            const error = catchError(() => build({ envars: { [name]: sentinel }, secretNames: [ 'STRIPE_KEY' ] }));

            assertEqual('UsageError', error?.name, name);
            assertMatches(`"${ name }" in .env.production`, error.message);
            assertMatches(expected, error.message);
            assertNotMatches(sentinel, error.message);
        }
    });

    it('refuses a name or a value in .env.<env> that can\'t be bound', () => {
        assertMatches('a name is a letter or underscore', catchError(() => build({ envars: { '1ST': 'x' } })).message);
        assertMatches('must have a text value', catchError(() => build({ envars: { COUNT: 3 } })).message);
    });

    it('refuses a secret on the Worker whose name another binding has', () => {
        const kv = catchError(() => build({ secretNames: [ 'KEY_VALUE_STORE' ] }));
        const reserved = catchError(() => build({ secretNames: [ 'BRANCH' ] }));
        const malformed = catchError(() => build({ secretNames: [ 'not-a-name' ] }));

        assertEqual('UsageError', kv?.name);
        assertMatches('has a secret named "KEY_VALUE_STORE"', kv.message);
        assertMatches('KEY_VALUE_STORE.bindingName', kv.message);
        assertMatches('has a secret named "BRANCH", which kixx-dev binds itself', reserved.message);
        assertMatches('Cloudflare dashboard', reserved.message);
        assertMatches('can\'t be carried', malformed.message);
    });
});
