import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { createDirectoryPayload } from '../../../lib/payload/directory-payload.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


const ROOTS = Object.freeze({
    kixx: '/repo/kixx',
    plugins: '/repo/plugins',
    themes: '/repo/themes',
    skeleton: '/repo/devkit/templates/project',
});

const CORE_MANIFEST = '{ "name": "kixx", "version": "7.1.0" }';

function makeFileSystem(extraFiles) {
    return createMemoryFileSystem({
        '/repo/kixx/plugin.json': CORE_MANIFEST,
        '/repo/kixx/mod.js': 'export {};\n',
        '/repo/kixx/http-router/router.js': 'export {};\n',
        '/repo/plugins/README.md': '# Plugins\n',
        '/repo/plugins/blog/plugin.json': '{ "name": "blog", "version": "7.1.0" }',
        '/repo/plugins/blog/lib/mod.js': 'export {};\n',
        '/repo/plugins/not-a-plugin/lib/mod.js': 'export {};\n',
        '/repo/themes/README.md': '# Themes\n',
        '/repo/themes/2027/README.md': '# 2027\n',
        '/repo/themes/2027/public/favicon.ico': Uint8Array.from([ 0, 1, 254, 255 ]),
        '/repo/themes/plain/pages/page.json': '{}',
        '/repo/devkit/templates/project/package.json': '{}',
        '/repo/devkit/templates/project/gitignore': 'node_modules/\n',
        ...extraFiles,
    });
}

describe('createDirectoryPayload', ({ describe, it }) => {

    describe('with core, plugins, themes, and the skeleton (CLI-4)', ({ before, it }) => {
        let payload;

        before(async () => {
            payload = await createDirectoryPayload({ roots: ROOTS, fileSystem: makeFileSystem() });
        });

        it('reports core\'s version from kixx/plugin.json', () => {
            assertEqual('7.1.0', payload.version);
        });

        it('lists every file by sorted logical path', async () => {
            assertList([
                'kixx/http-router/router.js',
                'kixx/mod.js',
                'kixx/plugin.json',
                'plugins/blog/lib/mod.js',
                'plugins/blog/plugin.json',
                'skeleton/gitignore',
                'skeleton/package.json',
                'themes/2027/README.md',
                'themes/2027/public/favicon.ico',
                'themes/plain/pages/page.json',
            ], await payload.listFiles());
        });

        it('lists the files under a prefix', async () => {
            assertList([ 'skeleton/gitignore', 'skeleton/package.json' ], await payload.listFiles('skeleton/'));
            assertList([ 'themes/2027/README.md', 'themes/2027/public/favicon.ico' ], await payload.listFiles('themes/2027/'));
            assertList([], await payload.listFiles('plugins/none/'));
        });

        it('takes only directories holding plugin.json as plugins, and skips plain files under plugins/ and themes/', async () => {
            const files = await payload.listFiles();

            assert(!files.some((name) => name.startsWith('plugins/not-a-plugin/')), 'not-a-plugin is left out');
            assert(!files.includes('plugins/README.md'), 'plugins/README.md is left out');
            assert(!files.includes('themes/README.md'), 'themes/README.md is left out');
        });

        it('lists the theme names', async () => {
            assertList([ '2027', 'plain' ], await payload.listThemes());
        });

        it('lists the plugin names: only directories holding plugin.json', async () => {
            assertList([ 'blog' ], await payload.listPlugins());
        });

        it('is frozen', () => {
            assert(Object.isFrozen(payload), 'the payload is frozen');
        });

        it('reads a file\'s exact bytes', async () => {
            const bytes = await payload.readFile('themes/2027/public/favicon.ico');

            assert(bytes instanceof Uint8Array, 'a Uint8Array');
            assertEqual('0,1,254,255', bytes.join(','));
            assertEqual('node_modules/\n', new TextDecoder().decode(await payload.readFile('skeleton/gitignore')));
        });

        it('refuses to read a path it doesn\'t list, naming it', async () => {
            const error = await catchAsyncError(() => payload.readFile('kixx/../secret.txt'));

            assertEqual('Error', error?.name);
            assertMatches('"kixx/../secret.txt"', error.message);
        });
    });

    it('skips every dotfile and dot-directory, at any depth', async () => {
        const payload = await createDirectoryPayload({
            roots: ROOTS,
            fileSystem: makeFileSystem({
                '/repo/kixx/.DS_Store': 'x',
                '/repo/kixx/lib/.cache/entry.js': 'x',
                '/repo/plugins/.hidden/plugin.json': '{}',
                '/repo/plugins/blog/.env': 'SECRET=1',
                '/repo/themes/.draft/pages/page.json': '{}',
                '/repo/themes/2027/public/.well-known/thing': 'x',
                '/repo/devkit/templates/project/.gitignore': 'x',
            }),
        });

        const files = await payload.listFiles();

        assert(!files.some((name) => name.split('/').some((segment) => segment.startsWith('.'))), files.join(', '));
        assertEqual(10, files.length);
    });

    describe('with a file suffix, as a staged payload has', ({ it }) => {
        const STAGED_ROOTS = {
            kixx: '/pkg/payload/kixx',
            plugins: '/pkg/payload/plugins',
            themes: '/pkg/payload/themes',
            skeleton: '/pkg/payload/skeleton',
        };

        const STAGED_FILES = {
            '/pkg/payload/kixx/plugin.json.payload': CORE_MANIFEST,
            '/pkg/payload/kixx/mod.js.payload': 'export {};\n',
            '/pkg/payload/plugins/blog/plugin.json.payload': '{}',
            '/pkg/payload/themes/2027/public/favicon.ico.payload': Uint8Array.from([ 0, 1, 254, 255 ]),
            '/pkg/payload/skeleton/gitignore.payload': 'node_modules/\n',
        };

        it('takes the suffix off every name and reads the suffixed file', async () => {
            const payload = await createDirectoryPayload({
                roots: STAGED_ROOTS,
                fileSuffix: '.payload',
                fileSystem: createMemoryFileSystem(STAGED_FILES),
            });

            assertEqual('7.1.0', payload.version);
            assertList([
                'kixx/mod.js',
                'kixx/plugin.json',
                'plugins/blog/plugin.json',
                'skeleton/gitignore',
                'themes/2027/public/favicon.ico',
            ], await payload.listFiles());
            assertEqual('0,1,254,255', (await payload.readFile('themes/2027/public/favicon.ico')).join(','));
        });

        it('lists a plugin whose manifest carries the suffix', async () => {
            const payload = await createDirectoryPayload({
                roots: STAGED_ROOTS,
                fileSuffix: '.payload',
                fileSystem: createMemoryFileSystem({
                    ...STAGED_FILES,
                    '/pkg/payload/plugins/unstaged/plugin.json': '{}',
                }),
            });

            assertList([ 'blog' ], await payload.listPlugins());
        });

        it('throws for a file without the suffix, naming it', async () => {
            const error = await catchAsyncError(() => createDirectoryPayload({
                roots: STAGED_ROOTS,
                fileSuffix: '.payload',
                fileSystem: createMemoryFileSystem({ ...STAGED_FILES, '/pkg/payload/kixx/raw.js': 'export {};\n' }),
            }));

            assertEqual('Error', error?.name);
            assertMatches('/pkg/payload/kixx/raw.js', error.message);
            assertMatches('".payload"', error.message);
        });
    });

    it('treats a missing plugins or themes directory as empty', async () => {
        const payload = await createDirectoryPayload({
            roots: ROOTS,
            fileSystem: createMemoryFileSystem({
                '/repo/kixx/plugin.json': CORE_MANIFEST,
                '/repo/devkit/templates/project/package.json': '{}',
            }),
        });

        assertList([ 'kixx/plugin.json', 'skeleton/package.json' ], await payload.listFiles());
        assertList([], await payload.listThemes());
        assertList([], await payload.listPlugins());
    });

    it('lists several plugins sorted by name, and not a file named plugin.json deeper in one', async () => {
        const payload = await createDirectoryPayload({
            roots: ROOTS,
            fileSystem: makeFileSystem({
                '/repo/plugins/zeta/plugin.json': '{ "name": "zeta", "version": "7.1.0" }',
                '/repo/plugins/admin/plugin.json': '{ "name": "admin", "version": "7.1.0" }',
                '/repo/plugins/blog/fixtures/plugin.json': '{}',
            }),
        });

        assertList([ 'admin', 'blog', 'zeta' ], await payload.listPlugins());
    });

    it('throws when kixx/plugin.json is missing, naming where it looked', async () => {
        const error = await catchAsyncError(() => createDirectoryPayload({
            roots: ROOTS,
            fileSystem: createMemoryFileSystem({ '/repo/kixx/mod.js': 'export {};\n' }),
        }));

        assertEqual('Error', error?.name);
        assertMatches('kixx/plugin.json', error.message);
        assertMatches('/repo/kixx', error.message);
    });

    it('throws when kixx/plugin.json has no version', async () => {
        const error = await catchAsyncError(() => createDirectoryPayload({
            roots: ROOTS,
            fileSystem: createMemoryFileSystem({ '/repo/kixx/plugin.json': '{ "name": "kixx" }' }),
        }));

        assertMatches('has no version', error?.message);
    });

    it('refuses an entry that is neither a file nor a directory', async () => {
        const fileSystem = makeFileSystem();
        const readDirectory = fileSystem.readDirectory;

        fileSystem.readDirectory = async (directory) => {
            const entries = await readDirectory(directory);

            if (directory === '/repo/kixx') {
                entries.push({ name: 'link', isFile: () => false, isDirectory: () => false });
            }

            return entries;
        };

        const error = await catchAsyncError(() => createDirectoryPayload({ roots: ROOTS, fileSystem }));

        assertMatches('/repo/kixx/link', error?.message);
    });
});

// kixx-assert compares arrays by identity.
function assertList(expected, actual) {
    assertEqual(JSON.stringify(expected), JSON.stringify(actual));
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
