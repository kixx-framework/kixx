import { describe } from 'kixx-test';
import { assert, assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';
import { sha256HexBytes } from '../../../lib/canonical-hash.js';
import { createDirectoryPayload } from '../../../lib/payload/directory-payload.js';
import { readPluginFiles, writePluginFiles } from '../../../lib/plugins/plugin-files.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


const ICON = Uint8Array.from([ 137, 80, 78, 71, 0, 255 ]);

const PAYLOAD_FILES = Object.freeze({
    '/payload/kixx/plugin.json': '{ "name": "kixx", "version": "7.1.0" }',
    '/payload/plugins/doc/plugin.json': '{ "name": "doc", "version": "7.1.0" }',
    '/payload/plugins/doc/mod.js': 'export const doc = true;\n',
    '/payload/plugins/doc-store/plugin.json': '{ "name": "doc-store", "version": "7.1.0" }',
    '/payload/plugins/doc-store/lib/store.js': 'export {};\n',
    '/payload/plugins/doc-store/static-assets/icon.png': ICON,
    '/payload/plugins/doc-store/.DS_Store': 'x',
});

function makePayload() {
    return createDirectoryPayload({
        fileSystem: createMemoryFileSystem(PAYLOAD_FILES),
        roots: { kixx: '/payload/kixx', plugins: '/payload/plugins' },
    });
}


// PLUG-3: `add` copies a plugin's source.
describe('plugins/plugin-files', ({ it }) => {

    it('reads every file of a plugin, by its path in a project, with its bytes and digest (PLUG-3)', async () => {
        const files = await readPluginFiles({ payload: await makePayload(), name: 'doc-store' });

        assertEqual(
            'plugins/doc-store/lib/store.js,plugins/doc-store/plugin.json,plugins/doc-store/static-assets/icon.png',
            files.map((file) => file.path).join(','),
        );

        const icon = files.find((file) => file.path.endsWith('icon.png'));

        assert(icon.bytes instanceof Uint8Array, 'bytes are a Uint8Array');
        assertEqual(ICON.join(','), icon.bytes.join(','));
        assertEqual(sha256HexBytes(ICON), icon.digest);
    });

    it('reads no file of a plugin whose name starts with this one\'s', async () => {
        const files = await readPluginFiles({ payload: await makePayload(), name: 'doc' });

        assertEqual('plugins/doc/mod.js,plugins/doc/plugin.json', files.map((file) => file.path).join(','));
    });

    it('writes each file into the project byte for byte', async () => {
        const files = await readPluginFiles({ payload: await makePayload(), name: 'doc-store' });
        const fileSystem = createMemoryFileSystem({ '/site/kixx/plugin.json': '{}' });

        await writePluginFiles({ directory: '/site', files, fileSystem });

        assertEqual(
            '/site/kixx/plugin.json,/site/plugins/doc-store/lib/store.js,/site/plugins/doc-store/plugin.json,'
            + '/site/plugins/doc-store/static-assets/icon.png',
            [ ...fileSystem.files.keys() ].sort().join(','),
        );
        assertEqual(ICON.join(','), fileSystem.files.get('/site/plugins/doc-store/static-assets/icon.png').join(','));
        assertEqual(
            '{ "name": "doc-store", "version": "7.1.0" }',
            await fileSystem.readFile('/site/plugins/doc-store/plugin.json'),
        );
    });
});
