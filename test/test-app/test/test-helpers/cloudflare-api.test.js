import util from 'node:util';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';

import { createCloudflareApi } from '../../../../test-app/test/test-helpers/cloudflare-api.js';


// Sentinels: neither may show up in an error.
const API_TOKEN = `token-${ crypto.randomUUID() }`;
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';

const BASE = `https://api.cloudflare.com/client/v4/accounts/${ ACCOUNT_ID }`;


// A fetch that answers from a list of canned responses, in order, and
// records each request.
function createFakeFetch(responses) {
    const requests = [];
    const queue = [ ...responses ];

    async function fakeFetch(url, init) {
        requests.push({ url, method: init.method, headers: init.headers, redirect: init.redirect });

        const next = queue.shift();

        if (next instanceof Error) {
            throw next;
        }

        assert(next, `no canned response for ${ init.method } ${ url }`);

        const { status = 200, body } = next;

        if (body === undefined) {
            return new Response(null, { status });
        }

        return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    }

    return { fakeFetch, requests };
}

function envelope(result, extra = {}) {
    return { success: true, errors: [], messages: [], result, ...extra };
}

function createApi(responses) {
    const { fakeFetch, requests } = createFakeFetch(responses);
    const api = createCloudflareApi({ apiToken: API_TOKEN, accountId: ACCOUNT_ID, fetch: fakeFetch });

    return { api, requests };
}

async function catchRejection(promise) {
    try {
        await promise;
    } catch (error) {
        return error;
    }

    return null;
}

function assertShowsNoCredential(error) {
    const shown = `${ error.message }\n${ util.inspect(error) }`;

    assertFalsy(shown.includes(API_TOKEN), 'the error shows the token');
    assertFalsy(shown.includes(ACCOUNT_ID), 'the error shows the account id');
}


describe('test-app/test/test-helpers/cloudflare-api.js', ({ it }) => {
    it('sends the token as a bearer token, asks for JSON, and follows no redirect', async () => {
        const { api, requests } = createApi([ { body: envelope([]) } ]);

        await api.listSecretNames('my-worker');

        assertEqual(1, requests.length);
        assertEqual('GET', requests[0].method);
        assertEqual(`${ BASE }/workers/scripts/my-worker/secrets`, requests[0].url);
        assertEqual(`Bearer ${ API_TOKEN }`, requests[0].headers.authorization);
        assertEqual('application/json', requests[0].headers.accept);
        assertEqual('manual', requests[0].redirect);
    });

    it('getLatestVersionId() reads the first version, and null for none or a missing Worker', async () => {
        const { api, requests } = createApi([
            { body: envelope({ items: [ { id: 'version-2' }, { id: 'version-1' } ] }) },
            { body: envelope({ items: [] }) },
            { status: 404, body: { success: false, errors: [ { code: 10007, message: 'not found' } ] } },
        ]);

        assertEqual('version-2', await api.getLatestVersionId('my-worker'));
        assertEqual(null, await api.getLatestVersionId('my-worker'));
        assertEqual(null, await api.getLatestVersionId('my-worker'));

        assertEqual(`${ BASE }/workers/scripts/my-worker/versions?page=1&per_page=1`, requests[0].url);
    });

    it('listSecretNames() resolves the names, sorted, and nothing else', async () => {
        const { api } = createApi([
            { body: envelope([ { name: 'B_SECRET', type: 'secret_text' }, { name: 'A_SECRET', type: 'secret_text' } ]) },
        ]);

        assertEqual('A_SECRET,B_SECRET', (await api.listSecretNames('my-worker')).join(','));
    });

    it('isOnWorkersDev() reads the script\'s workers.dev flag', async () => {
        const { api, requests } = createApi([
            { body: envelope({ enabled: true, previews_enabled: true }) },
            { body: envelope({ enabled: false, previews_enabled: false }) },
        ]);

        assertEqual(true, await api.isOnWorkersDev('my-worker'));
        assertEqual(false, await api.isOnWorkersDev('my-worker'));
        assertEqual(`${ BASE }/workers/scripts/my-worker/subdomain`, requests[0].url);
    });

    it('getKvNamespace() resolves the id and title, and null for a 404', async () => {
        const { api, requests } = createApi([
            { body: envelope({ id: 'ns-1', title: 'my-worker-key-value-store', supports_url_encoding: true }) },
            { status: 404, body: { success: false, errors: [ { code: 10013 } ] } },
        ]);

        const found = await api.getKvNamespace('ns-1');

        assertEqual('ns-1', found.id);
        assertEqual('my-worker-key-value-store', found.title);
        assertEqual('id,title', Object.keys(found).join(','));
        assertEqual(null, await api.getKvNamespace('ns-2'));
        assertEqual(`${ BASE }/storage/kv/namespaces/ns-1`, requests[0].url);
    });

    it('findKvNamespacesByTitle() follows the pages and keeps only the titles asked for', async () => {
        const fullPage = Array.from({ length: 1000 }, (_, index) => ({ id: `other-${ index }`, title: `other-${ index }` }));

        fullPage[10] = { id: 'ns-1', title: 'mine-1' };

        const { api, requests } = createApi([
            { body: envelope(fullPage) },
            { body: envelope([ { id: 'ns-2', title: 'mine-2' }, { id: 'other', title: 'not-mine' } ]) },
        ]);

        const found = await api.findKvNamespacesByTitle([ 'mine-1', 'mine-2' ]);

        assertEqual('ns-1:mine-1,ns-2:mine-2', found.map(({ id, title }) => `${ id }:${ title }`).join(','));
        assertEqual(2, requests.length);
        assertEqual(`${ BASE }/storage/kv/namespaces?page=1&per_page=1000`, requests[0].url);
        assertEqual(`${ BASE }/storage/kv/namespaces?page=2&per_page=1000`, requests[1].url);
    });

    it('listWorkerDomains() asks for the hostname and keeps only its domains', async () => {
        const { api, requests } = createApi([
            {
                body: envelope([
                    { id: 'domain-1', hostname: 'it.example.com', service: 'my-worker', zone_id: 'zone-1', zone_name: 'example.com' },
                    { id: 'domain-2', hostname: 'other.example.com', service: 'other', zone_id: 'zone-1' },
                ]),
            },
        ]);

        const domains = await api.listWorkerDomains('it.example.com');

        assertEqual(1, domains.length);
        assertEqual('domain-1', domains[0].id);
        assertEqual('my-worker', domains[0].service);
        assertEqual('zone-1', domains[0].zoneId);
        assertEqual(`${ BASE }/workers/domains?hostname=it.example.com`, requests[0].url);
    });

    it('the deletes send DELETE to their paths, the Worker\'s with force, and resolve false for a 404', async () => {
        const { api, requests } = createApi([
            { body: envelope(null) },
            { status: 404, body: { success: false, errors: [ { code: 10007 } ] } },
            { body: envelope(null) },
            { body: envelope(null) },
        ]);

        assertEqual(true, await api.deleteWorker('my-worker'));
        assertEqual(false, await api.deleteWorker('my-worker'));
        assertEqual(true, await api.deleteKvNamespace('ns-1'));
        assertEqual(true, await api.deleteWorkerDomain('domain-1'));

        assert(requests.every(({ method }) => method === 'DELETE'), 'every request is a DELETE');
        assertEqual(`${ BASE }/workers/scripts/my-worker?force=true`, requests[0].url);
        assertEqual(`${ BASE }/storage/kv/namespaces/ns-1`, requests[2].url);
        assertEqual(`${ BASE }/workers/domains/domain-1`, requests[3].url);
    });

    it('a 204 with no body is a success', async () => {
        const { api } = createApi([ { status: 204 } ]);

        assertEqual(true, await api.deleteWorkerDomain('domain-1'));
    });

    it('encodes each path segment', async () => {
        const { api, requests } = createApi([ { body: envelope([]) } ]);

        await api.listSecretNames('a/b');

        assertEqual(`${ BASE }/workers/scripts/a%2Fb/secrets`, requests[0].url);
    });

    it('a refused request names the method, the path, the status, and the codes, and no credential', async () => {
        const { api } = createApi([
            { status: 403, body: { success: false, errors: [ { code: 10000, message: `Authentication error ${ API_TOKEN }` } ] } },
        ]);

        const error = await catchRejection(api.listSecretNames('my-worker'));

        assert(error, 'expected a rejection');
        assertEqual(
            'The Cloudflare API refused the request: GET /accounts/{account_id}/workers/scripts/my-worker/secrets: '
            + 'HTTP 403 (Cloudflare error codes 10000)',
            error.message,
        );
        assertShowsNoCredential(error);
    });

    it('a 404 is refused where no 404 is expected', async () => {
        const { api } = createApi([ { status: 404, body: 'not json' } ]);

        const error = await catchRejection(api.listSecretNames('my-worker'));

        assert(error, 'expected a rejection');
        assertMatches('HTTP 404', error.message);
        assertShowsNoCredential(error);
    });

    it('an answer of 200 with success false is refused', async () => {
        const { api } = createApi([ { body: { success: false, errors: [ { code: 7003 } ] } } ]);

        const error = await catchRejection(api.isOnWorkersDev('my-worker'));

        assert(error, 'expected a rejection');
        assertMatches('HTTP 200 (Cloudflare error codes 7003)', error.message);
    });

    it('a network failure names the request, and carries no cause', async () => {
        const { api } = createApi([ new Error(`connect failed with ${ API_TOKEN } at ${ ACCOUNT_ID }`) ]);

        const error = await catchRejection(api.deleteKvNamespace('ns-1'));

        assert(error, 'expected a rejection');
        assertEqual('The Cloudflare API request failed: DELETE /accounts/{account_id}/storage/kv/namespaces/ns-1', error.message);
        assertEqual(undefined, error.cause);
        assertShowsNoCredential(error);
    });

    it('refuses a missing or malformed token or account id, and shows no value', () => {
        const cases = [
            { apiToken: '', accountId: ACCOUNT_ID, expected: 'apiToken' },
            { apiToken: `${ API_TOKEN } x`, accountId: ACCOUNT_ID, expected: 'apiToken' },
            { apiToken: API_TOKEN, accountId: 'ABCDEF', expected: 'accountId' },
            { apiToken: API_TOKEN, accountId: undefined, expected: 'accountId' },
        ];

        for (const { apiToken, accountId, expected } of cases) {
            let error = null;

            try {
                createCloudflareApi({ apiToken, accountId, fetch: () => {} });
            } catch (caught) {
                error = caught;
            }

            assert(error, `expected a throw for ${ expected }`);
            assertMatches(expected, error.message);
            assertFalsy(error.message.includes(API_TOKEN), 'the message shows the token');
        }
    });
});
