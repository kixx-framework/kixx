import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { sha256HexBytes } from '../../../lib/canonical-hash.js';
import { serializePayloadIndex } from '../../../lib/payload/payload-index.js';
import { createUrlPayload } from '../../../lib/payload/url-payload.js';


const BASE_URL = 'https://jsr.io/@kixx/dev/7.1.0/';

const encode = (text) => new TextEncoder().encode(text);

// Logical path to bytes, served at its package path.
const PAYLOAD_FILES = {
    'kixx/plugin.json': encode('{ "version": "7.1.0" }'),
    'skeleton/package.json': encode('{}'),
    'themes/2027/public/favicon.ico': Uint8Array.from([ 0, 1, 254, 255 ]),
    'themes/2027/pages/my page.json': encode('{}'),
};

const PACKAGE_FILES = {
    'payload/kixx/plugin.json.payload': PAYLOAD_FILES['kixx/plugin.json'],
    'payload/skeleton/package.json.payload': PAYLOAD_FILES['skeleton/package.json'],
    'payload/themes/2027/public/favicon.ico.payload': PAYLOAD_FILES['themes/2027/public/favicon.ico'],
    'payload/themes/2027/pages/my%20page.json.payload': PAYLOAD_FILES['themes/2027/pages/my page.json'],
};

function makeIndexText(files = PAYLOAD_FILES) {
    const digests = {};

    for (const [ logicalPath, bytes ] of Object.entries(files)) {
        digests[logicalPath] = sha256HexBytes(bytes);
    }

    return serializePayloadIndex({ kixxVersion: '7.1.0', files: digests });
}

// A fake fetch serving package files under BASE_URL, recording each URL.
function makeFetch(packageFiles = { ...PACKAGE_FILES, 'payload/index.json': encode(makeIndexText()) }) {
    const requests = [];

    const fakeFetch = async (url) => {
        requests.push(String(url));

        const packagePath = String(url).slice(BASE_URL.length);
        const bytes = packageFiles[packagePath];

        if (!bytes) {
            return new Response('Not Found', { status: 404 });
        }

        return new Response(bytes, { status: 200 });
    };

    fakeFetch.requests = requests;

    return fakeFetch;
}

describe('createUrlPayload', ({ it }) => {

    it('reads the version and the file list from payload/index.json', async () => {
        const fakeFetch = makeFetch();
        const payload = await createUrlPayload({ baseUrl: BASE_URL, fetch: fakeFetch });

        assertEqual('7.1.0', payload.version);
        assertEqual(
            JSON.stringify(Object.keys(PAYLOAD_FILES).sort()),
            JSON.stringify(await payload.listFiles()),
        );
        assertEqual(
            JSON.stringify([ 'themes/2027/pages/my page.json', 'themes/2027/public/favicon.ico' ]),
            JSON.stringify(await payload.listFiles('themes/')),
        );
        assertEqual(JSON.stringify([ '2027' ]), JSON.stringify(await payload.listThemes()));
        assertEqual(JSON.stringify([ `${ BASE_URL }payload/index.json` ]), JSON.stringify(fakeFetch.requests));
    });

    // CLI-4: the payload says which plugins it carries.
    it('lists the plugin names from the index: each directory with a plugin.json', async () => {
        const files = {
            ...PAYLOAD_FILES,
            'plugins/zeta/plugin.json': encode('{}'),
            'plugins/blog/plugin.json': encode('{}'),
            'plugins/blog/lib/mod.js': encode('export {};\n'),
            'plugins/blog/fixtures/plugin.json': encode('{}'),
            'plugins/not-a-plugin/lib/mod.js': encode('export {};\n'),
        };
        const fakeFetch = makeFetch({ 'payload/index.json': encode(makeIndexText(files)) });
        const payload = await createUrlPayload({ baseUrl: BASE_URL, fetch: fakeFetch });

        assertEqual(JSON.stringify([ 'blog', 'zeta' ]), JSON.stringify(await payload.listPlugins()));
        assertEqual(JSON.stringify([ `${ BASE_URL }payload/index.json` ]), JSON.stringify(fakeFetch.requests));
        assert(Object.isFrozen(payload), 'the payload is frozen');
    });

    it('lists no plugin when the index holds none', async () => {
        const payload = await createUrlPayload({ baseUrl: BASE_URL, fetch: makeFetch() });

        assertEqual('[]', JSON.stringify(await payload.listPlugins()));
    });

    it('fetches a file at its package path and checks its SHA-256', async () => {
        const fakeFetch = makeFetch();
        const payload = await createUrlPayload({ baseUrl: BASE_URL, fetch: fakeFetch });

        assertEqual('0,1,254,255', (await payload.readFile('themes/2027/public/favicon.ico')).join(','));
        assertEqual('{}', new TextDecoder().decode(await payload.readFile('skeleton/package.json')));
        assertEqual('{}', new TextDecoder().decode(await payload.readFile('themes/2027/pages/my page.json')));

        assert(fakeFetch.requests.includes(`${ BASE_URL }payload/themes/2027/public/favicon.ico.payload`), 'theme file URL');
        assert(fakeFetch.requests.includes(`${ BASE_URL }payload/skeleton/package.json.payload`), 'skeleton file URL');
        assert(fakeFetch.requests.includes(`${ BASE_URL }payload/themes/2027/pages/my%20page.json.payload`), 'encoded URL');
    });

    it('throws naming the path when a file doesn\'t match its SHA-256', async () => {
        const fakeFetch = makeFetch({
            ...PACKAGE_FILES,
            'payload/index.json': encode(makeIndexText()),
            'payload/kixx/plugin.json.payload': encode('{ "version": "6.0.0" }'),
        });
        const payload = await createUrlPayload({ baseUrl: BASE_URL, fetch: fakeFetch });

        const error = await catchAsyncError(() => payload.readFile('kixx/plugin.json'));

        assertEqual('Error', error?.name);
        assertMatches('"kixx/plugin.json"', error.message);
        assertMatches('SHA-256', error.message);
    });

    it('throws naming the path when a listed file answers 404', async () => {
        const packageFiles = { ...PACKAGE_FILES, 'payload/index.json': encode(makeIndexText()) };
        delete packageFiles['payload/themes/2027/public/favicon.ico.payload'];

        const payload = await createUrlPayload({ baseUrl: BASE_URL, fetch: makeFetch(packageFiles) });
        const error = await catchAsyncError(() => payload.readFile('themes/2027/public/favicon.ico'));

        assertEqual('Error', error?.name);
        assertMatches('"themes/2027/public/favicon.ico"', error.message);
        assertMatches('answered 404', error.message);
    });

    it('throws naming the index when it is missing', async () => {
        const error = await catchAsyncError(() => createUrlPayload({ baseUrl: BASE_URL, fetch: makeFetch(PACKAGE_FILES) }));

        assertEqual('Error', error?.name);
        assertMatches('payload/index.json', error.message);
        assertMatches('answered 404', error.message);
    });

    it('throws naming the index when fetching it fails', async () => {
        const cause = new TypeError('network down');
        const error = await catchAsyncError(() => createUrlPayload({
            baseUrl: BASE_URL,
            fetch: async () => {
                throw cause;
            },
        }));

        assertMatches('payload/index.json', error?.message);
        assertEqual(cause, error.cause);
    });

    it('throws when the index has another payloadVersion', async () => {
        const indexText = JSON.stringify({ payloadVersion: 2, kixxVersion: '7.1.0', files: {} });
        const error = await catchAsyncError(() => createUrlPayload({
            baseUrl: BASE_URL,
            fetch: makeFetch({ 'payload/index.json': encode(indexText) }),
        }));

        assertMatches('payloadVersion 2', error?.message);
    });

    it('refuses an index path that climbs out of the package', async () => {
        const indexText = JSON.stringify({
            payloadVersion: 1,
            kixxVersion: '7.1.0',
            files: { 'kixx/../../secret': 'a'.repeat(64) },
        });
        const error = await catchAsyncError(() => createUrlPayload({
            baseUrl: BASE_URL,
            fetch: makeFetch({ 'payload/index.json': encode(indexText) }),
        }));

        assertMatches('invalid files map', error?.message);
    });

    it('refuses to read a path the index doesn\'t list, naming it', async () => {
        const payload = await createUrlPayload({ baseUrl: BASE_URL, fetch: makeFetch() });
        const error = await catchAsyncError(() => payload.readFile('kixx/missing.js'));

        assertMatches('"kixx/missing.js"', error?.message);
    });
});

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
