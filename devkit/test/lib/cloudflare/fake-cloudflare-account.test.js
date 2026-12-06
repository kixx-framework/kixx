import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import createFakeCloudflareAccount from '../../helpers/fake-cloudflare-account.js';


const PLACEHOLDER_UPLOAD = Object.freeze({
    metadata: { main_module: 'placeholder.js', bindings: [] },
    modules: [ { name: 'placeholder.js', content: 'export default {};', contentType: 'application/javascript+module' } ],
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

    it('answers 404 for a missing script', async () => {
        const account = createFakeCloudflareAccount();

        for (const call of [
            () => account.listScriptDeployments('nope'),
            () => account.listScriptSecretNames('nope'),
            () => account.patchScriptSecrets('nope', { A: 'a' }),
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
