import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import { sha256HexBytes } from '../../devkit/lib/canonical-hash.js';
import { serializePayloadIndex } from '../../devkit/lib/payload/payload-index.js';
import { checkPublishedPayload } from '../../tools/lib/published-payload.js';


const VERSION = '7.1.0';
const BASE_URL = 'https://jsr.io/@kixx/dev/';

const encode = (text) => new TextEncoder().encode(text);

// Logical path to the bytes that were staged.
const PAYLOAD_FILES = {
    'kixx/plugin.json': encode('{ "version": "7.1.0" }'),
    'skeleton/run-linter.js': encode('import { runLintCli } from \'kixx-linting\';\n'),
    'themes/2027/public/favicon.ico': Uint8Array.from([ 0, 1, 254, 255 ]),
};

function makeIndexBytes({ kixxVersion = VERSION } = {}) {
    const files = {};

    for (const [ logicalPath, bytes ] of Object.entries(PAYLOAD_FILES)) {
        files[logicalPath] = sha256HexBytes(bytes);
    }

    return encode(serializePayloadIndex({ kixxVersion, files }));
}

// JSR's version manifest for a package that serves `served`: package path
// to bytes.
function makeManifest(served) {
    const manifest = {};

    for (const [ packagePath, bytes ] of Object.entries(served)) {
        manifest[`/${ packagePath }`] = { size: bytes.length, checksum: `sha256-${ sha256HexBytes(bytes) }` };
    }

    return encode(JSON.stringify({ manifest, exports: { '.': './kixx-dev.js' } }));
}

function servedFiles(indexBytes = makeIndexBytes()) {
    return {
        'payload/index.json': indexBytes,
        'payload/kixx/plugin.json.payload': PAYLOAD_FILES['kixx/plugin.json'],
        'payload/skeleton/run-linter.js.payload': PAYLOAD_FILES['skeleton/run-linter.js'],
        'payload/themes/2027/public/favicon.ico.payload': PAYLOAD_FILES['themes/2027/public/favicon.ico'],
    };
}

// A fake fetch over jsr.io: the version manifest and the files it serves.
function makeFetch({ served = servedFiles(), manifest = makeManifest(served) } = {}) {
    const requests = [];

    const fakeFetch = async (url) => {
        requests.push(String(url));

        const name = String(url).slice(BASE_URL.length);

        if (name === `${ VERSION }_meta.json`) {
            return new Response(manifest);
        }

        const bytes = served[name.slice(VERSION.length + 1)];

        return bytes ? new Response(bytes) : new Response('Not Found', { status: 404 });
    };

    fakeFetch.requests = requests;

    return fakeFetch;
}

function check(options) {
    return checkPublishedPayload({ packageName: '@kixx/dev', version: VERSION, fetch: makeFetch(options) });
}


describe('checkPublishedPayload()', ({ it }) => {

    it('passes when JSR serves every payload file unchanged, from two requests', async () => {
        const fakeFetch = makeFetch();
        const result = await checkPublishedPayload({ packageName: '@kixx/dev', version: VERSION, fetch: fakeFetch });

        assertEqual('[]', JSON.stringify(result.problems));
        assertEqual(3, result.checkedFiles);
        assertEqual(JSON.stringify([
            `${ BASE_URL }${ VERSION }_meta.json`,
            `${ BASE_URL }${ VERSION }/payload/index.json`,
        ]), JSON.stringify(fakeFetch.requests));
    });

    it('names a file whose bytes JSR changed', async () => {
        const served = servedFiles();
        const manifest = makeManifest({
            ...served,
            'payload/skeleton/run-linter.js.payload': encode('import { runLintCli } from \'npm:kixx-linting@1.1.2\';\n'),
        });

        const { problems } = await check({ served, manifest });

        assertEqual(1, problems.length);
        assertMatches('payload/skeleton/run-linter.js.payload doesn\'t match its SHA-256', problems[0]);
        assertMatches('(payload skeleton/run-linter.js)', problems[0]);
    });

    it('names a file JSR does not serve', async () => {
        const served = servedFiles();
        const manifestFiles = { ...served };
        delete manifestFiles['payload/themes/2027/public/favicon.ico.payload'];

        const { problems } = await check({ served, manifest: makeManifest(manifestFiles) });

        assertEqual(1, problems.length);
        assertMatches('payload/themes/2027/public/favicon.ico.payload is in the payload index but JSR doesn\'t serve it', problems[0]);
    });

    it('reports an index the manifest does not match', async () => {
        const served = servedFiles();
        const manifest = makeManifest({ ...served, 'payload/index.json': encode('{}') });

        const { problems } = await check({ served, manifest });

        assertEqual(1, problems.length);
        assertMatches('payload/index.json doesn\'t match', problems[0]);
    });

    it('reports an index for another Kixx version', async () => {
        const { problems } = await check({ served: servedFiles(makeIndexBytes({ kixxVersion: '7.0.0' })) });

        assertEqual(1, problems.length);
        assertMatches('payload/index.json holds Kixx 7.0.0, not 7.1.0', problems[0]);
    });

    it('throws when the version is not on JSR, naming the URL', async () => {
        const error = await catchAsyncError(() => checkPublishedPayload({
            packageName: '@kixx/dev',
            version: '9.9.9',
            fetch: makeFetch(),
        }));

        assertMatches(`${ BASE_URL }9.9.9_meta.json answered 404`, error?.message);
    });

    it('throws when the manifest is not JSON or has no manifest', async () => {
        for (const [ text, message ] of [ [ 'not json', 'is not valid JSON' ], [ '{}', 'has no manifest' ] ]) {
            const error = await catchAsyncError(() => check({ manifest: encode(text) }));

            assertMatches(message, error?.message);
        }
    });

    it('wraps a failed fetch, naming the URL', async () => {
        const cause = new Error('offline');
        const error = await catchAsyncError(() => checkPublishedPayload({
            packageName: '@kixx/dev',
            version: VERSION,
            fetch: async () => {
                throw cause;
            },
        }));

        assertMatches(`fetching ${ BASE_URL }${ VERSION }_meta.json failed`, error?.message);
        assertEqual(cause, error.cause);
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
