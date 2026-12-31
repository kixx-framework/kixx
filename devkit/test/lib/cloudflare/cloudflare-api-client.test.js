import { describe } from 'kixx-test';
import {
    assert,
    assertEqual,
    assertMatches,
    assertNotMatches,
    assertUndefined,
} from '../../../lib/vendor/kixx-assert/mod.js';

import CloudflareAPIClient from '../../../lib/cloudflare/cloudflare-api-client.js';

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const API_TOKEN = 'cf-api-token-secret';
const ACCOUNT_BASE = `https://api.cloudflare.com/client/v4/accounts/${ ACCOUNT_ID }`;
const VERIFY_URL = 'https://api.cloudflare.com/client/v4/user/tokens/verify';
const ACCOUNT_VERIFY_URL = `${ ACCOUNT_BASE }/tokens/verify`;
const SCRIPT_BASE = `${ ACCOUNT_BASE }/workers/scripts/my-site`;


describe('cloudflare/cloudflare-api-client', ({ it }) => {

    it('rejects missing constructor arguments', () => {
        assert(catchError(() => new CloudflareAPIClient({ apiToken: API_TOKEN })), 'accountId');
        assert(catchError(() => new CloudflareAPIClient({ accountId: ACCOUNT_ID })), 'apiToken');

    });

    it('unwraps the result from a successful envelope', async () => {
        const fetchMock = makeRecordingFetch(() => envelope(true, { deployments: [ { id: 'd1', versions: [] } ] }));

        const result = await makeClient(fetchMock).listScriptDeployments('w');

        assertEqual('d1', result[0].id);
    });

    it('reports the first error message from an unsuccessful envelope', async () => {
        const fetchMock = makeRecordingFetch(() => jsonResponse(200, {
            success: false,
            errors: [ { code: 10021, message: 'Validation failed' } ],
            messages: [],
        }));

        const error = await catchAsyncError(() => makeClient(fetchMock).listScriptDeployments('w'));

        assertEqual('CloudflareApiError', error.name);
        assertEqual(200, error.status);
        assertEqual(10021, error.errors[0].code);
        assertMatches('API error "Validation failed" from GET', error.message);
        assertEqual(null, error.tokenStatus);
    });

    it('falls back to the first message when an unsuccessful envelope has no error', async () => {
        const fetchMock = makeRecordingFetch(() => jsonResponse(200, {
            success: false,
            errors: [],
            messages: [ { message: 'Try later' } ],
        }));

        const error = await catchAsyncError(() => makeClient(fetchMock).listScriptDeployments('w'));

        assertMatches('API error "Try later"', error.message);
    });

    it('parses the error envelope from a non-2xx response without verifying the token', async () => {
        const fetchMock = makeRecordingFetch(() => jsonResponse(404, {
            success: false,
            errors: [ { code: 10007, message: 'This Worker does not exist' } ],
        }));

        const error = await catchAsyncError(() => makeClient(fetchMock).listScriptDeployments('w'));

        assertEqual(404, error.status);
        assertEqual(10007, error.errors[0].code);
        assertEqual('GET', error.method);
        assertEqual(`${ ACCOUNT_BASE }/workers/scripts/w/deployments`, error.url);
        assertMatches('Unexpected HTTP status 404', error.message);
        assertEqual(null, error.tokenStatus);
        assertEqual(1, fetchMock.calls.length);
    });

    it('tolerates a non-JSON error body', async () => {
        const fetchMock = makeRecordingFetch(() => new Response('<html>bad gateway</html>', { status: 502 }));

        const error = await catchAsyncError(() => makeClient(fetchMock).listScriptDeployments('w'));

        assertEqual(502, error.status);
        assertEqual(0, error.errors.length);
        assertMatches('bad gateway', error.message);
    });

    it('marks the token invalid when an auth failure is followed by a rejected verification', async () => {
        const fetchMock = makeRecordingFetch((url) => {
            if (url.href === VERIFY_URL) {
                return jsonResponse(401, { success: false, errors: [ { code: 1000, message: 'Invalid API Token' } ] });
            }
            return jsonResponse(403, { success: false, errors: [ { code: 10000, message: 'Authentication error' } ] });
        });

        const error = await catchAsyncError(() => makeClient(fetchMock).listScriptDeployments('w'));

        assertEqual(403, error.status);
        assertEqual('invalid', error.tokenStatus);
        assertEqual(VERIFY_URL, fetchMock.calls[1].url.href);
        assertEqual(`Bearer ${ API_TOKEN }`, fetchMock.calls[1].init.headers.authorization);
    });

    it('marks the token valid when only the request was refused', async () => {
        const fetchMock = makeRecordingFetch((url) => {
            if (url.href === VERIFY_URL) {
                return envelope(true, { status: 'active' });
            }
            return jsonResponse(403, { success: false, errors: [] });
        });

        const error = await catchAsyncError(() => makeClient(fetchMock).listScriptDeployments('w'));

        assertEqual('valid', error.tokenStatus);
    });

    it('reports token verification verdicts', async () => {
        const cases = [
            [ () => envelope(true, { status: 'active' }), 'valid', 'active' ],
            [ () => envelope(true, { status: 'expired' }), 'invalid', 'expired' ],
            [ () => jsonResponse(401, { success: false, errors: [] }), 'invalid', null ],
            [ () => jsonResponse(500, { success: false, errors: [] }), 'unknown', null ],
            [ throwNetworkError, 'unknown', null ],
        ];

        for (const [ respond, status, detail ] of cases) {
            // eslint-disable-next-line no-await-in-loop
            const verification = await makeClient(makeRecordingFetch(respond)).verifyToken();
            assertEqual(status, verification.status);
            assertEqual(detail, verification.detail);
        }
    });

    it('redacts the API token from error messages and error arrays', async () => {
        const echo = `token ${ API_TOKEN } is wrong`;
        const nonOk = makeRecordingFetch(() => jsonResponse(400, {
            success: false,
            errors: [ { code: 1, message: echo } ],
        }));
        const unsuccessful = makeRecordingFetch(() => jsonResponse(200, {
            success: false,
            errors: [ { code: 1, message: echo } ],
        }));

        for (const fetchMock of [ nonOk, unsuccessful ]) {
            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(() => makeClient(fetchMock).listScriptDeployments('w'));

            assertNotMatches(API_TOKEN, error.message);
            assertNotMatches(API_TOKEN, JSON.stringify(error.errors));
            assertMatches('[redacted]', error.message);
        }
    });

    it('refuses an account id that is not 32 lowercase hex characters', () => {
        for (const accountId of [ 'account-id', ACCOUNT_ID.toUpperCase(), `${ ACCOUNT_ID }0` ]) {
            const caught = catchError(() => new CloudflareAPIClient({ accountId, apiToken: API_TOKEN }));
            assert(caught, accountId);
            assertMatches('32 lowercase hex', caught.message);
        }
    });

    it('rejects missing arguments of the provisioning methods before a request', async () => {
        const fetchMock = makeRecordingFetch(() => envelope(true, {}));
        const client = makeClient(fetchMock);
        const calls = [
            [ () => client.createKVNamespace(), 'requires a title' ],
            [ () => client.createKVNamespace('x'.repeat(513)), 'at most 512' ],
            [ () => client.getLatestScriptVersionId(), 'requires a scriptName' ],
            [ () => client.listScriptDeployments(''), 'requires a scriptName' ],
            [ () => client.listScriptSecretNames(), 'requires a scriptName' ],
            [ () => client.patchScriptSecrets('w'), 'requires a secrets object' ],
            [ () => client.patchScriptSecrets('w', {}), 'at least one secret' ],
            [ () => client.patchScriptSecrets('w', { A: null }), 'non-empty text' ],
            [ () => client.patchScriptSecrets('w', { A: '' }), 'non-empty text' ],
            [ () => client.uploadScript('w', { modules: [] }), 'requires metadata' ],
            [ () => client.uploadScript('w', { metadata: {}, modules: [] }), 'requires modules' ],
            [ () => client.uploadScript('w', { metadata: {}, modules: [ { name: 'a.js', content: '' } ] }), 'contentType' ],
            [ () => client.getScriptSubdomain(), 'requires a scriptName' ],
            [ () => client.enableScriptSubdomain(), 'requires a scriptName' ],
            [ () => client.findZones(), 'requires a name' ],
            [ () => client.listDnsRecords('zone'), 'requires a hostname' ],
            [ () => client.listWorkerDomains({}), 'requires a hostname' ],
            [ () => client.attachWorkerDomain({ hostname: 'a.example.com', service: 'w' }), 'requires a zoneId' ],
        ];

        for (const [ call, message ] of calls) {
            // eslint-disable-next-line no-await-in-loop
            const caught = await catchAsyncError(call);
            assert(caught, `expected rejection: ${ message }`);
            assertMatches(message, caught.message);
        }

        assertEqual(0, fetchMock.calls.length);
    });

    it('sends each provisioning request and reads the documented fields', async () => {
        const results = new Map([
            [ `POST ${ ACCOUNT_BASE }/storage/kv/namespaces`, { id: 'kv-new', title: 'my-site-kv', extra: 1 } ],
            [ `GET ${ ACCOUNT_BASE }/workers/subdomain`, { subdomain: 'acme' } ],
            [ `GET ${ SCRIPT_BASE }/versions?page=1&per_page=1`, { items: [ { id: 'v2' }, { id: 'v1' } ] } ],
            [ `GET ${ SCRIPT_BASE }/deployments`, { deployments: [ { id: 'd1', versions: [ { version_id: 'v2', percentage: 100 } ] } ] } ],
            [ `GET ${ SCRIPT_BASE }/secrets`, [ { name: 'B', type: 'secret_text' }, { name: 'A', type: 'secret_text' } ] ],
            [ `PATCH ${ SCRIPT_BASE }/secrets-bulk`, { A: { name: 'A', type: 'secret_text' } } ],
            [ `GET ${ SCRIPT_BASE }/subdomain`, { enabled: false, previews_enabled: true } ],
            [ `POST ${ SCRIPT_BASE }/subdomain`, { enabled: true, previews_enabled: true } ],
            [ `GET ${ ACCOUNT_BASE }/workers/domains?hostname=www.example.com`, [ { id: 'dom', hostname: 'www.example.com', service: 'my-site' } ] ],
            [ `PUT ${ ACCOUNT_BASE }/workers/domains`, { id: 'dom' } ],
            [ `GET https://api.cloudflare.com/client/v4/zones?name=example.com&account.id=${ ACCOUNT_ID }&per_page=50`, [
                { id: 'z1', name: 'example.com', status: 'active', account: { id: ACCOUNT_ID } },
                { id: 'z2', name: 'example.com', status: 'active', account: { id: 'another' } },
            ] ],
        ]);

        const fetchMock = makeRecordingFetch((url, init) => {
            const key = `${ init.method } ${ url.href }`;
            assert(results.has(key), `unexpected request ${ key }`);
            return envelope(true, results.get(key));
        });
        const client = makeClient(fetchMock);

        const created = await client.createKVNamespace('my-site-kv');
        assertEqual('{"id":"kv-new","title":"my-site-kv"}', JSON.stringify(created));
        assertEqual('{"title":"my-site-kv"}', fetchMock.calls[0].init.body);

        assertEqual('acme', await client.getAccountSubdomain());
        assertEqual('v2', await client.getLatestScriptVersionId('my-site'));
        assertEqual('v2', (await client.listScriptDeployments('my-site'))[0].versions[0].version_id);
        assertEqual('A,B', (await client.listScriptSecretNames('my-site')).join(','));

        const names = await client.patchScriptSecrets('my-site', { A: 'value-a' });
        assertEqual('A', names.join(','));
        assertEqual(
            '{"secrets":{"A":{"name":"A","text":"value-a","type":"secret_text"}}}',
            fetchMock.calls[5].init.body,
        );
        assertEqual('application/json', fetchMock.calls[5].init.headers['content-type']);

        assertEqual(false, (await client.getScriptSubdomain('my-site')).enabled);
        assertEqual(true, (await client.enableScriptSubdomain('my-site')).enabled);
        assertEqual('{"enabled":true}', fetchMock.calls[7].init.body);

        assertEqual('dom', (await client.listWorkerDomains({ hostname: 'www.example.com' }))[0].id);
        await client.attachWorkerDomain({ hostname: 'www.example.com', service: 'my-site', zoneId: 'z1' });
        assertEqual('{"hostname":"www.example.com","service":"my-site","zone_id":"z1"}', fetchMock.calls[9].init.body);

        const zones = await client.findZones('example.com');
        assertEqual('z1', zones.map(({ id }) => id).join(','));

        for (const call of fetchMock.calls) {
            assertEqual(`Bearer ${ API_TOKEN }`, call.init.headers.authorization);
        }
    });

    it('sends secrets named constructor and __proto__ like any other', async () => {
        const fetchMock = makeRecordingFetch(() => envelope(true, { constructor: {}, API_KEY: {} }));
        const client = makeClient(fetchMock);
        const secrets = Object.fromEntries([ [ 'constructor', 'value-a' ], [ '__proto__', 'value-b' ] ]);

        const names = await client.patchScriptSecrets('my-site', secrets);
        const sent = JSON.parse(fetchMock.calls[0].init.body, (key, value) => (key === 'secrets' ? Object.entries(value) : value));

        assertEqual('API_KEY,constructor', names.join(','));
        assertEqual(
            '__proto__:value-b,constructor:value-a',
            sent.secrets.map(([ name, { text } ]) => `${ name }:${ text }`).sort().join(','),
        );
        assertMatches('"__proto__":{"name":"__proto__","text":"value-b","type":"secret_text"}', fetchMock.calls[0].init.body);
    });

    it('encodes a script name into the path', async () => {
        const fetchMock = makeRecordingFetch(() => envelope(true, []));

        await makeClient(fetchMock).listScriptSecretNames('a/b c');

        assertEqual(`${ ACCOUNT_BASE }/workers/scripts/a%2Fb%20c/secrets`, fetchMock.calls[0].url.href);
    });

    it('reads no account subdomain from a 404, a null, or an empty one', async () => {
        const answers = [
            () => jsonResponse(404, { success: false, errors: [ { code: 10007, message: 'not found' } ] }),
            () => envelope(true, { subdomain: null }),
            () => envelope(true, { subdomain: '' }),
            () => envelope(true, null),
        ];

        for (const respond of answers) {
            // eslint-disable-next-line no-await-in-loop
            assertEqual(null, await makeClient(makeRecordingFetch(respond)).getAccountSubdomain());
        }
    });

    it('reads no newest version from a 404 or an empty list', async () => {
        const answers = [
            () => jsonResponse(404, { success: false, errors: [ { code: 10007, message: 'not found' } ] }),
            () => envelope(true, { items: [] }),
        ];

        for (const respond of answers) {
            // eslint-disable-next-line no-await-in-loop
            assertEqual(null, await makeClient(makeRecordingFetch(respond)).getLatestScriptVersionId('my-site'));
        }

        // Null lets provisioning upload the placeholder, so nothing else reads as null.
        const unreadable = [
            () => envelope(true, {}),
            () => envelope(true, null),
            () => envelope(true, { items: null }),
            () => envelope(true, { items: [ {} ] }),
            () => envelope(true, [ { id: 'v1' } ]),
        ];

        for (const respond of unreadable) {
            // eslint-disable-next-line no-await-in-loop
            const caught = await catchAsyncError(() => makeClient(makeRecordingFetch(respond)).getLatestScriptVersionId('my-site'));

            assertEqual('CloudflareApiError', caught.name);
            assertMatches('can\'t read', caught.message);
        }

        const forbidden = makeRecordingFetch((url) => {
            if (url.href.endsWith('/tokens/verify')) {
                return envelope(true, { status: 'active' });
            }
            return jsonResponse(403, { success: false, errors: [] });
        });
        const error = await catchAsyncError(() => makeClient(forbidden).getLatestScriptVersionId('my-site'));

        assertEqual('CloudflareApiError', error.name);
        assertEqual(403, error.status);
    });

    it('uploads a script as multipart with a metadata part and module parts', async () => {
        const fetchMock = makeRecordingFetch(() => envelope(true, { id: 'my-site' }));
        const metadata = { main_module: 'placeholder.js', compatibility_date: '2026-12-01', bindings: [] };

        const result = await makeClient(fetchMock).uploadScript('my-site', {
            metadata,
            modules: [ { name: 'placeholder.js', content: 'export default {};', contentType: 'application/javascript+module' } ],
        });

        const { url, init } = fetchMock.calls[0];

        assertEqual('my-site', result.id);
        assertEqual('PUT', init.method);
        assertEqual(SCRIPT_BASE, url.href);
        assertUndefined(init.headers['content-type']);
        assert(init.body instanceof FormData, 'the body is FormData');

        const metadataPart = init.body.get('metadata');
        const modulePart = init.body.get('placeholder.js');

        assertEqual(JSON.stringify(metadata), await metadataPart.text());
        assertEqual('application/javascript+module', modulePart.type);
        assertEqual('placeholder.js', modulePart.name);
        assertEqual('export default {};', await modulePart.text());
    });

    it('asks for strict inheritance only when told to, as a multipart PUT', async () => {
        const fetchMock = makeRecordingFetch(() => envelope(true, { id: 'my-site' }));
        const client = makeClient(fetchMock);
        const upload = {
            metadata: { main_module: 'cloudflare-server.js', bindings: [ { type: 'inherit', name: 'DEPLOY_KEY_HASH' } ] },
            modules: [ { name: 'cloudflare-server.js', content: 'export default {};', contentType: 'application/javascript+module' } ],
        };

        await client.uploadScript('my-site', upload);
        await client.uploadScript('my-site', upload, {});
        await client.uploadScript('my-site', upload, { bindingsInherit: 'strict' });

        const [ plain, empty, strict ] = fetchMock.calls;

        assertEqual(SCRIPT_BASE, plain.url.href);
        assertEqual(SCRIPT_BASE, empty.url.href);
        assertEqual(`${ SCRIPT_BASE }?bindings_inherit=strict`, strict.url.href);
        assertEqual('PUT', strict.init.method);
        assert(strict.init.body instanceof FormData, 'the body is FormData');
        assertUndefined(strict.init.headers['content-type']);
        assertEqual(JSON.stringify(upload.metadata), await strict.init.body.get('metadata').text());
    });

    it('refuses any other inheritance mode before a request', async () => {
        const fetchMock = makeRecordingFetch(() => envelope(true, {}));
        const upload = {
            metadata: { main_module: 'a.js' },
            modules: [ { name: 'a.js', content: '', contentType: 'application/javascript+module' } ],
        };

        for (const bindingsInherit of [ 'loose', true, '', null ]) {
            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(() => makeClient(fetchMock).uploadScript('my-site', upload, { bindingsInherit }));

            assertMatches('bindingsInherit must be "strict"', error?.message);
        }

        assertEqual(0, fetchMock.calls.length);
    });

    it('reads one version, and removes the text of every binding that is not plain text', async () => {
        const sentinel = makeSentinel();
        const fetchMock = makeRecordingFetch(() => envelope(true, {
            id: 'v 2',
            number: 7,
            metadata: { source: 'api' },
            resources: {
                bindings: [
                    { type: 'plain_text', name: 'BUILD_ID', text: 'build-1' },
                    { type: 'secret_text', name: 'DEPLOY_KEY_HASH', text: sentinel },
                    { type: 'secret_key', name: 'SIGNING_KEY', text: sentinel, format: 'raw' },
                    { type: 'kv_namespace', name: 'KEY_VALUE_STORE', namespace_id: 'kv' },
                ],
                script: { etag: 'e' },
                script_runtime: { compatibility_date: '2026-12-01' },
            },
        }));

        const version = await makeClient(fetchMock).getScriptVersion('my-site', 'v 2');
        const { url, init } = fetchMock.calls[0];

        assertEqual('GET', init.method);
        assertEqual(`${ SCRIPT_BASE }/versions/v%202`, url.href);
        assertEqual(7, version.number);
        assertEqual('build-1', version.resources.bindings[0].text);
        assertEqual('{"type":"secret_text","name":"DEPLOY_KEY_HASH"}', JSON.stringify(version.resources.bindings[1]));
        assertEqual('raw', version.resources.bindings[2].format);
        assertEqual('kv', version.resources.bindings[3].namespace_id);
        assertEqual('2026-12-01', version.resources.script_runtime.compatibility_date);
        assertNotMatches(sentinel, JSON.stringify(version));
    });

    it('returns a version it can\'t read the bindings of as it is, and requires a version id', async () => {
        const fetchMock = makeRecordingFetch(() => envelope(true, { id: 'v2', resources: {} }));
        const client = makeClient(fetchMock);

        assertEqual('{"id":"v2","resources":{}}', JSON.stringify(await client.getScriptVersion('my-site', 'v2')));
        assertMatches('requires a versionId', (await catchAsyncError(() => client.getScriptVersion('my-site'))).message);
        assertMatches('requires a scriptName', (await catchAsyncError(() => client.getScriptVersion('', 'v2'))).message);
    });

    it('follows KV pages until a short page', async () => {
        const fetchMock = makeRecordingFetch((url) => {
            const page = Number(url.searchParams.get('page'));
            const count = page < 3 ? 1000 : 2;
            const result = Array.from({ length: count }, (_, index) => ({ id: `${ page }-${ index }`, title: `t${ page }-${ index }`, extra: true }));
            return jsonResponse(200, { success: true, errors: [], result, result_info: { count, page, per_page: 1000 } });
        });

        const namespaces = await makeClient(fetchMock).listKVNamespaces();

        assertEqual(2002, namespaces.length);
        assertEqual(3, fetchMock.calls.length);
        assertEqual(`${ ACCOUNT_BASE }/storage/kv/namespaces?page=2&per_page=1000`, fetchMock.calls[1].url.href);
        assertEqual('id,title', Object.keys(namespaces[0]).join(','));
    });

    it('follows D1 pages by total_count, and maps each uuid to id', async () => {
        const fetchMock = makeRecordingFetch((url) => {
            const page = Number(url.searchParams.get('page'));
            const count = page < 2 ? 1000 : 1;
            const result = Array.from({ length: count }, (_, index) => ({
                uuid: `uuid-${ page }-${ index }`,
                name: `db-${ page }-${ index }`,
                created_at: '2026-12-18T00:00:00Z',
            }));
            return jsonResponse(200, {
                success: true,
                errors: [],
                result,
                result_info: { count, page, per_page: 1000, total_count: 1001 },
            });
        });

        const databases = await makeClient(fetchMock).listD1Databases();

        assertEqual(1001, databases.length);
        assertEqual(2, fetchMock.calls.length);
        assertEqual(`${ ACCOUNT_BASE }/d1/database?page=1&per_page=1000`, fetchMock.calls[0].url.href);
        assertEqual('{"id":"uuid-1-0","name":"db-1-0"}', JSON.stringify(databases[0]));
    });

    it('stops listing D1 databases at a short page when there is no total_count', async () => {
        const fetchMock = makeRecordingFetch(() => jsonResponse(200, {
            success: true,
            errors: [],
            result: [ { uuid: 'u1', name: 'db' } ],
            result_info: {},
        }));

        const databases = await makeClient(fetchMock).listD1Databases();

        assertEqual(1, databases.length);
        assertEqual(1, fetchMock.calls.length);
    });

    it('creates a D1 database by name, once, and checks the name first', async () => {
        const fetchMock = makeRecordingFetch(() => envelope(true, { uuid: 'd1-uuid', name: 'my-site-document-store', version: 'production' }));
        const client = makeClient(fetchMock);

        const created = await client.createD1Database('my-site-document-store');

        assertEqual('{"id":"d1-uuid","name":"my-site-document-store"}', JSON.stringify(created));
        assertEqual('POST', fetchMock.calls[0].init.method);
        assertEqual(`${ ACCOUNT_BASE }/d1/database`, fetchMock.calls[0].url.href);
        assertEqual('{"name":"my-site-document-store"}', fetchMock.calls[0].init.body);

        assertMatches('requires a name', (await catchAsyncError(() => client.createD1Database())).message);
        assertMatches('letters, digits', (await catchAsyncError(() => client.createD1Database('-bad'))).message);
        assertEqual(1, fetchMock.calls.length);

        const serverError = makeRecordingFetch(() => jsonResponse(500, { success: false, errors: [ { code: 1, message: 'boom' } ] }));
        await catchAsyncError(() => makeClient(serverError).createD1Database('db'));
        assertEqual(1, serverError.calls.length, 'a write is never retried');
    });

    it('reads an R2 bucket by name, null for a 404 and nothing else', async () => {
        const found = makeRecordingFetch(() => envelope(true, { name: 'my-site-files', location: 'WNAM' }));

        assertEqual('{"name":"my-site-files"}', JSON.stringify(await makeClient(found).getR2Bucket('my-site-files')));
        assertEqual('GET', found.calls[0].init.method);
        assertEqual(`${ ACCOUNT_BASE }/r2/buckets/my-site-files`, found.calls[0].url.href);

        const respondWith = (status, code) => makeRecordingFetch(() => {
            return jsonResponse(status, { success: false, errors: [ { code, message: 'from Cloudflare' } ] });
        });

        assertEqual(null, await makeClient(respondWith(404, 10006)).getR2Bucket('my-site-files'));

        const error = await catchAsyncError(() => makeClient(respondWith(400, 10005)).getR2Bucket('my-site-files'));

        assertEqual('CloudflareApiError', error?.name);
        assertMatches('from Cloudflare', error.message);
        assertMatches('requires a name', (await catchAsyncError(() => makeClient(found).getR2Bucket())).message);
    });

    it('creates an R2 bucket by name, once, with no location or jurisdiction', async () => {
        const fetchMock = makeRecordingFetch(() => envelope(true, { name: 'my-site-files' }));
        const client = makeClient(fetchMock);

        assertEqual('{"name":"my-site-files"}', JSON.stringify(await client.createR2Bucket('my-site-files')));
        assertEqual('POST', fetchMock.calls[0].init.method);
        assertEqual(`${ ACCOUNT_BASE }/r2/buckets`, fetchMock.calls[0].url.href);
        assertEqual('{"name":"my-site-files"}', fetchMock.calls[0].init.body);
        assertEqual(undefined, fetchMock.calls[0].init.headers['cf-r2-jurisdiction']);
        assertMatches('requires a name', (await catchAsyncError(() => client.createR2Bucket())).message);

        const serverError = makeRecordingFetch(() => jsonResponse(500, { success: false, errors: [ { code: 1, message: 'boom' } ] }));
        const error = await catchAsyncError(() => makeClient(serverError).createR2Bucket('my-site-files'));

        assertMatches('boom', error.message);
        assertEqual(1, serverError.calls.length, 'a write is never retried');
    });

    it('follows Durable Object and DNS pages by total_pages', async () => {
        const pagedFetch = () => makeRecordingFetch((url) => {
            const page = Number(url.searchParams.get('page'));
            return jsonResponse(200, {
                success: true,
                errors: [],
                result: [ { id: `item-${ page }`, class: 'C', script: 'my-site', name: 'n', type: 'A' } ],
                result_info: { page, total_pages: 2 },
            });
        });

        const durableFetch = pagedFetch();
        const namespaces = await makeClient(durableFetch).listDurableObjectNamespaces();

        assertEqual('item-1,item-2', namespaces.map(({ id }) => id).join(','));
        assertEqual(`${ ACCOUNT_BASE }/workers/durable_objects/namespaces?page=1&per_page=1000`, durableFetch.calls[0].url.href);

        const dnsFetch = pagedFetch();
        const records = await makeClient(dnsFetch).listDnsRecords('zone-1', 'www.example.com');

        assertEqual(2, records.length);
        assertEqual('id,name,type', Object.keys(records[0]).join(','));
        assertEqual(
            'https://api.cloudflare.com/client/v4/zones/zone-1/dns_records?name.exact=www.example.com&page=1&per_page=100',
            dnsFetch.calls[0].url.href,
        );
    });

    it('stops reading a list at 100 pages', async () => {
        const fetchMock = makeRecordingFetch(() => jsonResponse(200, {
            success: true,
            errors: [],
            result: [ { id: 'x' } ],
            result_info: { total_pages: 1000 },
        }));

        const error = await catchAsyncError(() => makeClient(fetchMock).listDurableObjectNamespaces());

        assertMatches('more than 100 pages', error.message);
        assertEqual(100, fetchMock.calls.length);
    });

    it('retries a GET on a 5xx, three tries in all, with the waits between them', async () => {
        const waits = [];
        let count = 0;
        const fetchMock = makeRecordingFetch(() => {
            count += 1;
            return count < 3 ? jsonResponse(503, { success: false, errors: [] }) : envelope(true, []);
        });

        const names = await makeClient(fetchMock, { wait: async (ms) => waits.push(ms) }).listScriptSecretNames('my-site');

        assertEqual(0, names.length);
        assertEqual(3, fetchMock.calls.length);
        assertEqual('250,1000', waits.join(','));

        const failing = makeRecordingFetch(() => jsonResponse(500, { success: false, errors: [] }));
        const error = await catchAsyncError(() => makeClient(failing).listScriptSecretNames('my-site'));

        assertEqual('CloudflareApiError', error.name);
        assertEqual(500, error.status);
        assertEqual(3, failing.calls.length);
    });

    it('retries a GET on a network failure, then reports Cloudflare unreachable', async () => {
        const fetchMock = makeRecordingFetch(throwNetworkError);

        const error = await catchAsyncError(() => makeClient(fetchMock).listScriptSecretNames('my-site'));

        assertEqual('CloudflareUnreachableError', error.name);
        assertEqual('CloudflareUnreachableError', error.code);
        assertEqual(3, fetchMock.calls.length);
        assertMatches('GET /client/v4/accounts/', error.message);
        assertNotMatches(API_TOKEN, describeErrorText(error));
        assertUndefined(error.cause);
    });

    it('never retries a write', async () => {
        const serverError = makeRecordingFetch(() => jsonResponse(503, { success: false, errors: [] }));
        const caught = await catchAsyncError(() => makeClient(serverError).createKVNamespace('kv'));

        assertEqual('CloudflareApiError', caught.name);
        assertEqual(1, serverError.calls.length);

        const networkFailure = makeRecordingFetch(throwNetworkError);
        const unreachable = await catchAsyncError(() => makeClient(networkFailure).patchScriptSecrets('my-site', { A: 'a' }));

        assertEqual('CloudflareUnreachableError', unreachable.name);
        assertEqual(1, networkFailure.calls.length);
    });

    it('turns a 429 into CloudflareRateLimitedError at once, with the wait', async () => {
        const cases = [
            [ '300', 300, 'Wait 300 seconds' ],
            [ undefined, null, 'about five minutes' ],
        ];

        for (const [ retryAfter, seconds, text ] of cases) {
            const fetchMock = makeRecordingFetch(() => new Response('{}', {
                status: 429,
                headers: retryAfter ? { 'retry-after': retryAfter } : {},
            }));

            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(() => makeClient(fetchMock).listKVNamespaces());

            assertEqual('CloudflareRateLimitedError', error.name);
            assertEqual(seconds, error.retryAfterSeconds);
            assertEqual(seconds, error.data.retryAfterSeconds);
            assertMatches(text, error.message);
            assertEqual(1, fetchMock.calls.length);
        }
    });

    it('keeps the token and every secret text out of the errors of a secret write', async () => {
        const sentinel = makeSentinel();
        const echo = `bad value ${ sentinel } and token ${ API_TOKEN }`;
        const answers = [
            () => jsonResponse(400, { success: false, errors: [ { code: 1, message: echo } ] }),
            () => jsonResponse(200, { success: false, errors: [ { code: 1, message: echo } ] }),
            () => new Response(`<html>${ echo }</html>`, { status: 502 }),
        ];

        for (const respond of answers) {
            // eslint-disable-next-line no-await-in-loop
            const error = await catchAsyncError(() => makeClient(makeRecordingFetch(respond)).patchScriptSecrets('my-site', { A: sentinel }));
            const text = describeErrorText(error);

            assertEqual('CloudflareApiError', error.name);
            assertNotMatches(sentinel, text);
            assertNotMatches(API_TOKEN, text);
            assertMatches('[redacted]', error.message);
        }
    });

    it('keeps secret binding texts out of the errors of an upload', async () => {
        const sentinel = makeSentinel();
        const fetchMock = makeRecordingFetch(() => jsonResponse(400, {
            success: false,
            errors: [ { code: 1, message: `binding DEPLOY_KEY_HASH=${ sentinel } refused` } ],
        }));

        const error = await catchAsyncError(() => makeClient(fetchMock).uploadScript('my-site', {
            metadata: {
                main_module: 'placeholder.js',
                bindings: [ { type: 'secret_text', name: 'DEPLOY_KEY_HASH', text: sentinel } ],
            },
            modules: [ { name: 'placeholder.js', content: '', contentType: 'application/javascript+module' } ],
        }));

        assertNotMatches(sentinel, describeErrorText(error));
        assertMatches('DEPLOY_KEY_HASH=[redacted]', error.message);
    });

    it('reports an account-owned token as valid', async () => {
        const fetchMock = makeRecordingFetch((url) => {
            if (url.href === VERIFY_URL) {
                return jsonResponse(401, { success: false, errors: [ { code: 1000, message: 'Invalid API Token' } ] });
            }
            if (url.href === ACCOUNT_VERIFY_URL) {
                return envelope(true, { status: 'active' });
            }
            return jsonResponse(403, { success: false, errors: [] });
        });

        const verification = await makeClient(fetchMock).verifyToken();

        assertEqual('valid', verification.status);
        assertEqual('active', verification.detail);
        assertEqual(ACCOUNT_VERIFY_URL, fetchMock.calls[1].url.href);

        const error = await catchAsyncError(() => makeClient(fetchMock).listKVNamespaces());

        assertEqual('valid', error.tokenStatus);
    });
});

function makeClient(fetchMock, options) {
    return new CloudflareAPIClient({
        accountId: ACCOUNT_ID,
        apiToken: API_TOKEN,
        fetch: fetchMock,
        wait: async () => {},
        ...options,
    });
}

function makeSentinel() {
    return `sentinel-secret-value-${ Math.random().toString(16).slice(2) }`;
}

// Every string an error exposes, its own properties included.
function describeErrorText(error) {
    return [
        error.message,
        String(error.stack),
        JSON.stringify(error),
        JSON.stringify(error.errors ?? []),
        String(error.url),
    ].join('\n');
}

function makeRecordingFetch(respond) {
    const calls = [];

    async function fetchMock(url, init) {
        calls.push({ url, init });
        return respond(url, init);
    }

    fetchMock.calls = calls;
    return fetchMock;
}

function envelope(success, result) {
    return jsonResponse(200, { success, errors: [], messages: [], result });
}

function jsonResponse(status, body) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

function throwNetworkError() {
    throw new TypeError('network down');
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
