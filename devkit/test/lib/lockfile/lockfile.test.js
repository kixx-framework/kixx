import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { sha256HexBytes } from '../../../lib/canonical-hash.js';
import {
    createLockfile,
    readLockfile,
    removeLockfilePlugin,
    serializeLockfile,
    setLockfilePlugin,
    verifyLockfile,
} from '../../../lib/lockfile/lockfile.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


const PROJECT_FILES = {
    '/p/kixx/plugin.json': '{ "name": "kixx", "version": "7.1.0" }',
    '/p/kixx/mod.js': 'export {};\n',
    '/p/plugins/zeta/plugin.json': '{ "name": "zeta", "version": "2.0.0" }',
    '/p/plugins/alpha/plugin.json': '{ "name": "alpha", "version": "1.0.0" }',
    '/p/plugins/alpha/lib/mod.js': 'export {};\n',
    '/p/plugins/README.md': '# Plugins\n',
    '/p/pages/page.json': '{}',
    '/p/app/app.js': 'export {};\n',
    '/p/node-registry.generated.js': '// generated\n',
    '/p/kixx.lock.json': '{}',
};

describe('lockfile (A-LOCK)', ({ describe, it }) => {

    it('records the Kixx version, each installed plugin\'s version, and the SHA-256 of every vendored file', async () => {
        const lockfile = await createLockfile({ directory: '/p', fileSystem: createMemoryFileSystem(PROJECT_FILES) });

        assertEqual(1, lockfile.lockfileVersion);
        assertEqual('7.1.0', lockfile.kixx.version);
        assertEqual('1.0.0', lockfile.plugins.alpha.version);
        assertEqual('2.0.0', lockfile.plugins.zeta.version);
        assertEqual(
            'kixx/mod.js,kixx/plugin.json,plugins/alpha/lib/mod.js,plugins/alpha/plugin.json,plugins/zeta/plugin.json',
            Object.keys(lockfile.files).join(','),
        );
        assertEqual(sha256HexBytes(new TextEncoder().encode('export {};\n')), lockfile.files['kixx/mod.js']);
    });

    it('leaves out project-owned files: theme content, app, generated files, and itself (D31)', async () => {
        const lockfile = await createLockfile({ directory: '/p', fileSystem: createMemoryFileSystem(PROJECT_FILES) });
        const names = Object.keys(lockfile.files);

        assertFalsy(names.some((name) => !name.startsWith('kixx/') && !name.startsWith('plugins/')), names.join(','));
        assertFalsy(names.includes('plugins/README.md'));
    });

    it('serializes with keys sorted at every level, 4-space indentation, and a trailing newline', () => {
        const text = serializeLockfile({
            plugins: { zeta: { version: '2.0.0' }, alpha: { version: '1.0.0' } },
            lockfileVersion: 1,
            files: { 'kixx/plugin.json': 'b', 'kixx/mod.js': 'a' },
            kixx: { version: '7.1.0' },
        });

        assertEqual([
            '{',
            '    "files": {',
            '        "kixx/mod.js": "a",',
            '        "kixx/plugin.json": "b"',
            '    },',
            '    "kixx": {',
            '        "version": "7.1.0"',
            '    },',
            '    "lockfileVersion": 1,',
            '    "plugins": {',
            '        "alpha": {',
            '            "version": "1.0.0"',
            '        },',
            '        "zeta": {',
            '            "version": "2.0.0"',
            '        }',
            '    }',
            '}',
            '',
        ].join('\n'), text);
    });

    it('serializes the same tree to the same bytes', async () => {
        const first = serializeLockfile(await createLockfile({ directory: '/p', fileSystem: createMemoryFileSystem(PROJECT_FILES) }));
        const reversed = Object.fromEntries(Object.entries(PROJECT_FILES).reverse());
        const second = serializeLockfile(await createLockfile({ directory: '/p', fileSystem: createMemoryFileSystem(reversed) }));

        assertEqual(first, second);
    });

    it('throws when a plugin has no version, naming it', async () => {
        const error = await catchAsyncError(() => createLockfile({
            directory: '/p',
            fileSystem: createMemoryFileSystem({ ...PROJECT_FILES, '/p/plugins/zeta/plugin.json': '{ "name": "zeta" }' }),
        }));

        assert(error, 'expected an error');
        assertMatches('plugins/zeta/plugin.json', error.message);
    });

    describe('readLockfile', ({ it }) => {

        it('returns the lockfile a project was written with', async () => {
            const fileSystem = createMemoryFileSystem(PROJECT_FILES);
            const written = await createLockfile({ directory: '/p', fileSystem });

            fileSystem.files.set('/p/kixx.lock.json', serializeLockfile(written));

            const lockfile = await readLockfile({ directory: '/p', fileSystem });

            assertEqual(serializeLockfile(written), serializeLockfile(lockfile));
            assertEqual('1.0.0', lockfile.plugins.alpha.version);
        });

        it('throws a UsageError naming the file when it is missing', async () => {
            const error = await catchAsyncError(() => readLockfile({ directory: '/p', fileSystem: createMemoryFileSystem({}) }));

            assertEqual('UsageError', error?.name);
            assertMatches('/p/kixx.lock.json', error.message);
            assertMatches('Restore it from git', error.message);
        });

        it('throws a UsageError naming the file when it is not valid JSON', async () => {
            const error = await catchAsyncError(() => readLockfile({
                directory: '/p',
                fileSystem: createMemoryFileSystem({ '/p/kixx.lock.json': '{ "files": ' }),
            }));

            assertEqual('UsageError', error?.name);
            assertMatches('/p/kixx.lock.json is not valid JSON', error.message);
        });

        it('throws a UsageError naming the file and the problem when it has another shape', async () => {
            const valid = { lockfileVersion: 1, kixx: { version: '7.1.0' }, plugins: {}, files: {} };

            const cases = [
                [ [], 'not a JSON object' ],
                [ { ...valid, lockfileVersion: undefined }, '"lockfileVersion" is not 1' ],
                [ { ...valid, lockfileVersion: '1' }, '"lockfileVersion" is not 1' ],
                [ { ...valid, kixx: {} }, '"kixx.version" is not a string' ],
                [ { ...valid, plugins: [] }, '"plugins" is not an object' ],
                [ { ...valid, plugins: { alpha: '1.0.0' } }, '"plugins.alpha.version" is not a string' ],
                [ { ...valid, files: null }, '"files" is not an object' ],
                [ { ...valid, files: { 'kixx/mod.js': 7 } }, 'the digest of "kixx/mod.js"' ],
            ];

            for (const [ lockfile, problem ] of cases) {
                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => readLockfile({
                    directory: '/p',
                    fileSystem: createMemoryFileSystem({ '/p/kixx.lock.json': JSON.stringify(lockfile) }),
                }));

                assertEqual('UsageError', error?.name, problem);
                assertMatches('/p/kixx.lock.json is not a version 1 lockfile', error.message);
                assertMatches(problem, error.message);
            }
        });

        it('throws a UsageError naming the file when a newer kixx-dev wrote it', async () => {
            const error = await catchAsyncError(() => readLockfile({
                directory: '/p',
                fileSystem: createMemoryFileSystem({ '/p/kixx.lock.json': '{ "lockfileVersion": 2, "packages": [] }' }),
            }));

            assertEqual('UsageError', error?.name);
            assertMatches('/p/kixx.lock.json has lockfileVersion 2', error.message);
            assertMatches('newer kixx-dev', error.message);
        });
    });

    describe('verifyLockfile', ({ it }) => {

        async function makeProject(changes) {
            const fileSystem = createMemoryFileSystem(PROJECT_FILES);
            const lockfile = await createLockfile({ directory: '/p', fileSystem });

            for (const [ filepath, contents ] of Object.entries(changes ?? {})) {
                if (contents === null) {
                    fileSystem.files.delete(filepath);
                } else {
                    fileSystem.files.set(filepath, contents);
                }
            }

            return { fileSystem, lockfile };
        }

        it('returns three empty lists for an untouched plugin', async () => {
            const { fileSystem, lockfile } = await makeProject();
            const result = await verifyLockfile({ lockfile, directory: '/p', fileSystem, roots: [ 'plugins/alpha' ] });

            assertEqual('{"changed":[],"missing":[],"added":[]}', JSON.stringify(result));
        });

        it('reports a changed file, a missing file, and an added file, each sorted', async () => {
            const { fileSystem, lockfile } = await makeProject({
                '/p/plugins/alpha/lib/mod.js': 'export const edited = true;\n',
                '/p/plugins/alpha/plugin.json': null,
                '/p/plugins/alpha/notes.md': '# Mine\n',
                '/p/plugins/alpha/lib/extra.js': 'export {};\n',
            });

            const result = await verifyLockfile({ lockfile, directory: '/p', fileSystem, roots: [ 'plugins/alpha' ] });

            assertEqual(JSON.stringify({
                changed: [ 'plugins/alpha/lib/mod.js' ],
                missing: [ 'plugins/alpha/plugin.json' ],
                added: [ 'plugins/alpha/lib/extra.js', 'plugins/alpha/notes.md' ],
            }), JSON.stringify(result));
        });

        it('reports every recorded file of a root that doesn\'t exist as missing', async () => {
            const { fileSystem, lockfile } = await makeProject({
                '/p/plugins/alpha/lib/mod.js': null,
                '/p/plugins/alpha/plugin.json': null,
            });

            const result = await verifyLockfile({ lockfile, directory: '/p', fileSystem, roots: [ 'plugins/alpha' ] });

            assertEqual(JSON.stringify({
                changed: [],
                missing: [ 'plugins/alpha/lib/mod.js', 'plugins/alpha/plugin.json' ],
                added: [],
            }), JSON.stringify(result));
        });

        it('ignores dotfiles and dot-directories at any depth, as the writer does', async () => {
            const { fileSystem, lockfile } = await makeProject({
                '/p/plugins/alpha/.DS_Store': 'x',
                '/p/plugins/alpha/lib/.cache/entry.js': 'x',
            });

            const result = await verifyLockfile({ lockfile, directory: '/p', fileSystem, roots: [ 'plugins/alpha' ] });

            assertEqual('{"changed":[],"missing":[],"added":[]}', JSON.stringify(result));
        });

        it('ignores files outside the roots, edited or added', async () => {
            const { fileSystem, lockfile } = await makeProject({
                '/p/kixx/mod.js': 'export const edited = true;\n',
                '/p/plugins/zeta/extra.js': 'export {};\n',
                '/p/plugins/alphabet/plugin.json': '{ "name": "alphabet", "version": "1.0.0" }',
            });

            const result = await verifyLockfile({ lockfile, directory: '/p', fileSystem, roots: [ 'plugins/alpha' ] });

            assertEqual('{"changed":[],"missing":[],"added":[]}', JSON.stringify(result));
        });

        it('checks every root it is given', async () => {
            const { fileSystem, lockfile } = await makeProject({
                '/p/kixx/mod.js': 'export const edited = true;\n',
                '/p/plugins/zeta/extra.js': 'export {};\n',
            });

            const result = await verifyLockfile({ lockfile, directory: '/p', fileSystem, roots: [ 'plugins/zeta', 'kixx/' ] });

            assertEqual(JSON.stringify({
                changed: [ 'kixx/mod.js' ],
                missing: [],
                added: [ 'plugins/zeta/extra.js' ],
            }), JSON.stringify(result));
        });

        it('reports a link where a file was recorded as changed, and any other link as added', async () => {
            const { fileSystem, lockfile } = await makeProject({ '/p/plugins/alpha/lib/mod.js': null });
            const readDirectory = fileSystem.readDirectory;

            fileSystem.readDirectory = async (directory) => {
                if (directory === '/p/plugins/alpha/lib') {
                    return [ { name: 'mod.js', isFile: () => false, isDirectory: () => false } ];
                }

                const entries = await readDirectory(directory);

                if (directory === '/p/plugins/alpha') {
                    entries.push({ name: 'link', isFile: () => false, isDirectory: () => false });
                    entries.push({ name: 'lib', isFile: () => false, isDirectory: () => true });
                }

                return entries;
            };

            const result = await verifyLockfile({ lockfile, directory: '/p', fileSystem, roots: [ 'plugins/alpha' ] });

            assertEqual(JSON.stringify({
                changed: [ 'plugins/alpha/lib/mod.js' ],
                missing: [],
                added: [ 'plugins/alpha/link' ],
            }), JSON.stringify(result));
        });
    });

    describe('setLockfilePlugin and removeLockfilePlugin', ({ it }) => {

        const BETA_FILES = {
            '/p/plugins/beta/plugin.json': '{ "name": "beta", "version": "3.0.0" }',
            '/p/plugins/beta/lib/mod.js': 'export const beta = true;\n',
        };

        function digestsOf(files) {
            const digests = {};

            for (const [ filepath, text ] of Object.entries(files)) {
                digests[filepath.slice('/p/'.length)] = sha256HexBytes(new TextEncoder().encode(text));
            }

            return digests;
        }

        it('adds a plugin so the lockfile equals one computed from disk, byte for byte', async () => {
            const before = await createLockfile({ directory: '/p', fileSystem: createMemoryFileSystem(PROJECT_FILES) });
            const computed = await createLockfile({
                directory: '/p',
                fileSystem: createMemoryFileSystem({ ...PROJECT_FILES, ...BETA_FILES }),
            });

            const edited = setLockfilePlugin(before, { name: 'beta', version: '3.0.0', files: digestsOf(BETA_FILES) });

            assertEqual(serializeLockfile(computed), serializeLockfile(edited));
        });

        it('removes a plugin so the lockfile equals one computed from disk, byte for byte', async () => {
            const before = await createLockfile({
                directory: '/p',
                fileSystem: createMemoryFileSystem({ ...PROJECT_FILES, ...BETA_FILES }),
            });
            const computed = await createLockfile({ directory: '/p', fileSystem: createMemoryFileSystem(PROJECT_FILES) });

            assertEqual(serializeLockfile(computed), serializeLockfile(removeLockfilePlugin(before, 'beta')));
        });

        it('replaces the files a plugin had recorded', async () => {
            const before = await createLockfile({ directory: '/p', fileSystem: createMemoryFileSystem(PROJECT_FILES) });

            const edited = setLockfilePlugin(before, {
                name: 'alpha',
                version: '1.1.0',
                files: { 'plugins/alpha/plugin.json': 'a'.repeat(64), 'plugins/alpha/new.js': 'b'.repeat(64) },
            });

            assertEqual('1.1.0', edited.plugins.alpha.version);
            assertEqual(
                'plugins/alpha/new.js,plugins/alpha/plugin.json',
                Object.keys(edited.files).filter((name) => name.startsWith('plugins/alpha/')).sort().join(','),
            );
            assertEqual('a'.repeat(64), edited.files['plugins/alpha/plugin.json']);
        });

        it('does not change its argument', async () => {
            const before = await createLockfile({ directory: '/p', fileSystem: createMemoryFileSystem(PROJECT_FILES) });
            const text = serializeLockfile(before);

            setLockfilePlugin(before, { name: 'beta', version: '3.0.0', files: digestsOf(BETA_FILES) });
            removeLockfilePlugin(before, 'alpha');

            assertEqual(text, serializeLockfile(before));
        });

        // An edit to a vendored file shows as a digest that differs from disk.
        // Recomputing the lockfile would hide it.
        it('keeps every other entry, the stale digest of an edited core file included', async () => {
            const before = await createLockfile({ directory: '/p', fileSystem: createMemoryFileSystem(PROJECT_FILES) });
            const stale = before.files['kixx/mod.js'];

            const added = setLockfilePlugin(before, { name: 'beta', version: '3.0.0', files: digestsOf(BETA_FILES) });
            const removed = removeLockfilePlugin(added, 'zeta');

            assertEqual(stale, added.files['kixx/mod.js']);
            assertEqual(stale, removed.files['kixx/mod.js']);
            assertEqual('7.1.0', removed.kixx.version);
            assertEqual(1, removed.lockfileVersion);
            assertEqual('alpha,beta', Object.keys(removed.plugins).sort().join(','));
            assertEqual(before.files['plugins/alpha/lib/mod.js'], removed.files['plugins/alpha/lib/mod.js']);
            assertFalsy(Object.keys(removed.files).some((name) => name.startsWith('plugins/zeta/')));
        });

        it('does not take a plugin whose name starts with another\'s for that plugin', async () => {
            const fileSystem = createMemoryFileSystem({
                ...PROJECT_FILES,
                '/p/plugins/alphabet/plugin.json': '{ "name": "alphabet", "version": "4.0.0" }',
            });
            const before = await createLockfile({ directory: '/p', fileSystem });

            const removed = removeLockfilePlugin(before, 'alpha');
            const replaced = setLockfilePlugin(before, { name: 'alpha', version: '1.1.0', files: {} });

            for (const lockfile of [ removed, replaced ]) {
                assertEqual('4.0.0', lockfile.plugins.alphabet.version);
                assert(Object.hasOwn(lockfile.files, 'plugins/alphabet/plugin.json'), 'alphabet is kept');
                assertFalsy(Object.keys(lockfile.files).some((name) => name.startsWith('plugins/alpha/')));
            }

            assertFalsy(Object.hasOwn(removed.plugins, 'alpha'));
        });

        it('refuses a file outside the plugin\'s directory', async () => {
            const before = await createLockfile({ directory: '/p', fileSystem: createMemoryFileSystem(PROJECT_FILES) });

            const error = catchError(() => setLockfilePlugin(before, {
                name: 'beta',
                version: '3.0.0',
                files: { 'kixx/mod.js': 'a'.repeat(64) },
            }));

            assertMatches('"kixx/mod.js"', error?.message);
        });
    });
});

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
