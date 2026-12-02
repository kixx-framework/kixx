import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { sha256HexBytes } from '../../../lib/canonical-hash.js';
import { locatePayload } from '../../../lib/payload/locate-payload.js';
import { serializePayloadIndex } from '../../../lib/payload/payload-index.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


// Where locate-payload.js is, inside a devkit at <devkit>.
function moduleUrlIn(devkitDirectory) {
    return `file://${ devkitDirectory }/lib/payload/locate-payload.js`;
}

// A monorepo checkout at /repo.
const SOURCE_FILES = {
    '/repo/kixx/plugin.json': '{ "version": "7.1.0" }',
    '/repo/kixx/mod.js': 'export {};\n',
    '/repo/plugins/README.md': '# Plugins\n',
    '/repo/themes/2027/pages/page.json': '{}',
    '/repo/devkit/templates/project/package.json': '{}',
    '/repo/devkit/lib/payload/locate-payload.js': '',
};

// A staged package at <devkit>, as npm installs it.
function packedFiles(devkitDirectory, version = '7.1.0') {
    return {
        [`${ devkitDirectory }/payload/index.json`]: serializePayloadIndex({ kixxVersion: version, files: {} }),
        [`${ devkitDirectory }/payload/kixx/plugin.json.payload`]: `{ "version": "${ version }" }`,
        [`${ devkitDirectory }/payload/kixx/packed.js.payload`]: 'export {};\n',
        [`${ devkitDirectory }/payload/plugins/blog/plugin.json.payload`]: '{}',
        [`${ devkitDirectory }/payload/themes/2027/pages/page.json.payload`]: '{}',
        [`${ devkitDirectory }/payload/skeleton/package.json.payload`]: '{}',
        [`${ devkitDirectory }/lib/payload/locate-payload.js`]: '',
    };
}

describe('locatePayload', ({ it }) => {

    it('reads the monorepo when run from source (CLI-4)', async () => {
        const payload = await locatePayload({
            moduleUrl: moduleUrlIn('/repo/devkit'),
            fileSystem: createMemoryFileSystem(SOURCE_FILES),
        });

        assertEqual('7.1.0', payload.version);
        assertEqual(
            JSON.stringify([ 'kixx/mod.js', 'kixx/plugin.json', 'skeleton/package.json', 'themes/2027/pages/page.json' ]),
            JSON.stringify(await payload.listFiles()),
        );
    });

    it('prefers the source over a stale staged payload in a checkout', async () => {
        const payload = await locatePayload({
            moduleUrl: moduleUrlIn('/repo/devkit'),
            fileSystem: createMemoryFileSystem({ ...packedFiles('/repo/devkit', '6.9.0'), ...SOURCE_FILES }),
        });

        const files = await payload.listFiles();

        assertEqual('7.1.0', payload.version);
        assert(files.includes('kixx/mod.js'), 'source core');
        assert(!files.includes('kixx/packed.js'), 'not the staged core');
    });

    it('reads the staged payload of an npm install', async () => {
        const devkit = '/app/node_modules/kixx-dev';
        const payload = await locatePayload({
            moduleUrl: moduleUrlIn(devkit),
            fileSystem: createMemoryFileSystem(packedFiles(devkit)),
        });

        assertEqual('7.1.0', payload.version);
        assertEqual(
            JSON.stringify([
                'kixx/packed.js',
                'kixx/plugin.json',
                'plugins/blog/plugin.json',
                'skeleton/package.json',
                'themes/2027/pages/page.json',
            ]),
            JSON.stringify(await payload.listFiles()),
        );
    });

    it('refuses a staged file without the payload suffix', async () => {
        const devkit = '/app/node_modules/kixx-dev';
        const error = await catchAsyncError(() => locatePayload({
            moduleUrl: moduleUrlIn(devkit),
            fileSystem: createMemoryFileSystem({
                ...packedFiles(devkit),
                [`${ devkit }/payload/kixx/raw.js`]: 'export {};\n',
            }),
        }));

        assertEqual('Error', error?.name);
        assertMatches(`${ devkit }/payload/kixx/raw.js`, error.message);
        assertMatches('.payload', error.message);
    });

    it('never takes an npm install for the monorepo, even beside a kixx package', async () => {
        const devkit = '/app/node_modules/kixx-dev';

        // node_modules/ holds a `kixx` package and a `devkit` package, so it
        // looks like a monorepo from the outside. The sibling devkit is not
        // this one.
        const payload = await locatePayload({
            moduleUrl: moduleUrlIn(devkit),
            fileSystem: createMemoryFileSystem({
                ...packedFiles(devkit),
                '/app/node_modules/kixx/plugin.json': '{ "version": "1.0.0" }',
                '/app/node_modules/kixx/sibling.js': 'export {};\n',
                '/app/node_modules/devkit/templates/project/package.json': '{}',
            }),
        });

        assertEqual('7.1.0', payload.version);
        assert(!(await payload.listFiles()).includes('kixx/sibling.js'), 'not the sibling package');
    });

    it('reads the monorepo when this devkit is reached through a link to it', async () => {
        const payload = await locatePayload({
            moduleUrl: moduleUrlIn('/repo/devkit'),
            fileSystem: createMemoryFileSystem(SOURCE_FILES, {
                realpaths: { '/repo/devkit': '/real/repo/devkit' },
            }),
        });

        // Both paths resolve through the same link, so they are one devkit.
        assertEqual('7.1.0', payload.version);
        assert((await payload.listFiles()).includes('kixx/mod.js'), 'source core');
    });

    it('fetches the payload over https when loaded from JSR', async () => {
        const plugin = new TextEncoder().encode('{ "version": "7.1.0" }');
        const indexText = serializePayloadIndex({
            kixxVersion: '7.1.0',
            files: { 'kixx/plugin.json': sha256HexBytes(plugin) },
        });
        const requests = [];

        const payload = await locatePayload({
            moduleUrl: 'https://jsr.io/@kixx/dev/7.1.0/lib/payload/locate-payload.js',
            fileSystem: createMemoryFileSystem({}),
            fetch: async (url) => {
                requests.push(String(url));
                return String(url).endsWith('/index.json')
                    ? new Response(indexText)
                    : new Response(plugin);
            },
        });

        assertEqual('7.1.0', payload.version);
        assertEqual('https://jsr.io/@kixx/dev/7.1.0/payload/index.json', requests[0]);

        await payload.readFile('kixx/plugin.json');

        assertEqual('https://jsr.io/@kixx/dev/7.1.0/payload/kixx/plugin.json.payload', requests[1]);
    });

    it('throws naming what it looked for when there is no payload', async () => {
        const devkit = '/app/node_modules/kixx-dev';
        const error = await catchAsyncError(() => locatePayload({
            moduleUrl: moduleUrlIn(devkit),
            fileSystem: createMemoryFileSystem({ [`${ devkit }/lib/payload/locate-payload.js`]: '' }),
        }));

        assertEqual('Error', error?.name);
        assertMatches('/app/node_modules', error.message);
        assertMatches(`${ devkit }/payload/index.json`, error.message);
    });

    it('throws for a location that is neither file: nor https:', async () => {
        const error = await catchAsyncError(() => locatePayload({
            moduleUrl: 'http://example.com/kixx-dev/lib/payload/locate-payload.js',
        }));

        assertMatches('http://example.com/kixx-dev/', error?.message);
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
