import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { sha256HexBytes } from '../../../lib/canonical-hash.js';
import { writeProjectSettings } from '../../../lib/environments/project-settings.js';
import { createLockfile, serializeLockfile } from '../../../lib/lockfile/lockfile.js';
import { createDirectoryPayload } from '../../../lib/payload/directory-payload.js';
import { checkTargetDirectory, writeProject } from '../../../lib/scaffold/write-project.js';
import { parseJsonc } from '../../helpers/fake-parsers.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


const TARGET = '/work/my-site';

// A small payload with every substituted skeleton file.
const PAYLOAD_FILES = {
    '/payload/kixx/plugin.json': '{ "name": "kixx", "version": "7.1.0" }',
    '/payload/kixx/mod.js': 'export {};\n',
    '/payload/kixx/vendor/logo.png': Uint8Array.from([ 137, 80, 78, 71, 0, 255 ]),
    '/payload/themes/2027/README.md': '# The 2027 Theme\n',
    '/payload/themes/2027/pages/page.json': '{ "title": "A Kixx App" }',
    '/payload/themes/2027/public/favicon.ico': Uint8Array.from([ 0, 1, 254, 255 ]),
    '/payload/themes/2027/templates/base/default.html': '<html></html>\n',
    '/payload/themes/2027/static-assets/stylesheets/stylesheet.css': 'body {}\n',
    '/payload/themes/2027/notes/ignored.txt': 'not content\n',
    '/skeleton/README.md': '# kixx-app\n\nA project.\n',
    '/skeleton/gitignore': 'node_modules/\n.env.*.secrets\n',
    '/skeleton/node-server.js': 'export {};\n',
    '/skeleton/node-config.jsonc': '{\n    "name": "kixx-app"\n}\n',
    '/skeleton/cloudflare-server.js': 'export {};\n',
    '/skeleton/cloudflare-config.jsonc': [
        '{',
        '    "name": "kixx-app",',
        '    "WORKER": { "name": "replace-with-worker-name" },',
        '    "KV": { "namespaceName": "replace-with-key-value-namespace-name", "namespaceId": "replace-with-key-value-namespace-id" },',
        '    "CONTENT": { "namespaceName": "replace-with-content-namespace-name", "namespaceId": "replace-with-content-namespace-id" }',
        '}',
        '',
    ].join('\n'),
    '/skeleton/virtual-hosts.js': 'export default [ { name: \'kixx-app\', hostname: \'*\' } ];\n',
    '/skeleton/app/app.js': 'export {};\n',
};

const GENERATED_FILES = [ 'node-registry.generated.js', 'routes.generated.js' ];

async function makePayload(fileSystem) {
    return createDirectoryPayload({
        fileSystem,
        roots: {
            kixx: '/payload/kixx',
            plugins: '/payload/plugins',
            themes: '/payload/themes',
            skeleton: '/skeleton',
        },
    });
}

// A loader whose generator writes two files and records what it saw.
function makeLoader(fileSystem, events) {
    const loader = async (projectDirectory) => {
        events.push(`load ${ projectDirectory }`);

        return {
            createProjectFileSystem: (directory) => ({ directory }),
            tooling: {
                async writeProjectFiles({ fileSystem: projectFileSystem }) {
                    events.push(`generate ${ projectFileSystem.directory }`);

                    for (const name of GENERATED_FILES) {
                        await fileSystem.writeFile(`${ projectFileSystem.directory }/${ name }`, `// ${ name }\n`);
                    }

                    return GENERATED_FILES;
                },
            },
        };
    };

    return loader;
}

async function write(overrides) {
    const fileSystem = createMemoryFileSystem({ ...PAYLOAD_FILES, ...overrides?.files });
    const events = [];

    // No plugins: what the core preset writes.
    const result = await writeProject({
        payload: await makePayload(fileSystem),
        targetDirectory: TARGET,
        name: 'my-site',
        targets: { cloudflare: true },
        theme: '2027',
        loadProjectTooling: makeLoader(fileSystem, events),
        fileSystem,
        ...overrides?.options,
    });

    return { fileSystem, events, files: result.files };
}

function text(fileSystem, projectPath) {
    const value = fileSystem.files.get(`${ TARGET }/${ projectPath }`);
    return typeof value === 'string' ? value : new TextDecoder().decode(value);
}

function projectFiles(fileSystem) {
    return [ ...fileSystem.files.keys() ]
        .filter((name) => name.startsWith(`${ TARGET }/`))
        .map((name) => name.slice(TARGET.length + 1))
        .sort();
}

describe('writeProject', ({ describe, it }) => {

    describe('a project that targets Cloudflare and Node.js', ({ before, it }) => {
        let fileSystem;
        let events;
        let files;

        before(async () => {
            ({ fileSystem, events, files } = await write());
        });

        it('resolves every file it wrote, sorted, and nothing else is there', () => {
            assertEqual(projectFiles(fileSystem).join('\n'), files.join('\n'));
        });

        it('writes the skeleton, with gitignore as .gitignore (SCAF-5)', () => {
            assert(files.includes('.gitignore'));
            assertFalsy(files.includes('gitignore'));
            assertEqual('node_modules/\n.env.*.secrets\n', text(fileSystem, '.gitignore'));
            assert(files.includes('node-server.js'));
            assert(files.includes('cloudflare-server.js'));
            assert(files.includes('app/app.js'));
        });

        it('substitutes the project name (A-SUBST)', () => {
            assertEqual('# my-site\n\nA project.\n', text(fileSystem, 'README.md'));
            assertEqual('{\n    "name": "my-site"\n}\n', text(fileSystem, 'node-config.jsonc'));
            assertEqual('export default [ { name: \'my-site\', hostname: \'*\' } ];\n', text(fileSystem, 'virtual-hosts.js'));

            const config = text(fileSystem, 'cloudflare-config.jsonc');

            assertMatches('"name": "my-site",', config);
            assertMatches('"WORKER": { "name": "my-site" }', config);
            assertMatches('"namespaceName": "my-site-key-value-store"', config);
            assertMatches('"namespaceName": "my-site-content-store"', config);
            // Real ids come from `kixx-dev cloudflare provision` (S19).
            assertMatches('replace-with-key-value-namespace-id', config);
            assertMatches('replace-with-content-namespace-id', config);
            assertFalsy(config.includes('kixx-app'));
        });

        it('writes core at kixx/ byte for byte', () => {
            assertEqual('kixx/mod.js,kixx/plugin.json,kixx/vendor/logo.png', files.filter((name) => name.startsWith('kixx/')).join(','));
            assertEqual('137,80,78,71,0,255', fileSystem.files.get(`${ TARGET }/kixx/vendor/logo.png`).join(','));
        });

        it('writes the theme\'s content directories at the project root, and nothing else of it (THM-2)', () => {
            assert(files.includes('pages/page.json'));
            assert(files.includes('templates/base/default.html'));
            assert(files.includes('static-assets/stylesheets/stylesheet.css'));
            assert(files.includes('public/favicon.ico'));
            assertEqual('0,1,254,255', fileSystem.files.get(`${ TARGET }/public/favicon.ico`).join(','));
            assertFalsy(files.includes('notes/ignored.txt'));
            // README.md is the skeleton's, not the theme's.
            assertMatches('# my-site', text(fileSystem, 'README.md'));
        });

        it('writes an empty .env.development.secrets (SCAF-8)', () => {
            assertEqual('', text(fileSystem, '.env.development.secrets'));
        });

        it('writes .kixx/config.json, which maps production to main (GIT-2)', () => {
            assert(files.includes('.kixx/config.json'));
            assertEqual(
                [
                    '{',
                    '    "app": {',
                    '        "environments": {',
                    '            "production": {',
                    '                "branch": "main"',
                    '            }',
                    '        }',
                    '    }',
                    '}',
                    '',
                ].join('\n'),
                text(fileSystem, '.kixx/config.json'),
            );
        });

        // `env create` rewrites the file with writeProjectSettings(), so a
        // command that adds a member changes only that member.
        it('writes the settings file with the bytes writeProjectSettings() writes', async () => {
            const other = createMemoryFileSystem({});

            await writeProjectSettings({
                projectDirectory: TARGET,
                data: { app: { environments: { production: { branch: 'main' } } } },
                fileSystem: other,
            });

            assertEqual(other.files.get(`${ TARGET }/.kixx/config.json`), text(fileSystem, '.kixx/config.json'));
        });

        it('generates through the project\'s own tooling, after the payload copy (A-GEN)', () => {
            assertEqual(`load ${ TARGET },generate ${ TARGET }`, events.join(','));

            for (const name of GENERATED_FILES) {
                assert(files.includes(name), name);
            }
        });

        it('writes kixx.lock.json over core and plugins only (A-LOCK)', () => {
            const lockfile = JSON.parse(text(fileSystem, 'kixx.lock.json'));

            assertEqual(1, lockfile.lockfileVersion);
            assertEqual('7.1.0', lockfile.kixx.version);
            assertEqual('{}', JSON.stringify(lockfile.plugins));
            assertEqual('kixx/mod.js,kixx/plugin.json,kixx/vendor/logo.png', Object.keys(lockfile.files).join(','));
            assertEqual(sha256HexBytes(Uint8Array.from([ 137, 80, 78, 71, 0, 255 ])), lockfile.files['kixx/vendor/logo.png']);
        });

        it('writes a lockfile equal to one recomputed over the project', async () => {
            const lockfile = await createLockfile({ directory: TARGET, fileSystem });

            assertEqual(serializeLockfile(lockfile), text(fileSystem, 'kixx.lock.json'));
        });
    });

    it('leaves out the Cloudflare entry point and config for a Node.js-only project (OP1)', async () => {
        const { files, events } = await write({ options: { targets: { cloudflare: false } } });

        assertFalsy(files.includes('cloudflare-server.js'));
        assertFalsy(files.includes('cloudflare-config.jsonc'));
        assert(files.includes('node-server.js'));
        assert(files.includes('node-config.jsonc'));
        assert(files.includes('.kixx/config.json'));
        // Both targets' registries are still generated.
        assertMatches('generate', events.join(','));
    });

    it('runs the overlays after the payload copy and before generation, and locks an installed plugin', async () => {
        const events = [];
        const fileSystem = createMemoryFileSystem(PAYLOAD_FILES);

        const { files } = await writeProject({
            payload: await makePayload(fileSystem),
            targetDirectory: TARGET,
            name: 'my-site',
            targets: { cloudflare: true },
            theme: '2027',
            fileSystem,
            loadProjectTooling: makeLoader(fileSystem, events),
            async overlays(directory) {
                events.push(`overlays ${ directory }, core copied: ${ fileSystem.files.has(`${ directory }/kixx/mod.js`) }`);
                await fileSystem.writeFile(`${ directory }/plugins/blog/plugin.json`, '{ "name": "blog", "version": "1.2.3" }');
                await fileSystem.writeFile(`${ directory }/plugins/blog/lib/mod.js`, 'export {};\n');
                await fileSystem.writeFile(`${ directory }/plugins/README.md`, '# not a plugin\n');
            },
        });

        assertEqual(`overlays ${ TARGET }, core copied: true,load ${ TARGET },generate ${ TARGET }`, events.join(','));

        const lockfile = JSON.parse(text(fileSystem, 'kixx.lock.json'));

        assertEqual('1.2.3', lockfile.plugins.blog.version);
        assert(Object.hasOwn(lockfile.files, 'plugins/blog/lib/mod.js'), 'the plugin\'s files are locked');
        assertFalsy(Object.hasOwn(lockfile.files, 'plugins/README.md'));
        // The writer lists only what it wrote itself.
        assertFalsy(files.includes('plugins/blog/plugin.json'));
    });

    // PLUG-3, SCAF-4: a preset is `new` plus its plugins, installed here as
    // `kixx-dev add` installs them.
    describe('with plugins', ({ describe, it }) => {
        const ICON = Uint8Array.from([ 137, 80, 78, 71, 0, 255 ]);

        // Two plugins, one depending on the other, and a config file with
        // two environments.
        const PLUGIN_FILES = {
            '/payload/plugins/doc-store/plugin.json': '{ "name": "doc-store", "version": "7.1.0" }',
            '/payload/plugins/doc-store/lib/store.js': 'export const store = true;\n',
            '/payload/plugins/notes/plugin.json': '{ "name": "notes", "version": "7.1.0", "dependencies": [ "doc-store" ] }',
            '/payload/plugins/notes/static-assets/icon.png': ICON,
            '/payload/plugins/unused/plugin.json': '{ "name": "unused", "version": "7.1.0" }',
            '/skeleton/cloudflare-config.jsonc': [
                '{',
                '    "name": "kixx-app",',
                '    // Only what has no default.',
                '    "environments": {',
                '        "production": {',
                '            "WORKER": { "name": "replace-with-worker-name" },',
                '            "KV": { "namespaceName": "replace-with-key-value-namespace-name" },',
                '            "CONTENT": { "namespaceName": "replace-with-content-namespace-name" }',
                '        },',
                '        "staging": {',
                '            "WORKER": { "name": "kixx-staging" }',
                '        }',
                '    }',
                '}',
                '',
            ].join('\n'),
        };

        // What the project's readInstallation() resolves once the plugins,
        // and an overlay's own plugin, are on disk.
        const INSTALLATION = Object.freeze({
            kvNamespaces: [
                { owner: 'kixx', config: 'KV' },
                { owner: 'notes', config: 'NOTES.kvNamespace' },
                { owner: 'blog', config: 'BLOG.kvNamespace' },
            ],
            d1Databases: [ { owner: 'doc-store', config: 'DOCUMENT_STORE' } ],
        });

        function makePluginLoader(fileSystem, events) {
            const loadGenerator = makeLoader(fileSystem, events);

            return async (projectDirectory) => {
                const loaded = await loadGenerator(projectDirectory);

                return {
                    ...loaded,
                    tooling: {
                        ...loaded.tooling,
                        parseJsonc,
                        async readInstallation({ fileSystem: projectFileSystem }) {
                            events.push(`read installation ${ projectFileSystem.directory }`);
                            return INSTALLATION;
                        },
                    },
                };
            };
        }

        function makePluginFileSystem() {
            return createMemoryFileSystem({ ...PAYLOAD_FILES, ...PLUGIN_FILES });
        }

        async function writeWithPlugins(options, fileSystem = makePluginFileSystem()) {
            const events = [];

            const result = await writeProject({
                payload: await makePayload(fileSystem),
                targetDirectory: TARGET,
                name: 'my-site',
                targets: { cloudflare: true },
                theme: '2027',
                plugins: [ 'notes' ],
                loadProjectTooling: makePluginLoader(fileSystem, events),
                fileSystem,
                ...options,
            });

            return { fileSystem, events, files: result.files, warnings: result.warnings };
        }

        describe('a project that targets Cloudflare', ({ before, it }) => {
            let fileSystem;
            let events;
            let files;
            let warnings;

            before(async () => {
                ({ fileSystem, events, files, warnings } = await writeWithPlugins());
            });

            it('resolves no warning when every environment records a Worker name', () => {
                assertEqual(0, warnings.length);
            });

            it('copies each plugin and the plugins it depends on, byte for byte (PLUG-3)', () => {
                assertEqual(
                    'plugins/doc-store/lib/store.js,plugins/doc-store/plugin.json,'
                    + 'plugins/notes/plugin.json,plugins/notes/static-assets/icon.png',
                    files.filter((name) => name.startsWith('plugins/')).join(','),
                );
                assertEqual(ICON.join(','), fileSystem.files.get(`${ TARGET }/plugins/notes/static-assets/icon.png`).join(','));
                assertEqual('export const store = true;\n', text(fileSystem, 'plugins/doc-store/lib/store.js'));
            });

            it('copies no plugin that wasn\'t asked for or depended on', () => {
                assertFalsy(projectFiles(fileSystem).some((name) => name.startsWith('plugins/unused/')));
            });

            it('resolves every file it wrote, and nothing else is there', () => {
                assertEqual(projectFiles(fileSystem).join('\n'), files.join('\n'));
            });

            it('names each resource the plugins declare, in every environment, and no other plugin\'s (PLUG-3)', () => {
                const { environments } = parseJsonc(text(fileSystem, 'cloudflare-config.jsonc'));

                assertEqual(
                    JSON.stringify({
                        WORKER: { name: 'my-site' },
                        KV: { namespaceName: 'my-site-key-value-store' },
                        CONTENT: { namespaceName: 'my-site-content-store' },
                        NOTES: { kvNamespace: { namespaceName: 'my-site-notes-kv-namespace' } },
                        DOCUMENT_STORE: { databaseName: 'my-site-document-store' },
                    }),
                    JSON.stringify(environments.production),
                );
                assertEqual(
                    JSON.stringify({
                        WORKER: { name: 'kixx-staging' },
                        NOTES: { kvNamespace: { namespaceName: 'kixx-staging-notes-kv-namespace' } },
                        DOCUMENT_STORE: { databaseName: 'kixx-staging-document-store' },
                    }),
                    JSON.stringify(environments.staging),
                );
                assertMatches('    // Only what has no default.\n', text(fileSystem, 'cloudflare-config.jsonc'));
            });

            it('reads the installation after the copy and before it generates', () => {
                assertEqual(`load ${ TARGET },read installation ${ TARGET },generate ${ TARGET }`, events.join(','));
            });

            it('locks the plugins, in a lockfile equal to one recomputed over the project', async () => {
                const lockfile = JSON.parse(text(fileSystem, 'kixx.lock.json'));

                assertEqual('doc-store,notes', Object.keys(lockfile.plugins).join(','));
                assertEqual(sha256HexBytes(ICON), lockfile.files['plugins/notes/static-assets/icon.png']);
                assertEqual(
                    serializeLockfile(await createLockfile({ directory: TARGET, fileSystem })),
                    text(fileSystem, 'kixx.lock.json'),
                );
            });
        });

        it('installs the plugins of a Node.js-only project, and writes no Cloudflare config', async () => {
            const { fileSystem, events, files } = await writeWithPlugins({ targets: { cloudflare: false } });

            assert(files.includes('plugins/notes/plugin.json'));
            assert(files.includes('plugins/doc-store/plugin.json'));
            assertFalsy(files.includes('cloudflare-config.jsonc'));
            assertFalsy(fileSystem.files.has(`${ TARGET }/cloudflare-config.jsonc`));
            assertEqual(`load ${ TARGET },generate ${ TARGET }`, events.join(','));
        });

        it('names the resources in a config file an overlay wrote, and keeps a name it has', async () => {
            const config = [
                '{',
                '    "name": "my-site",',
                '    "environments": {',
                '        "production": {',
                '            "WORKER": { "name": "the-worker" },',
                '            "DOCUMENT_STORE": { "bindingName": "DOCS", "databaseName": "the-team-database" }',
                '        }',
                '    }',
                '}',
                '',
            ].join('\n');

            const fileSystem = makePluginFileSystem();

            await writeWithPlugins({
                async overlays(directory) {
                    await fileSystem.writeFile(`${ directory }/cloudflare-config.jsonc`, config);
                },
            }, fileSystem);

            const { production } = parseJsonc(text(fileSystem, 'cloudflare-config.jsonc')).environments;

            assertEqual(
                JSON.stringify({ bindingName: 'DOCS', databaseName: 'the-team-database' }),
                JSON.stringify(production.DOCUMENT_STORE),
            );
            assertEqual('the-worker-notes-kv-namespace', production.NOTES.kvNamespace.namespaceName);
        });

        it('writes a placeholder, and resolves a warning, for an environment with no Worker name', async () => {
            const fileSystem = makePluginFileSystem();

            const { warnings } = await writeWithPlugins({
                async overlays(directory) {
                    await fileSystem.writeFile(
                        `${ directory }/cloudflare-config.jsonc`,
                        '{\n    "environments": {\n        "production": {}\n    }\n}\n',
                    );
                },
            }, fileSystem);

            const { production } = parseJsonc(text(fileSystem, 'cloudflare-config.jsonc')).environments;

            assertEqual('replace-with-document-store-name', production.DOCUMENT_STORE.databaseName);
            assertEqual(2, warnings.length);
            assertMatches('production', warnings.join('\n'));
        });

        it('refuses a plugin the payload lacks, naming the ones it carries, and writes nothing', async () => {
            const fileSystem = makePluginFileSystem();
            const error = await catchAsyncError(() => writeWithPlugins({ plugins: [ 'job-queue' ] }, fileSystem));

            assertEqual('UsageError', error?.name);
            assertMatches('no plugin named "job-queue"', error.message);
            assertMatches('It carries: doc-store, notes, unused.', error.message);
            assertEqual(0, projectFiles(fileSystem).length);
        });
    });

    it('reads no installation for a project with no plugins', async () => {
        // The loader's tooling has no readInstallation(): a call would throw.
        const { events } = await write();

        assertEqual(`load ${ TARGET },generate ${ TARGET }`, events.join(','));
    });

    it('refuses a skeleton whose substitution token doesn\'t occur exactly once', async () => {
        for (const contents of [ '{ "name": "other" }\n', '{ "name": "kixx-app", "name": "kixx-app" }\n' ]) {
            const error = await catchAsyncError(() => write({ files: { '/skeleton/node-config.jsonc': contents } }));

            assertEqual('Error', error?.name);
            assertMatches('node-config.jsonc', error.message);
            assertMatches('exactly once', error.message);
        }
    });

    it('substitutes the README title in a checkout with CRLF line endings', async () => {
        const { fileSystem } = await write({ files: { '/skeleton/README.md': '# kixx-app\r\n\r\nA project.\r\n' } });

        assertEqual('# my-site\r\n\r\nA project.\r\n', text(fileSystem, 'README.md'));
    });

    it('refuses a README whose title line isn\'t exactly # kixx-app once', async () => {
        for (const contents of [ '# kixx-apps\n', '# kixx-app\n# kixx-app\n' ]) {
            const error = await catchAsyncError(() => write({ files: { '/skeleton/README.md': contents } }));

            assertMatches('README.md', error?.message);
            assertMatches('exactly once', error.message);
        }
    });

    it('refuses a theme the payload doesn\'t have, naming the themes it has', async () => {
        const error = await catchAsyncError(() => write({ options: { theme: 'nope' } }));

        assertEqual('UsageError', error?.name);
        assertMatches('"nope"', error.message);
        assertMatches('2027', error.message);
    });

    it('refuses an invalid project name', async () => {
        const error = await catchAsyncError(() => write({ options: { name: 'My Site' } }));

        assertMatches('"My Site"', error?.message);
    });

    it('writes byte-identical lockfiles for the same tree, and a new hash for an edited vendored file', async () => {
        const first = await write();
        const second = await write();

        assertEqual(text(first.fileSystem, 'kixx.lock.json'), text(second.fileSystem, 'kixx.lock.json'));

        await first.fileSystem.writeFile(`${ TARGET }/kixx/mod.js`, 'export const edited = true;\n');

        const edited = await createLockfile({ directory: TARGET, fileSystem: first.fileSystem });
        const original = JSON.parse(text(first.fileSystem, 'kixx.lock.json'));

        assertEqual(sha256HexBytes(new TextEncoder().encode('export const edited = true;\n')), edited.files['kixx/mod.js']);
        assert(edited.files['kixx/mod.js'] !== original.files['kixx/mod.js'], 'the hash changed');
        assertEqual(original.files['kixx/plugin.json'], edited.files['kixx/plugin.json']);
    });
});

describe('checkTargetDirectory', ({ it }) => {

    it('resolves for a directory that doesn\'t exist', async () => {
        await checkTargetDirectory('/work/new', { fileSystem: createMemoryFileSystem({}) });
    });

    it('resolves for an empty directory', async () => {
        const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-check-target-'));

        try {
            await checkTargetDirectory(directory);
        } finally {
            await fsp.rm(directory, { recursive: true, force: true });
        }
    });

    it('refuses a directory that holds anything, with code DirectoryNotEmpty', async () => {
        const error = await catchAsyncError(() => checkTargetDirectory('/work/full', {
            fileSystem: createMemoryFileSystem({ '/work/full/.git/HEAD': 'ref: refs/heads/main\n' }),
        }));

        assertEqual('DirectoryNotEmptyError', error?.name);
        assertEqual('DirectoryNotEmpty', error.code);
        assertMatches('/work/full', error.message);
    });

    it('refuses a path that is a file', async () => {
        const error = await catchAsyncError(() => checkTargetDirectory('/work/file', {
            fileSystem: createMemoryFileSystem({ '/work/file': 'x' }),
        }));

        assertEqual('UsageError', error?.name);
        assertMatches('is a file', error.message);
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
