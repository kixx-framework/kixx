import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { createOverlayFileSystem } from '../../../lib/plugins/overlay-file-system.js';
import createFakeInstallationTooling from '../../helpers/fake-installation-tooling.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


const PROJECT = '/work/my-site';

const BLOG_MANIFEST = '{ "name": "blog", "version": "1.0.0" }\n';
const NOTES_MANIFEST = '{ "name": "notes", "version": "7.1.0" }\n';
const ADMIN_MANIFEST = '{ "name": "admin", "version": "7.1.0" }\n';

// A project with two plugins, and the file access its tooling reads it by.
function makeProject() {
    const memory = createMemoryFileSystem({
        [`${ PROJECT }/kixx/plugin.json`]: '{ "name": "kixx", "version": "7.1.0" }\n',
        [`${ PROJECT }/app/plugin.json`]: '{}\n',
        [`${ PROJECT }/plugins/blog/plugin.json`]: BLOG_MANIFEST,
        [`${ PROJECT }/plugins/blog/lib/blog.js`]: 'export {};\n',
        [`${ PROJECT }/plugins/zebra/plugin.json`]: '{ "name": "zebra", "version": "1.0.0" }\n',
        [`${ PROJECT }/pages/about/page.md`]: 'About.\n',
    });

    const tooling = createFakeInstallationTooling(memory);

    return { memory, tooling, fileSystem: tooling.createProjectFileSystem(PROJECT) };
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


// PLUG-3, PLUG-4: the project's own tooling validates and renders an
// installation before `add` or `remove` writes or deletes anything.
describe('plugins/overlay-file-system createOverlayFileSystem()', ({ describe, it }) => {

    describe('with planned plugins', ({ it }) => {
        it('reads a planned plugin\'s manifest as the text given for it', async () => {
            const { fileSystem } = makeProject();
            const overlay = createOverlayFileSystem({ fileSystem, manifests: { notes: NOTES_MANIFEST } });

            assertEqual(NOTES_MANIFEST, await overlay.readTextFile('plugins/notes/plugin.json'));
        });

        it('lists the project\'s plugins and the planned ones together, sorted by code unit', async () => {
            const { fileSystem } = makeProject();
            const overlay = createOverlayFileSystem({
                fileSystem,
                manifests: { notes: NOTES_MANIFEST, admin: ADMIN_MANIFEST, Zulu: '{}' },
            });

            // An uppercase letter sorts before every lowercase one.
            assertEqual('Zulu,admin,blog,notes,zebra', (await overlay.listDirectories('plugins')).join(','));
        });

        it('lists a planned plugin the project already has once, and reads the planned manifest', async () => {
            const { fileSystem } = makeProject();
            const planned = '{ "name": "blog", "version": "7.1.0" }\n';
            const overlay = createOverlayFileSystem({ fileSystem, manifests: { blog: planned } });

            assertEqual('blog,zebra', (await overlay.listDirectories('plugins')).join(','));
            assertEqual(planned, await overlay.readTextFile('plugins/blog/plugin.json'));
        });

        it('lists planned plugins in a project with no plugins directory', async () => {
            const memory = createMemoryFileSystem({ [`${ PROJECT }/kixx/plugin.json`]: '{ "name": "kixx", "version": "7.1.0" }\n' });
            const fileSystem = createFakeInstallationTooling(memory).createProjectFileSystem(PROJECT);
            const overlay = createOverlayFileSystem({ fileSystem, manifests: { notes: NOTES_MANIFEST } });

            assertEqual('notes', (await overlay.listDirectories('plugins')).join(','));
        });

        it('shows the project\'s tooling the installation with the plugins added', async () => {
            const { fileSystem, tooling } = makeProject();
            const overlay = createOverlayFileSystem({ fileSystem, manifests: { notes: NOTES_MANIFEST } });

            const installation = await tooling.tooling.readInstallation({ fileSystem: overlay });
            const rendered = await tooling.tooling.renderProjectFiles({ fileSystem: overlay });

            assertEqual('kixx,blog,notes,zebra', installation.entries.map(({ name }) => name).join(','));
            assertEqual('// registry: kixx, blog, notes, zebra\n', rendered.get('node-registry.generated.js'));
        });
    });

    describe('with hidden plugins', ({ it }) => {
        it('reads a hidden plugin\'s manifest as absent', async () => {
            const { fileSystem } = makeProject();
            const overlay = createOverlayFileSystem({ fileSystem, hidden: [ 'blog' ] });

            assertEqual(null, await overlay.readTextFile('plugins/blog/plugin.json'));
        });

        it('leaves a hidden plugin\'s name out of the plugins', async () => {
            const { fileSystem } = makeProject();
            const overlay = createOverlayFileSystem({ fileSystem, hidden: [ 'blog' ] });

            assertEqual('zebra', (await overlay.listDirectories('plugins')).join(','));
        });

        it('hides a plugin that is also planned', async () => {
            const { fileSystem } = makeProject();
            const overlay = createOverlayFileSystem({ fileSystem, manifests: { notes: NOTES_MANIFEST }, hidden: [ 'notes' ] });

            assertEqual(null, await overlay.readTextFile('plugins/notes/plugin.json'));
            assertEqual('blog,zebra', (await overlay.listDirectories('plugins')).join(','));
        });

        it('ignores a hidden name the project doesn\'t have', async () => {
            const { fileSystem } = makeProject();
            const overlay = createOverlayFileSystem({ fileSystem, hidden: [ 'nowhere' ] });

            assertEqual('blog,zebra', (await overlay.listDirectories('plugins')).join(','));
        });

        it('shows the project\'s tooling the installation with the plugin taken out', async () => {
            const { fileSystem, tooling } = makeProject();
            const overlay = createOverlayFileSystem({ fileSystem, hidden: [ 'blog' ] });

            const installation = await tooling.tooling.readInstallation({ fileSystem: overlay });

            assertEqual('kixx,zebra', installation.entries.map(({ name }) => name).join(','));
        });
    });

    describe('for everything else', ({ it }) => {
        it('reads every other file from the project', async () => {
            const { fileSystem } = makeProject();
            const overlay = createOverlayFileSystem({ fileSystem, manifests: { notes: NOTES_MANIFEST }, hidden: [ 'zebra' ] });

            assertEqual(BLOG_MANIFEST, await overlay.readTextFile('plugins/blog/plugin.json'));
            assertEqual('{ "name": "kixx", "version": "7.1.0" }\n', await overlay.readTextFile('kixx/plugin.json'));
            assertEqual('{}\n', await overlay.readTextFile('app/plugin.json'));
            assertEqual('About.\n', await overlay.readTextFile('pages/about/page.md'));
            assertEqual(null, await overlay.readTextFile('plugins/blog/no-such-file.json'));
        });

        it('reads another file of a planned or hidden plugin from the project', async () => {
            const { fileSystem } = makeProject();
            const overlay = createOverlayFileSystem({ fileSystem, manifests: { notes: NOTES_MANIFEST }, hidden: [ 'blog' ] });

            assertEqual(null, await overlay.readTextFile('plugins/notes/lib/notes.js'));
            assertEqual('export {};\n', await overlay.readTextFile('plugins/blog/lib/blog.js'));
        });

        it('lists every other directory as the project does', async () => {
            const { fileSystem } = makeProject();
            const overlay = createOverlayFileSystem({ fileSystem, manifests: { notes: NOTES_MANIFEST }, hidden: [ 'blog' ] });

            assertEqual('about', (await overlay.listDirectories('pages')).join(','));
            assertEqual('lib', (await overlay.listDirectories('plugins/blog')).join(','));
            assertEqual('', (await overlay.listDirectories('no-such-directory')).join(','));
        });

        it('is the project\'s file access when nothing is planned or hidden', async () => {
            const { fileSystem } = makeProject();
            const overlay = createOverlayFileSystem({ fileSystem });

            assertEqual('blog,zebra', (await overlay.listDirectories('plugins')).join(','));
            assertEqual(BLOG_MANIFEST, await overlay.readTextFile('plugins/blog/plugin.json'));
        });
    });

    it('refuses a write, naming the file, and leaves the project as it was', async () => {
        const { fileSystem, memory, tooling } = makeProject();
        const overlay = createOverlayFileSystem({ fileSystem, manifests: { notes: NOTES_MANIFEST } });
        const before = [ ...memory.files.keys() ].join(',');

        const error = await catchAsyncError(() => overlay.writeTextFile('routes.generated.js', '// routes\n'));

        assert(error, 'a write rejects');
        assertMatches('refused to write routes.generated.js', error.message);

        // The project's generator can't write through it either.
        const generatorError = await catchAsyncError(() => tooling.tooling.writeProjectFiles({ fileSystem: overlay }));

        assertMatches('A planned installation is never written', generatorError.message);
        assertEqual(before, [ ...memory.files.keys() ].join(','));
    });
});
