import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import createFakeCloudflareAccount from '../../helpers/fake-cloudflare-account.js';


const PLACEHOLDER_UPLOAD = Object.freeze({
    metadata: { main_module: 'placeholder.js', bindings: [] },
    modules: [ { name: 'placeholder.js', content: 'export default {};', contentType: 'application/javascript+module' } ],
});

const DEPLOY_UPLOAD = Object.freeze({
    metadata: {
        main_module: 'cloudflare-server.js',
        compatibility_date: '2026-12-01',
        bindings: [],
        exports: { Index: { type: 'durable-object', storage: 'sqlite' } },
        annotations: { 'workers/tag': 'build-1' },
    },
    modules: [ { name: 'cloudflare-server.js', content: 'export default {};', contentType: 'application/javascript+module' } ],
});

// A Worker serving its one version, with two secrets.
const SERVING_SCRIPT = Object.freeze({
    versions: [ 'v1' ],
    deployments: [ { id: 'd1', versions: [ { version_id: 'v1', percentage: 100 } ] } ],
    secrets: [ 'A', 'B' ],
});

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function makeSentinel() {
    return `sentinel-secret-value-${ Math.random().toString(16).slice(2) }`;
}


describe('test helper: fake Cloudflare account', ({ it }) => {
    it('creates a missing script on upload, with a version deployed at 100%', async () => {
        const account = createFakeCloudflareAccount();

        assertEqual(null, await account.getLatestScriptVersionId('my-site'));

        await account.uploadScript('my-site', PLACEHOLDER_UPLOAD);

        const versionId = await account.getLatestScriptVersionId('my-site');
        const [ deployment ] = await account.listScriptDeployments('my-site');

        assert(versionId, 'a version');
        assertEqual(1, deployment.versions.length);
        assertEqual(versionId, deployment.versions[0].version_id);
        assertEqual(100, deployment.versions[0].percentage);
        assertEqual('placeholder.js', account.state.scripts.get('my-site').uploads[0].metadata.main_module);
    });

    it('sets an upload\'s secret bindings as the script\'s secrets, without keeping a value', async () => {
        const account = createFakeCloudflareAccount();
        const sentinel = makeSentinel();

        await account.uploadScript('my-site', {
            ...PLACEHOLDER_UPLOAD,
            metadata: { main_module: 'placeholder.js', bindings: [ { type: 'secret_text', name: 'DEPLOY_KEY_HASH', text: sentinel } ] },
        });

        assertEqual('DEPLOY_KEY_HASH', (await account.listScriptSecretNames('my-site')).join(','));
        assert(account.wasSecretTextSent((text) => text === sentinel), 'the value was sent');
        assertNotMatches(sentinel, JSON.stringify(account.calls));
        assertNotMatches(sentinel, JSON.stringify(account.state.scripts.get('my-site').uploads));
    });

    it('adds a version and deploys it on a secret write, keeping secrets it doesn\'t name', async () => {
        const account = createFakeCloudflareAccount({
            scripts: { 'my-site': { versions: [ 'v1' ], deployments: [ { id: 'd1', versions: [ { version_id: 'v1', percentage: 100 } ] } ], secrets: [ 'A' ] } },
        });
        const sentinel = makeSentinel();

        const names = await account.patchScriptSecrets('my-site', { B: sentinel });
        const latest = await account.getLatestScriptVersionId('my-site');
        const [ deployment ] = await account.listScriptDeployments('my-site');

        assertEqual('B', names.join(','));
        assertEqual('A,B', (await account.listScriptSecretNames('my-site')).join(','));
        assert(latest !== 'v1', 'a new version');
        assertEqual(latest, deployment.versions[0].version_id);
        assertMatches('[secret]', JSON.stringify(account.callsTo('patchScriptSecrets')[0].args));
        assertNotMatches(sentinel, JSON.stringify(account.calls));
    });

    it('makes a version it doesn\'t deploy when secret writes don\'t deploy', async () => {
        const account = createFakeCloudflareAccount({
            secretWritesDeploy: false,
            scripts: { 'my-site': { versions: [ 'v1' ], deployments: [ { id: 'd1', versions: [ { version_id: 'v1', percentage: 100 } ] } ] } },
        });

        await account.patchScriptSecrets('my-site', { A: 'a' });

        const [ deployment ] = await account.listScriptDeployments('my-site');

        assert(await account.getLatestScriptVersionId('my-site') !== 'v1', 'a new version');
        assertEqual('v1', deployment.versions[0].version_id);
    });

    it('keeps the secrets an upload inherits and drops the ones it leaves out', async () => {
        const account = createFakeCloudflareAccount({ scripts: { 'my-site': SERVING_SCRIPT } });

        await account.uploadScript('my-site', {
            ...DEPLOY_UPLOAD,
            metadata: { ...DEPLOY_UPLOAD.metadata, bindings: [ { type: 'inherit', name: 'A' } ] },
        }, { bindingsInherit: 'strict' });

        assertEqual('A', (await account.listScriptSecretNames('my-site')).join(','));

        await account.uploadScript('my-site', { ...DEPLOY_UPLOAD, metadata: { ...DEPLOY_UPLOAD.metadata, bindings: [] } });

        assertEqual('', (await account.listScriptSecretNames('my-site')).join(','));
    });

    it('refuses a strict upload whose inherit binding names nothing, and changes nothing', async () => {
        const account = createFakeCloudflareAccount({ scripts: { 'my-site': SERVING_SCRIPT } });
        const upload = {
            ...DEPLOY_UPLOAD,
            metadata: { ...DEPLOY_UPLOAD.metadata, bindings: [ { type: 'inherit', name: 'A' }, { type: 'inherit', name: 'GONE' } ] },
        };

        const error = await catchAsyncError(() => account.uploadScript('my-site', upload, { bindingsInherit: 'strict' }));

        assertEqual('CloudflareApiError', error?.name);
        assertEqual(10057, error.errors[0].code);
        assertEqual('v1', await account.getLatestScriptVersionId('my-site'));
        assertEqual('A,B', (await account.listScriptSecretNames('my-site')).join(','));
        assertEqual(0, account.state.durableObjectNamespaces.length);
        assertEqual(0, account.state.scripts.get('my-site').uploads.length);

        const missing = await catchAsyncError(() => account.uploadScript('new-site', upload, { bindingsInherit: 'strict' }));

        assertEqual(10057, missing.errors[0].code);
        assertEqual(false, account.state.scripts.has('new-site'));
    });

    it('drops an inherit binding that names nothing when the upload is not strict', async () => {
        const account = createFakeCloudflareAccount({ scripts: { 'my-site': SERVING_SCRIPT } });

        await account.uploadScript('my-site', {
            ...DEPLOY_UPLOAD,
            metadata: { ...DEPLOY_UPLOAD.metadata, bindings: [ { type: 'inherit', name: 'GONE' }, { type: 'inherit', name: 'B' } ] },
        });

        const version = await account.getScriptVersion('my-site', await account.getLatestScriptVersionId('my-site'));

        assertEqual('B', (await account.listScriptSecretNames('my-site')).join(','));
        assertEqual('B', version.resources.bindings.map(({ name }) => name).join(','));
    });

    it('creates a SQLite namespace for each exported class it has none for', async () => {
        const account = createFakeCloudflareAccount({
            scripts: { 'my-site': SERVING_SCRIPT },
            durableObjectNamespaces: [ { id: 'do-other', class: 'Sessions', name: 'other_Sessions', script: 'other', use_sqlite: true } ],
        });

        await account.uploadScript('my-site', DEPLOY_UPLOAD);
        await account.uploadScript('my-site', DEPLOY_UPLOAD);

        const own = (await account.listDurableObjectNamespaces()).filter(({ script }) => script === 'my-site');

        assertEqual('Index', own.map((namespace) => namespace.class).join(','));
        assertEqual(true, own[0].use_sqlite);
        assertEqual('my-site_Index', own[0].name);
    });

    it('refuses an upload whose exports leave out a class the script has a namespace for', async () => {
        const account = createFakeCloudflareAccount({
            scripts: { 'my-site': SERVING_SCRIPT },
            durableObjectNamespaces: [ { id: 'do-1', class: 'Removed', name: 'my-site_Removed', script: 'my-site', use_sqlite: true } ],
        });

        const error = await catchAsyncError(() => account.uploadScript('my-site', DEPLOY_UPLOAD));

        assertEqual(100402, error?.errors[0].code);
        assertEqual('v1', await account.getLatestScriptVersionId('my-site'));
        assertEqual('Removed', account.state.durableObjectNamespaces.map((namespace) => namespace.class).join(','));

        // With no exports map, as the placeholder is uploaded, no namespace is touched.
        await account.uploadScript('my-site', PLACEHOLDER_UPLOAD);

        assertEqual(1, account.state.durableObjectNamespaces.length);
    });

    it('deletes the namespace of a class whose entry says so, and accepts the entry when there is none', async () => {
        const account = createFakeCloudflareAccount({
            scripts: { 'my-site': SERVING_SCRIPT },
            durableObjectNamespaces: [
                { id: 'do-1', class: 'Removed', name: 'my-site_Removed', script: 'my-site', use_sqlite: true },
                { id: 'do-2', class: 'Removed', name: 'other_Removed', script: 'other', use_sqlite: true },
            ],
        });
        const upload = {
            ...DEPLOY_UPLOAD,
            metadata: {
                ...DEPLOY_UPLOAD.metadata,
                exports: { ...DEPLOY_UPLOAD.metadata.exports, Removed: { type: 'durable-object', state: 'deleted' } },
            },
        };

        for (let i = 0; i < 2; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            await account.uploadScript('my-site', upload);

            assertEqual(
                'my-site_Index,other_Removed',
                account.state.durableObjectNamespaces.map(({ name }) => name).sort().join(','),
            );
        }
    });

    it('refuses an upload whose main module is not among its modules', async () => {
        const account = createFakeCloudflareAccount();

        const error = await catchAsyncError(() => account.uploadScript('my-site', {
            ...DEPLOY_UPLOAD,
            metadata: { ...DEPLOY_UPLOAD.metadata, main_module: 'missing.js' },
        }));

        assertEqual(10021, error?.errors[0].code);
        assertEqual(false, account.state.scripts.has('my-site'));
    });

    it('answers a version with its plain text and with no text for a secret', async () => {
        const account = createFakeCloudflareAccount({ scripts: { 'my-site': SERVING_SCRIPT } });
        const sentinel = makeSentinel();

        await account.uploadScript('my-site', {
            ...DEPLOY_UPLOAD,
            metadata: {
                ...DEPLOY_UPLOAD.metadata,
                bindings: [
                    { type: 'plain_text', name: 'BUILD_ID', text: 'build-1' },
                    { type: 'inherit', name: 'A' },
                    { type: 'secret_text', name: 'NEW', text: sentinel },
                ],
            },
        }, { bindingsInherit: 'strict' });

        const versionId = await account.getLatestScriptVersionId('my-site');
        const version = await account.getScriptVersion('my-site', versionId);
        const record = account.state.scripts.get('my-site').versionRecords.get(versionId);

        assertEqual(versionId, version.id);
        assertEqual(2, version.number);
        assertEqual(
            '{"type":"plain_text","name":"BUILD_ID","text":"build-1"},{"type":"secret_text","name":"A"},{"type":"secret_text","name":"NEW"}',
            version.resources.bindings.map((binding) => JSON.stringify(binding)).join(','),
        );
        assertEqual('2026-12-01', version.resources.script_runtime.compatibility_date);
        assertEqual('cloudflare-server.js', record.mainModule);
        assertEqual('build-1', record.annotations['workers/tag']);
        assertEqual('Index', Object.keys(record.exports).join(','));
        assertEqual('strict', account.callsTo('uploadScript')[0].args[2].bindingsInherit);
        assertEqual('strict', account.state.scripts.get('my-site').uploads[0].bindingsInherit);
        assertNotMatches(sentinel, JSON.stringify(version));
        assertNotMatches(sentinel, JSON.stringify(account.calls));
        assertNotMatches(sentinel, JSON.stringify(Array.from(account.state.scripts.get('my-site').versionRecords)));
    });

    it('keeps a version\'s bindings across a secret write, and answers 404 for an unknown version', async () => {
        const account = createFakeCloudflareAccount({
            scripts: {
                'my-site': {
                    ...SERVING_SCRIPT,
                    versions: [ { id: 'v1', bindings: [ { type: 'plain_text', name: 'BUILD_ID', text: 'build-1' } ] } ],
                },
            },
        });

        await account.patchScriptSecrets('my-site', { C: 'c' });

        const version = await account.getScriptVersion('my-site', await account.getLatestScriptVersionId('my-site'));
        const error = await catchAsyncError(() => account.getScriptVersion('my-site', 'nope'));

        assertEqual('BUILD_ID,A,B,C', version.resources.bindings.map(({ name }) => name).join(','));
        assertEqual('v1', account.state.scripts.get('my-site').versions[1]);
        assertEqual(404, error.status);
    });

    it('answers 404 for a missing script', async () => {
        const account = createFakeCloudflareAccount();

        for (const call of [
            () => account.listScriptDeployments('nope'),
            () => account.listScriptSecretNames('nope'),
            () => account.patchScriptSecrets('nope', { A: 'a' }),
            () => account.getScriptVersion('nope', 'v1'),
            () => account.getScriptSubdomain('nope'),
            () => account.enableScriptSubdomain('nope'),
        ]) {
            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(call);
            assertEqual('CloudflareApiError', error.name);
            assertEqual(404, error.status);
        }
    });

    it('creates KV namespaces and refuses a title in use', async () => {
        const account = createFakeCloudflareAccount({ kvNamespaces: [ { id: 'kv-a', title: 'a' } ] });

        const created = await account.createKVNamespace('b');
        const error = await catchAsyncError(() => account.createKVNamespace('a'));

        assertEqual('b', created.title);
        assertEqual('kv-a,' + created.id, (await account.listKVNamespaces()).map(({ id }) => id).join(','));
        assertEqual(400, error.status);
    });

    it('creates D1 databases, lists them by uuid as id, and refuses a name in use', async () => {
        const account = createFakeCloudflareAccount({ d1Databases: [ { uuid: 'd1-a', name: 'a' } ] });

        const created = await account.createD1Database('b');
        const error = await catchAsyncError(() => account.createD1Database('a'));

        assertEqual('b', created.name);
        assertEqual('d1-a,' + created.id, (await account.listD1Databases()).map(({ id }) => id).join(','));
        assertEqual('a,b', account.state.d1Databases.map(({ name }) => name).join(','));
        assertEqual('CloudflareApiError', error.name);
        assertEqual(400, error.status);
    });

    it('creates R2 buckets, reads one or null, and refuses a name in use', async () => {
        const account = createFakeCloudflareAccount({ r2Buckets: [ 'a' ] });

        assertEqual('a', (await account.getR2Bucket('a')).name);
        assertEqual(null, await account.getR2Bucket('b'));

        await account.createR2Bucket('b');

        assertEqual('b', (await account.getR2Bucket('b')).name);

        const error = await catchAsyncError(() => account.createR2Bucket('a'));

        assertEqual('CloudflareApiError', error.name);
        assertEqual(409, error.status);
        assertEqual(10073, error.errors[0].code);
        assertEqual('a,b', account.state.r2Buckets.join(','));
    });

    it('enables workers.dev and reads the account subdomain', async () => {
        const account = createFakeCloudflareAccount({ scripts: { 'my-site': { versions: [ 'v1' ] } } });

        assertEqual('acme', await account.getAccountSubdomain());
        assertEqual(false, (await account.getScriptSubdomain('my-site')).enabled);
        await account.enableScriptSubdomain('my-site');
        assertEqual(true, (await account.getScriptSubdomain('my-site')).enabled);
        assertEqual(null, await createFakeCloudflareAccount({ accountSubdomain: null }).getAccountSubdomain());
    });

    it('finds zones of its account, DNS records, and domains, and attaches a domain', async () => {
        const account = createFakeCloudflareAccount({
            zones: [
                { id: 'z1', name: 'example.com' },
                { id: 'z2', name: 'example.com', account: { id: 'another' } },
            ],
            dnsRecords: [ { id: 'r1', zoneId: 'z1', name: 'old.example.com', type: 'CNAME' } ],
        });

        assertEqual('z1', (await account.findZones('example.com')).map(({ id }) => id).join(','));
        assertEqual('CNAME', (await account.listDnsRecords('z1', 'old.example.com'))[0].type);
        assertEqual(0, (await account.listWorkerDomains({ hostname: 'www.example.com' })).length);

        await account.attachWorkerDomain({ hostname: 'www.example.com', service: 'my-site', zoneId: 'z1' });

        const [ domain ] = await account.listWorkerDomains({ hostname: 'www.example.com' });

        assertEqual('my-site', domain.service);
        assertEqual('example.com', domain.zone_name);
        assertEqual(1, (await account.listDnsRecords('z1', 'www.example.com')).length);
    });

    it('records calls and throws an injected failure once or always', async () => {
        const once = new Error('once');
        const always = new Error('always');
        const account = createFakeCloudflareAccount({
            failures: { listKVNamespaces: { error: once, once: true }, listDurableObjectNamespaces: always },
        });

        assertEqual(once, await catchAsyncError(() => account.listKVNamespaces()));
        assertEqual(0, (await account.listKVNamespaces()).length);
        assertEqual(always, await catchAsyncError(() => account.listDurableObjectNamespaces()));
        assertEqual(always, await catchAsyncError(() => account.listDurableObjectNamespaces()));
        assertEqual(2, account.callsTo('listKVNamespaces').length);
        assertEqual(4, account.calls.length);
    });
});
