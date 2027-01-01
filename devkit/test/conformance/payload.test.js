import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual } from '../../lib/vendor/kixx-assert/mod.js';
import { locatePayload } from '../../lib/payload/locate-payload.js';


const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../../../', import.meta.url));

// The first-party plugins that ship.
const PLUGINS = Object.freeze([ 'admin', 'doc-store', 'job-queue', 'object-store' ]);

// CLI-4, A5: run from this repository, the devkit reads its payload from
// the monorepo itself.
describe('the source payload', ({ before, it }) => {
    let payload;
    let files;

    before(async () => {
        payload = await locatePayload();
        files = await payload.listFiles();
    });

    it('reports core\'s version from kixx/plugin.json', async () => {
        const manifest = JSON.parse(await fsp.readFile(path.join(REPOSITORY_DIRECTORY, 'kixx', 'plugin.json'), 'utf8'));

        assertEqual(manifest.version, payload.version);
    });

    it('lists every file of core', async () => {
        const entries = await fsp.readdir(path.join(REPOSITORY_DIRECTORY, 'kixx'), { recursive: true, withFileTypes: true });
        const coreFiles = entries
            .filter((entry) => entry.isFile())
            .map((entry) => path.relative(REPOSITORY_DIRECTORY, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
            .sort();

        assertEqual(JSON.stringify(coreFiles), JSON.stringify(files.filter((name) => name.startsWith('kixx/'))));
    });

    it('holds every file of each plugin with a manifest', async () => {
        const directories = PLUGINS.map((name) => path.join(REPOSITORY_DIRECTORY, 'plugins', name));
        const entries = await Promise.all(directories.map((directory) => fsp.readdir(directory, { recursive: true, withFileTypes: true })));
        const pluginFiles = entries.flat()
            .filter((entry) => entry.isFile())
            .map((entry) => path.relative(REPOSITORY_DIRECTORY, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
            .sort();

        for (const name of PLUGINS) {
            assert(pluginFiles.includes(`plugins/${ name }/plugin.json`), `plugins/${ name }/plugin.json`);
        }
        assertEqual(JSON.stringify(pluginFiles), JSON.stringify(files.filter((name) => name.startsWith('plugins/'))));
    });

    // CLI-4: the plugins `add` can install are the ones the payload lists.
    it('lists each plugin with a manifest', async () => {
        assertEqual(JSON.stringify(PLUGINS), JSON.stringify(await payload.listPlugins()));
    });

    it('holds the 2027 Theme', async () => {
        assertEqual(JSON.stringify([ '2027' ]), JSON.stringify(await payload.listThemes()));
        assert(files.includes('themes/2027/pages/page.json'), 'the theme home page');
    });

    it('holds the skeleton, its gitignore and package.json included', () => {
        assert(files.includes('skeleton/package.json'), 'skeleton/package.json');
        assert(files.includes('skeleton/gitignore'), 'skeleton/gitignore');
        assert(files.includes('skeleton/node-server.js'), 'skeleton/node-server.js');
    });

    it('reads a file\'s exact bytes', async () => {
        const expected = await fsp.readFile(path.join(REPOSITORY_DIRECTORY, 'themes', '2027', 'public', 'favicon.ico'));
        const actual = await payload.readFile('themes/2027/public/favicon.ico');

        assertEqual(new Uint8Array(expected).join(','), actual.join(','));
    });
});
