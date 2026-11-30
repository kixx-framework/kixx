import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { sha256HexBytes } from '../../../lib/canonical-hash.js';
import { createLockfile, serializeLockfile } from '../../../lib/lockfile/lockfile.js';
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

describe('lockfile (A-LOCK)', ({ it }) => {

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
});

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
