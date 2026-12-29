import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { describeError } from '../../../lib/exit-codes.js';
import { createLockfile, serializeLockfile } from '../../../lib/lockfile/lockfile.js';
import { FINGERPRINT_NOTE } from '../../../lib/next-steps.js';
import { createDirectoryPayload } from '../../../lib/payload/directory-payload.js';
import { addPlugin } from '../../../lib/plugins/add-plugin.js';
import createFakeInstallationTooling from '../../helpers/fake-installation-tooling.js';
import { parseJsonc } from '../../helpers/fake-parsers.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


const PROJECT = '/work/my-site';
const LOCKFILE = `${ PROJECT }/kixx.lock.json`;
const CONFIG = `${ PROJECT }/cloudflare-config.jsonc`;

const ICON = Uint8Array.from([ 137, 80, 78, 71, 0, 255 ]);

const DOC_STORE_MANIFEST = {
    name: 'doc-store',
    version: '7.1.0',
    config: { keys: [ 'DOCUMENT_STORE' ] },
    cloudflare: { d1Databases: [ { config: 'DOCUMENT_STORE' } ] },
};

// Everything a plugin can leave for the developer to do: a dependency, a
// KV namespace at a nested config path, a Durable Object class, a required
// and an optional secret, and a migration.
const NOTES_MANIFEST = {
    name: 'notes',
    version: '7.1.0',
    dependencies: [ 'doc-store' ],
    config: { keys: [ 'NOTES' ] },
    cloudflare: {
        kvNamespaces: [ { config: 'NOTES.kvNamespace' } ],
        durableObjects: [ { className: 'NotesCounter', module: './lib/counter.js', config: 'NOTES.durableObject' } ],
    },
    secrets: [
        { name: 'NOTES_WEBHOOK_KEY', description: 'Signs webhooks.', required: false },
        { name: 'NOTES_API_KEY', description: 'Calls the notes API.', required: true },
    ],
    migrations: [ { id: '2026-12-01-create-notes', module: './migrations/create-notes.js' } ],
};

// A map of R2 buckets, one of them shared by every environment.
const ALBUMS_MANIFEST = {
    name: 'albums',
    version: '7.1.0',
    config: {
        keys: [ 'ALBUMS' ],
        defaults: {
            cloudflare: {
                ALBUMS: { buckets: { exports: { bindingName: 'EXPORTS_BUCKET' }, media: { bindingName: 'MEDIA_BUCKET' } } },
            },
        },
    },
    cloudflare: { r2Buckets: [ { configMap: 'ALBUMS.buckets', shared: [ 'media' ] } ] },
};

const PAYLOAD_FILES = {
    '/payload/kixx/plugin.json': '{ "name": "kixx", "version": "7.1.0" }\n',
    '/payload/kixx/mod.js': 'export {};\n',
    '/payload/plugins/doc-store/plugin.json': `${ JSON.stringify(DOC_STORE_MANIFEST, null, 4) }\n`,
    '/payload/plugins/doc-store/lib/store.js': 'export const store = true;\n',
    '/payload/plugins/notes/plugin.json': `${ JSON.stringify(NOTES_MANIFEST, null, 4) }\n`,
    '/payload/plugins/notes/lib/notes.js': 'export const notes = true;\n',
    '/payload/plugins/notes/static-assets/icon.png': ICON,
    '/payload/plugins/albums/plugin.json': `${ JSON.stringify(ALBUMS_MANIFEST) }\n`,
    // A manifest key the project's validator doesn't know.
    '/payload/plugins/broken/plugin.json': '{ "name": "broken", "version": "7.1.0", "futureKey": true }\n',
    '/payload/plugins/orphan/plugin.json': '{ "name": "orphan", "version": "7.1.0", "dependencies": [ "nowhere" ] }\n',
    // Depends on a plugin only the project has.
    '/payload/plugins/comments/plugin.json': '{ "name": "comments", "version": "7.1.0", "dependencies": [ "blog" ] }\n',
};

const CLOUDFLARE_CONFIG = [
    '{',
    '    "name": "my-site",',
    '    // Only what has no default.',
    '    "environments": {',
    '        "production": {',
    '            "WORKER": { "name": "my-site" }',
    '        },',
    '        "staging": {',
    '            "WORKER": { "name": "my-site-staging" }',
    '        }',
    '    }',
    '}',
    '',
].join('\n');

const PROJECT_FILES = {
    [`${ PROJECT }/kixx/plugin.json`]: '{ "name": "kixx", "version": "7.1.0" }\n',
    [`${ PROJECT }/kixx/mod.js`]: 'export {};\n',
    [`${ PROJECT }/app/app.js`]: 'export {};\n',
    [CONFIG]: CLOUDFLARE_CONFIG,
};

// The memory file system, with each read of a file and each write named in
// `events`, in order. A project file is named by its path in the project.
function recordFileSystem(memory, events) {
    const describePath = (filepath) => (filepath.startsWith(`${ PROJECT }/`) ? filepath.slice(PROJECT.length + 1) : filepath);

    return {
        ...memory,
        async readFile(filepath) {
            events.push(`read ${ describePath(filepath) }`);
            return await memory.readFile(filepath);
        },
        async readBinaryFile(filepath) {
            events.push(`read ${ describePath(filepath) }`);
            return await memory.readBinaryFile(filepath);
        },
        async writeFile(filepath, text) {
            events.push(`write ${ describePath(filepath) }`);
            await memory.writeFile(filepath, text);
        },
        async writeBinaryFile(filepath, bytes) {
            events.push(`write ${ describePath(filepath) }`);
            await memory.writeBinaryFile(filepath, bytes);
        },
    };
}

// A project with no plugins, as `kixx-dev new` leaves one: its generated
// files and its lockfile are what its tooling and the lockfile writer make
// of it. `files` replaces or adds files, and a null removes one.
async function makeProject(files) {
    const contents = { ...PAYLOAD_FILES, ...PROJECT_FILES, ...files };

    for (const [ filepath, value ] of Object.entries(contents)) {
        if (value === null) {
            delete contents[filepath];
        }
    }

    const memory = createMemoryFileSystem(contents);
    const events = [];
    const fileSystem = recordFileSystem(memory, events);
    const tooling = createFakeInstallationTooling(fileSystem, { events });

    await tooling.tooling.writeProjectFiles({ fileSystem: tooling.createProjectFileSystem(PROJECT) });
    await memory.writeFile(LOCKFILE, serializeLockfile(await createLockfile({ directory: PROJECT, fileSystem: memory })));

    const payload = await createDirectoryPayload({
        fileSystem,
        roots: { kixx: '/payload/kixx', plugins: '/payload/plugins' },
    });

    // Only what addPlugin() does is recorded.
    events.length = 0;

    return { memory, fileSystem, events, tooling, payload };
}

async function add(project, plugin) {
    const { fileSystem, tooling, payload } = project;

    return await addPlugin({ projectDirectory: PROJECT, plugin, payload, tooling, fileSystem });
}

// Every file's path and bytes.
function snapshot(memory) {
    return JSON.stringify([ ...memory.files ].sort(([ a ], [ b ]) => (a < b ? -1 : 1)).map(([ filepath, value ]) => {
        return [ filepath, typeof value === 'string' ? value : [ ...value ] ];
    }));
}

// Runs an install that must refuse, and checks what every refusal
// promises: the project is byte for byte what it was.
async function refuse(project, plugin) {
    const before = snapshot(project.memory);
    let error = null;

    try {
        await add(project, plugin);
    } catch (caught) {
        error = caught;
    }

    assert(error, 'expected a refusal');
    assertEqual(before, snapshot(project.memory), 'the file system is what it was');
    assertEqual('', project.events.filter((event) => event.startsWith('write ')).join(','));
    assertFalsy(/upgrade/i.test(error.message), 'no refusal names upgrade');

    return error;
}

function text(memory, projectPath) {
    const value = memory.files.get(`${ PROJECT }/${ projectPath }`);
    return typeof value === 'string' ? value : new TextDecoder().decode(value);
}

function writes(events) {
    return events.filter((event) => event.startsWith('write ')).map((event) => event.slice('write '.length));
}


describe('addPlugin', ({ describe, it }) => {

    // PLUG-3: the plugin and its dependencies are copied, the generated
    // files, the config, and the lockfile are updated, and what is left to
    // provision, set, and run is listed.
    describe('a plugin with a dependency, in a project that targets Cloudflare', ({ before, it }) => {
        let project;
        let result;

        before(async () => {
            project = await makeProject();
            result = await add(project, 'notes');
        });

        it('reports the plugin and the project\'s Kixx version', () => {
            assertEqual('notes', result.plugin);
            assertEqual('7.1.0', result.kixxVersion);
        });

        it('installs the dependency first, and reports each plugin with its version and file count', () => {
            assertEqual(JSON.stringify([
                { name: 'doc-store', version: '7.1.0', action: 'installed', fileCount: 2 },
                { name: 'notes', version: '7.1.0', action: 'installed', fileCount: 3 },
            ]), JSON.stringify(result.plugins));
        });

        it('copies every file of each plugin byte for byte, and no other plugin (PLUG-3)', () => {
            const { memory } = project;

            assertEqual(PAYLOAD_FILES['/payload/plugins/doc-store/plugin.json'], text(memory, 'plugins/doc-store/plugin.json'));
            assertEqual('export const store = true;\n', text(memory, 'plugins/doc-store/lib/store.js'));
            assertEqual(PAYLOAD_FILES['/payload/plugins/notes/plugin.json'], text(memory, 'plugins/notes/plugin.json'));
            assertEqual(ICON.join(','), memory.files.get(`${ PROJECT }/plugins/notes/static-assets/icon.png`).join(','));

            assertEqual(
                'plugins/doc-store/lib/store.js,plugins/doc-store/plugin.json,'
                + 'plugins/notes/lib/notes.js,plugins/notes/plugin.json,plugins/notes/static-assets/icon.png',
                [ ...memory.files.keys() ]
                    .filter((name) => name.startsWith(`${ PROJECT }/plugins/`))
                    .map((name) => name.slice(PROJECT.length + 1))
                    .sort()
                    .join(','),
            );
        });

        it('writes plugin files, dependencies first, then the generated files, then the config, then the lockfile', () => {
            assertEqual([
                'plugins/doc-store/lib/store.js',
                'plugins/doc-store/plugin.json',
                'plugins/notes/lib/notes.js',
                'plugins/notes/plugin.json',
                'plugins/notes/static-assets/icon.png',
                'node-registry.generated.js',
                'routes.generated.js',
                'example.env.secrets',
                'cloudflare-config.jsonc',
                'kixx.lock.json',
            ].join('\n'), writes(project.events).join('\n'));
        });

        it('reads the lockfile, the payload, and the planned installation before its first write', () => {
            const { events } = project;
            const firstWrite = events.findIndex((event) => event.startsWith('write '));

            assert(firstWrite > events.lastIndexOf('render'), 'the planned installation is rendered first');
            assert(firstWrite > events.indexOf('read kixx.lock.json'), 'the lockfile is read first');
            assert(firstWrite > events.lastIndexOf('read cloudflare-config.jsonc'), 'the config is read first');

            const payloadReads = events
                .map((event, index) => ({ event, index }))
                .filter(({ event }) => event.startsWith('read /payload/'));

            assert(payloadReads.length > 0, 'the payload is read');
            assert(payloadReads.every(({ index }) => index < firstWrite), 'every payload byte is read first');
        });

        // PLUG-5: the entry points import the generated files, so nothing
        // else is edited to wire a plugin in.
        it('regenerates with the project\'s own generator, and reports each generated file (PLUG-5)', () => {
            assertEqual('// registry: kixx, doc-store, notes\n', text(project.memory, 'node-registry.generated.js'));
            assertEqual('// routes: kixx, doc-store, notes\n', text(project.memory, 'routes.generated.js'));
            assertEqual('NOTES_WEBHOOK_KEY=\nNOTES_API_KEY=\n', text(project.memory, 'example.env.secrets'));
            assertEqual(1, project.events.filter((event) => event === 'generate').length);
        });

        it('reports the config file, each generated file, and the lockfile, with what it did to each', () => {
            assertEqual(JSON.stringify([
                { path: 'cloudflare-config.jsonc', action: 'updated' },
                { path: 'node-registry.generated.js', action: 'updated' },
                { path: 'routes.generated.js', action: 'updated' },
                { path: 'example.env.secrets', action: 'updated' },
                { path: 'kixx.lock.json', action: 'updated' },
            ]), JSON.stringify(result.files));
        });

        it('names each KV namespace and D1 database in every environment, and writes nothing else (PLUG-3)', () => {
            assertEqual(JSON.stringify([
                { file: 'cloudflare-config.jsonc', environment: 'production', path: 'NOTES.kvNamespace.namespaceName', value: 'my-site-notes-kv-namespace' },
                { file: 'cloudflare-config.jsonc', environment: 'production', path: 'DOCUMENT_STORE.databaseName', value: 'my-site-document-store' },
                { file: 'cloudflare-config.jsonc', environment: 'staging', path: 'NOTES.kvNamespace.namespaceName', value: 'my-site-staging-notes-kv-namespace' },
                { file: 'cloudflare-config.jsonc', environment: 'staging', path: 'DOCUMENT_STORE.databaseName', value: 'my-site-staging-document-store' },
            ]), JSON.stringify(result.config));

            const config = parseJsonc(text(project.memory, 'cloudflare-config.jsonc'));

            assertEqual(JSON.stringify({
                WORKER: { name: 'my-site-staging' },
                NOTES: { kvNamespace: { namespaceName: 'my-site-staging-notes-kv-namespace' } },
                DOCUMENT_STORE: { databaseName: 'my-site-staging-document-store' },
            }), JSON.stringify(config.environments.staging));

            assertMatches('// Only what has no default.', text(project.memory, 'cloudflare-config.jsonc'));
        });

        it('records the plugins in a lockfile equal to one recomputed over the project', async () => {
            const lockfile = JSON.parse(text(project.memory, 'kixx.lock.json'));

            assertEqual(JSON.stringify({ 'doc-store': { version: '7.1.0' }, notes: { version: '7.1.0' } }), JSON.stringify(lockfile.plugins));
            assertEqual(
                serializeLockfile(await createLockfile({ directory: PROJECT, fileSystem: project.memory })),
                text(project.memory, 'kixx.lock.json'),
            );
        });

        it('lists what the plugins declare: Cloudflare resources, secrets by name, and migrations', () => {
            assertEqual(JSON.stringify({
                kvNamespaces: [ { owner: 'notes', config: 'NOTES.kvNamespace' } ],
                d1Databases: [ { owner: 'doc-store', config: 'DOCUMENT_STORE' } ],
                r2Buckets: [],
                durableObjects: [ { owner: 'notes', className: 'NotesCounter', config: 'NOTES.durableObject' } ],
            }), JSON.stringify(result.cloudflare));

            assertEqual(JSON.stringify([
                { owner: 'notes', name: 'NOTES_WEBHOOK_KEY', required: false, description: 'Signs webhooks.' },
                { owner: 'notes', name: 'NOTES_API_KEY', required: true, description: 'Calls the notes API.' },
            ]), JSON.stringify(result.secrets));

            assertEqual(JSON.stringify([ { owner: 'notes', id: '2026-12-01-create-notes' } ]), JSON.stringify(result.migrations));
        });

        it('lists the next steps: provision each environment, set the secrets, commit, and run the migrations', () => {
            assertEqual([
                'Create the Cloudflare resources the notes and doc-store plugins declare, in each environment:\n'
                + '    kixx-dev cloudflare provision -e production\n'
                + '    kixx-dev cloudflare provision -e staging',

                'Give every environment a value for each secret the notes plugin requires. On a Node.js or Deno host '
                + 'it goes in .env.<environment>.secrets. On Cloudflare, this sets it on the Worker:\n'
                + '    kixx-dev secrets set -e <environment> NOTES_API_KEY',

                'Set the optional secrets the notes plugin declares, in the environments that use them. On a Node.js '
                + 'or Deno host one goes in .env.<environment>.secrets. On Cloudflare, this sets one on the Worker:\n'
                + '    kixx-dev secrets set -e <environment> NOTES_WEBHOOK_KEY',

                'Commit the changes:\n'
                + '    git add plugins/doc-store plugins/notes cloudflare-config.jsonc node-registry.generated.js '
                + 'routes.generated.js example.env.secrets kixx.lock.json\n'
                + '    git commit -m "Add the notes plugin"',

                'Run the migrations the notes plugin declares in each environment, after its code is deployed. The '
                + 'first command lists them, and each of the others runs one batch of a migration:\n'
                + '    kixx-dev admin migrations -e <environment>\n'
                + '    kixx-dev admin migrations -e <environment> --run 2026-12-01-create-notes',
            ].join('\n\n'), result.nextSteps.join('\n\n'));
        });

        it('notes the Durable Object class Cloudflare creates on a deploy, and the new code fingerprint', () => {
            assertEqual(2, result.warnings.length);
            assertEqual(
                'Cloudflare creates the Durable Object class NotesCounter the first time an environment is deployed '
                + 'with the plugin. There is nothing to provision for it.',
                result.warnings[0],
            );
            assertEqual(FINGERPRINT_NOTE, result.warnings[1]);
        });

        it('names no placeholder command as a next step', () => {
            const printed = [ ...result.nextSteps, ...result.warnings ].join('\n');

            for (const name of [ 'upgrade', 'agents sync', 'local seed', 'local publish', 'media upload', 'admin invite', 'admin reset', 'admin jobs' ]) {
                assertFalsy(printed.includes(`kixx-dev ${ name }`), `it names kixx-dev ${ name }`);
            }
        });
    });

    // Safe to run again: a plugin the project has is the developer's.
    describe('a plugin the project already has', ({ before, it }) => {
        const EDITED = 'export const store = \'edited\';\n';

        let project;
        let again;

        before(async () => {
            project = await makeProject();
            await add(project, 'doc-store');

            // The developer edits the plugin, and an environment loses its name.
            await project.memory.writeFile(`${ PROJECT }/plugins/doc-store/lib/store.js`, EDITED);
            await project.memory.writeFile(CONFIG, text(project.memory, 'cloudflare-config.jsonc').replace(
                /"DOCUMENT_STORE": \{\s*"databaseName": "my-site-staging-document-store"\s*\}/,
                '"DOCUMENT_STORE": {}',
            ));

            project.events.length = 0;
            again = await add(project, 'doc-store');
        });

        it('reports the plugin unchanged, with the version and file count the lockfile records', () => {
            assertEqual(
                JSON.stringify([ { name: 'doc-store', version: '7.1.0', action: 'unchanged', fileCount: 2 } ]),
                JSON.stringify(again.plugins),
            );
        });

        it('reads none of its files from the payload or the project, and rewrites none: an edit survives', () => {
            const { events, memory } = project;

            assertEqual(EDITED, text(memory, 'plugins/doc-store/lib/store.js'));
            assertFalsy(events.some((event) => event.startsWith('write plugins/')), 'a plugin file was written');
            assertFalsy(events.includes('read plugins/doc-store/lib/store.js'), 'the edited file was read');
            assertFalsy(events.includes('read /payload/plugins/doc-store/lib/store.js'), 'the payload\'s file was read');
        });

        it('fills in the resource name an environment lacks, and leaves the names it has', () => {
            assertEqual(JSON.stringify([
                { file: 'cloudflare-config.jsonc', environment: 'staging', path: 'DOCUMENT_STORE.databaseName', value: 'my-site-staging-document-store' },
            ]), JSON.stringify(again.config));

            const config = parseJsonc(text(project.memory, 'cloudflare-config.jsonc'));

            assertEqual('my-site-document-store', config.environments.production.DOCUMENT_STORE.databaseName);
            assertEqual('my-site-staging-document-store', config.environments.staging.DOCUMENT_STORE.databaseName);
        });

        it('regenerates, and reports the generated files and the lockfile unchanged', () => {
            assertEqual(1, project.events.filter((event) => event === 'generate').length);
            assertEqual(JSON.stringify([
                { path: 'cloudflare-config.jsonc', action: 'updated' },
                { path: 'node-registry.generated.js', action: 'unchanged' },
                { path: 'routes.generated.js', action: 'unchanged' },
                { path: 'example.env.secrets', action: 'unchanged' },
                { path: 'kixx.lock.json', action: 'unchanged' },
            ]), JSON.stringify(again.files));
            assertFalsy(writes(project.events).includes('kixx.lock.json'), 'the lockfile was written');
        });

        it('still lists what the plugin declares and what to do next', () => {
            assertEqual(JSON.stringify([ { owner: 'doc-store', config: 'DOCUMENT_STORE' } ]), JSON.stringify(again.cloudflare.d1Databases));
            assertMatches('kixx-dev cloudflare provision -e staging', again.nextSteps[0]);
            assertEqual(
                'Commit the changes:\n'
                + '    git add cloudflare-config.jsonc\n'
                + '    git commit -m "Update the project for the doc-store plugin"',
                again.nextSteps[1],
            );
        });

        it('changes nothing on a third run, and then lists no commit and no fingerprint note', async () => {
            const before = snapshot(project.memory);
            const third = await add(project, 'doc-store');

            assertEqual(before, snapshot(project.memory));
            assert(third.files.every(({ action }) => action === 'unchanged'), 'every file is unchanged');
            assertEqual('[]', JSON.stringify(third.config));
            assertEqual(1, third.nextSteps.length);
            assertMatches('kixx-dev cloudflare provision', third.nextSteps[0]);
            assertEqual('[]', JSON.stringify(third.warnings));
        });
    });

    it('installs a plugin beside a dependency the project has, which it leaves unchanged', async () => {
        const project = await makeProject();

        await add(project, 'doc-store');
        project.events.length = 0;

        const result = await add(project, 'notes');

        assertEqual(JSON.stringify([
            { name: 'doc-store', version: '7.1.0', action: 'unchanged', fileCount: 2 },
            { name: 'notes', version: '7.1.0', action: 'installed', fileCount: 3 },
        ]), JSON.stringify(result.plugins));
        assertFalsy(writes(project.events).some((name) => name.startsWith('plugins/doc-store/')), 'the dependency was written');
        assertMatches('git add plugins/notes ', result.nextSteps.find((step) => step.startsWith('Commit')));

        // What the dependency declares is still listed.
        assertEqual(JSON.stringify([ { owner: 'doc-store', config: 'DOCUMENT_STORE' } ]), JSON.stringify(result.cloudflare.d1Databases));
    });

    it('accepts a dependency the payload lacks when the project has it', async () => {
        const project = await makeProject({
            // The developer's own plugin, which no lockfile records.
            [`${ PROJECT }/plugins/blog/plugin.json`]: '{ "name": "blog", "version": "1.0.0" }\n',
        });

        // The lockfile writer records every plugin it finds, and a plugin
        // the developer adds later is in none.
        const lockfile = JSON.parse(text(project.memory, 'kixx.lock.json'));

        delete lockfile.plugins.blog;
        delete lockfile.files['plugins/blog/plugin.json'];
        await project.memory.writeFile(LOCKFILE, serializeLockfile(lockfile));

        const result = await add(project, 'comments');

        assertEqual(
            JSON.stringify([ { name: 'comments', version: '7.1.0', action: 'installed', fileCount: 1 } ]),
            JSON.stringify(result.plugins),
        );
        assertEqual('// registry: kixx, blog, comments\n', text(project.memory, 'node-registry.generated.js'));
        assertEqual('comments', Object.keys(JSON.parse(text(project.memory, 'kixx.lock.json')).plugins).join(','));
    });

    it('installs a plugin the lockfile records when its directory is gone', async () => {
        const project = await makeProject();

        await add(project, 'doc-store');
        await project.memory.remove(`${ PROJECT }/plugins/doc-store`);

        const result = await add(project, 'doc-store');

        assertEqual('installed', result.plugins[0].action);
        assertEqual('export const store = true;\n', text(project.memory, 'plugins/doc-store/lib/store.js'));

        // The lockfile already held exactly these entries.
        assertEqual('unchanged', result.files.at(-1).action);
    });

    it('reports a generated file the project lacks as created', async () => {
        const project = await makeProject();

        project.memory.files.delete(`${ PROJECT }/routes.generated.js`);

        const result = await add(project, 'doc-store');

        assertEqual('created', result.files.find(({ path }) => path === 'routes.generated.js').action);
        assertEqual('// routes: kixx, doc-store\n', text(project.memory, 'routes.generated.js'));
    });

    // The lockfile is edited, never rebuilt: `upgrade` finds a developer's
    // edit by a digest that differs from the file.
    it('leaves the stale digest of an edited core file as it is', async () => {
        const project = await makeProject();
        const recorded = JSON.parse(text(project.memory, 'kixx.lock.json')).files['kixx/mod.js'];

        await project.memory.writeFile(`${ PROJECT }/kixx/mod.js`, 'export const edited = true;\n');
        await add(project, 'doc-store');

        const lockfile = JSON.parse(text(project.memory, 'kixx.lock.json'));
        const recomputed = await createLockfile({ directory: PROJECT, fileSystem: project.memory });

        assertEqual(recorded, lockfile.files['kixx/mod.js']);
        assert(recorded !== recomputed.files['kixx/mod.js'], 'the file\'s digest is another now');
        assertEqual(recomputed.files['plugins/doc-store/plugin.json'], lockfile.files['plugins/doc-store/plugin.json']);
    });

    describe('a project that does not target Cloudflare', ({ before, it }) => {
        let project;
        let result;

        before(async () => {
            project = await makeProject({ [CONFIG]: null });
            result = await add(project, 'notes');
        });

        it('installs the plugins and writes no Cloudflare config', () => {
            assertEqual('installed,installed', result.plugins.map(({ action }) => action).join(','));
            assertFalsy(project.memory.files.has(CONFIG));
            assertEqual('[]', JSON.stringify(result.config));
            assertEqual(
                'node-registry.generated.js,routes.generated.js,example.env.secrets,kixx.lock.json',
                result.files.map(({ path }) => path).join(','),
            );
        });

        it('lists no Cloudflare step, and names the secrets for the environment\'s secrets file', () => {
            const printed = [ ...result.nextSteps, ...result.warnings ].join('\n');

            assertFalsy(printed.includes('kixx-dev cloudflare'), 'a provision step');
            assertFalsy(printed.includes('kixx-dev secrets'), 'a Worker secret step');
            assertFalsy(printed.includes('Durable Object'), 'a Durable Object note');

            assertEqual(
                'Give every environment a value for each secret the notes plugin requires, in its '
                + '.env.<environment>.secrets file:\n'
                + '    NOTES_API_KEY',
                result.nextSteps[0],
            );
            assertEqual(
                'Set the optional secrets the notes plugin declares, in the environments that use them, in '
                + '.env.<environment>.secrets:\n'
                + '    NOTES_WEBHOOK_KEY',
                result.nextSteps[1],
            );
            assertMatches('git add plugins/doc-store plugins/notes ', result.nextSteps[2]);
            assertMatches('kixx-dev admin migrations -e <environment> --run 2026-12-01-create-notes', result.nextSteps[3]);
            assertEqual(4, result.nextSteps.length);
        });

        it('still reports what the plugins declare on Cloudflare', () => {
            assertEqual(JSON.stringify([ { owner: 'doc-store', config: 'DOCUMENT_STORE' } ]), JSON.stringify(result.cloudflare.d1Databases));
        });
    });

    // CF-1: each environment has its own resources, but for a shared bucket.
    describe('a plugin with a map of R2 buckets', ({ before, it }) => {
        let project;
        let result;

        before(async () => {
            project = await makeProject();
            result = await add(project, 'albums');
        });

        it('names each bucket in every environment, and a shared one the same in each (PLUG-3, CF-1)', () => {
            assertEqual([
                'production ALBUMS.buckets.exports.bucketName my-site-exports',
                'production ALBUMS.buckets.media.bucketName my-site-media',
                'staging ALBUMS.buckets.exports.bucketName my-site-staging-exports',
                'staging ALBUMS.buckets.media.bucketName my-site-media',
            ].join('\n'), result.config.map(({ environment, path, value }) => `${ environment } ${ path } ${ value }`).join('\n'));
        });

        it('lists the map it declares, and a step to provision each environment', () => {
            assertEqual(
                JSON.stringify([ { owner: 'albums', configMap: 'ALBUMS.buckets', shared: [ 'media' ] } ]),
                JSON.stringify(result.cloudflare.r2Buckets),
            );
            assertEqual(
                'Create the Cloudflare resources the albums plugin declares, in each environment:\n'
                + '    kixx-dev cloudflare provision -e production\n'
                + '    kixx-dev cloudflare provision -e staging',
                result.nextSteps[0],
            );
        });

        // DATA-2: buckets are declared in config.
        it('names a bucket the developer added when it is run again, and nothing else', async () => {
            const before = text(project.memory, 'cloudflare-config.jsonc');
            const edited = before.replace(
                '"buckets": {',
                '"buckets": {\n                    // Monthly reports.\n                    "reports": { "bindingName": "REPORTS_BUCKET" },',
            );

            await project.memory.writeFile(CONFIG, edited);

            const again = await add(project, 'albums');

            assertEqual(JSON.stringify([ {
                file: 'cloudflare-config.jsonc',
                environment: 'production',
                path: 'ALBUMS.buckets.reports.bucketName',
                value: 'my-site-reports',
            } ]), JSON.stringify(again.config));
            assertEqual(
                edited.replace('"REPORTS_BUCKET" }', '"REPORTS_BUCKET", "bucketName": "my-site-reports" }'),
                text(project.memory, 'cloudflare-config.jsonc'),
            );
        });
    });

    it('writes a placeholder name for an environment that names no Worker, with a step and a note', async () => {
        const project = await makeProject({
            [CONFIG]: CLOUDFLARE_CONFIG.replace('"WORKER": { "name": "my-site-staging" }', '"WORKER": {}'),
        });

        const result = await add(project, 'doc-store');

        assertEqual(
            'replace-with-document-store-name',
            parseJsonc(text(project.memory, 'cloudflare-config.jsonc')).environments.staging.DOCUMENT_STORE.databaseName,
        );
        assertEqual(
            'Replace each placeholder name in cloudflare-config.jsonc with the name the resource has, or will have, on '
            + 'Cloudflare:\n'
            + '    environments.staging.DOCUMENT_STORE.databaseName',
            result.nextSteps[0],
        );
        assertMatches('The "staging" environment names no Worker', result.warnings[0]);
    });

    it('lists no provision step for a config file with no environments', async () => {
        const project = await makeProject({ [CONFIG]: '{\n    "name": "my-site",\n    "environments": {}\n}\n' });
        const result = await add(project, 'doc-store');

        assertEqual('unchanged', result.files.find(({ path }) => path === 'cloudflare-config.jsonc').action);
        assertFalsy(result.nextSteps.some((step) => step.includes('kixx-dev cloudflare')));
    });

    describe('refuses, and writes nothing,', ({ it }) => {

        it('a project with no lockfile', async () => {
            const project = await makeProject();

            project.memory.files.delete(LOCKFILE);

            const error = await refuse(project, 'doc-store');

            assertEqual('UsageError', error.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches(LOCKFILE, error.message);
            assertMatches('Restore it from git', error.message);
        });

        it('a lockfile that is not JSON, has another shape, or is of a later version', async () => {
            const lockfiles = [
                [ '{ broken', 'is not valid JSON' ],
                [ '{ "lockfileVersion": 1, "kixx": {}, "plugins": {}, "files": {} }', 'is not a version 1 lockfile' ],
                [ '{ "lockfileVersion": 2 }', 'written by a newer kixx-dev' ],
            ];

            for (const [ contents, expected ] of lockfiles) {
                // eslint-disable-next-line no-await-in-loop
                const project = await makeProject();

                project.memory.files.set(LOCKFILE, contents);

                // eslint-disable-next-line no-await-in-loop
                const error = await refuse(project, 'doc-store');

                assertEqual('UsageError', error.code);
                assertMatches(expected, error.message);
            }
        });

        // The payload's plugins were tested with the payload's core.
        it('a project whose Kixx is another version than the payload, with exit 28', async () => {
            const project = await makeProject();

            // The lockfile still records 7.1.0: what counts is kixx/plugin.json.
            project.memory.files.set(`${ PROJECT }/kixx/plugin.json`, '{ "name": "kixx", "version": "7.0.9" }\n');

            const error = await refuse(project, 'doc-store');
            const report = describeError(error);

            assertEqual('KixxVersionMismatchError', error.name);
            assertEqual('KixxVersionMismatch', report.code);
            assertEqual(28, report.exitCode);
            assertEqual(
                JSON.stringify({ plugin: 'doc-store', kixxDevVersion: '7.1.0', projectVersion: '7.0.9' }),
                JSON.stringify(error.data),
            );
            assertMatches('This kixx-dev is version 7.1.0, and the project\'s Kixx is version 7.0.9.', error.message);
            assertMatches('    npx kixx-dev@7.0.9 add doc-store\n', error.message);
            assertMatches('nothing was written', error.message);
        });

        it('a version mismatch before it looks for the plugin or reads the installation', async () => {
            const project = await makeProject();

            project.memory.files.set(`${ PROJECT }/kixx/plugin.json`, '{ "name": "kixx", "version": "7.0.9" }\n');

            const error = await refuse(project, 'no-such-plugin');

            assertEqual('KixxVersionMismatch', error.code);
            assertFalsy(project.events.includes('read installation'));
        });

        it('a plugin the payload lacks, naming the ones it carries, before it reads the installation', async () => {
            const project = await makeProject();
            const error = await refuse(project, 'job-queue');

            assertEqual('UsageError', error.code);
            assertEqual(2, describeError(error).exitCode);
            assertEqual(
                'This kixx-dev has no plugin named "job-queue". It carries: albums, broken, comments, doc-store, notes, orphan.',
                error.message,
            );
            assertFalsy(project.events.includes('read installation'));
        });

        it('a name that is a path, as a plugin the payload lacks', async () => {
            const project = await makeProject();
            const error = await refuse(project, '../kixx');

            assertMatches('has no plugin named "../kixx"', error.message);
        });

        it('a dependency that is in neither the payload nor the project', async () => {
            const project = await makeProject();
            const error = await refuse(project, 'orphan');

            assertEqual('UsageError', error.code);
            assertMatches('The "orphan" plugin depends on "nowhere"', error.message);
        });

        it('a dependency the project lacks, though another payload plugin needs it there', async () => {
            const project = await makeProject();
            const error = await refuse(project, 'comments');

            assertEqual('UsageError', error.code);
            assertMatches('The "comments" plugin depends on "blog"', error.message);
        });

        it('a project that is already invalid, with the project\'s own error', async () => {
            const project = await makeProject();

            project.memory.files.set(`${ PROJECT }/plugins/blog/plugin.json`, '{ "name": "blog", "version": "1.0.0", "typo": true }\n');

            const error = await refuse(project, 'doc-store');
            const report = describeError(error);

            assertEqual('ValidationError', error.name);
            assertEqual('ValidationError', report.code);
            assertEqual(2, report.exitCode);
            assertEqual('Invalid plugin manifest plugins/blog/plugin.json: "typo" is not a manifest key', error.message);
        });

        // An interrupted install, a hand copy, or the developer's own plugin
        // of that name: nothing in it is compared, completed, or replaced.
        it('a plugin whose directory exists, and which the lockfile doesn\'t record, whatever it holds', async () => {
            const directories = [
                { 'plugins/doc-store/plugin.json': PAYLOAD_FILES['/payload/plugins/doc-store/plugin.json'] },
                { 'plugins/doc-store/lib/store.js': 'export const store = true;\n' },
                { 'plugins/doc-store/notes.txt': 'mine\n' },
            ];

            for (const files of directories) {
                // eslint-disable-next-line no-await-in-loop
                const project = await makeProject();

                for (const [ name, contents ] of Object.entries(files)) {
                    project.memory.files.set(`${ PROJECT }/${ name }`, contents);
                }

                // eslint-disable-next-line no-await-in-loop
                const error = await refuse(project, 'doc-store');

                assertEqual('UsageError', error.code);
                assertEqual(2, describeError(error).exitCode);
                assertMatches(`${ PROJECT }/plugins/doc-store exists`, error.message);
                assertMatches('Delete the directory, or move it away, and run the command again.', error.message);
            }
        });

        it('a plugin whose directory exists and is empty', async () => {
            const project = await makeProject();

            await project.memory.makeDirectory(`${ PROJECT }/plugins/doc-store`);

            const error = await refuse(project, 'doc-store');

            assertMatches(`${ PROJECT }/plugins/doc-store exists`, error.message);
        });

        it('a plugin the lockfile records whose directory holds no manifest', async () => {
            const project = await makeProject();

            await add(project, 'doc-store');
            project.memory.files.delete(`${ PROJECT }/plugins/doc-store/plugin.json`);
            project.events.length = 0;

            const error = await refuse(project, 'doc-store');

            assertEqual('UsageError', error.code);
            assertMatches(`${ PROJECT }/plugins/doc-store exists`, error.message);
        });

        it('a plugin whose dependency\'s directory exists, naming that directory', async () => {
            const project = await makeProject({ [`${ PROJECT }/plugins/doc-store/notes.txt`]: 'mine\n' });
            const error = await refuse(project, 'notes');

            assertMatches(`${ PROJECT }/plugins/doc-store exists`, error.message);
            assertMatches('the "doc-store" plugin', error.message);
        });

        // A project scaffolded from an older Kixx of the same version: its
        // validator doesn't know a key the plugin's manifest holds.
        it('a plugin the project\'s validator rejects, with its problems and exit 29', async () => {
            const project = await makeProject();
            const error = await refuse(project, 'broken');
            const report = describeError(error);

            assertEqual('PluginNotInstallableError', error.name);
            assertEqual('PluginNotInstallable', report.code);
            assertEqual(29, report.exitCode);
            assertEqual(JSON.stringify({
                plugin: 'broken',
                plugins: [ 'broken' ],
                kixxVersion: '7.1.0',
                problems: [ { message: '"futureKey" is not a manifest key', source: 'futureKey' } ],
            }), JSON.stringify(error.data));
            assertEqual(
                'This project\'s Kixx (version 7.1.0) can\'t take the "broken" plugin, so nothing was written. Its own '
                + 'check of the installation with the plugin added found:\n\n'
                + 'Invalid plugin manifest plugins/broken/plugin.json:\n'
                + '  - "futureKey" is not a manifest key\n',
                error.message,
            );
            assertEqual('ValidationError', error.cause.name);
        });

        it('an installation the project\'s resolver rejects, one problem to a line', async () => {
            const project = await makeProject();

            // A conflict only the resolver sees, once both manifests are in
            // the installation.
            const tooling = {
                ...project.tooling,
                tooling: {
                    ...project.tooling.tooling,
                    async readInstallation(args) {
                        const installation = await project.tooling.tooling.readInstallation(args);

                        if (installation.entries.some(({ name }) => name === 'notes')) {
                            const error = new Error('Invalid plugin installation: service "Notes" is provided by a and b; secret "X" is declared by a and b');
                            error.name = 'ValidationError';
                            error.errors = [
                                { message: 'service "Notes" is provided by a and b', source: '' },
                                { message: 'secret "X" is declared by a and b', source: '' },
                            ];
                            throw error;
                        }

                        return installation;
                    },
                },
            };

            const error = await refuse({ ...project, tooling }, 'notes');

            assertEqual('PluginNotInstallable', error.code);
            assertEqual('doc-store,notes', error.data.plugins.join(','));
            // As the project gave them: its resolver's problems have no source.
            assertEqual(JSON.stringify([
                { message: 'service "Notes" is provided by a and b', source: '' },
                { message: 'secret "X" is declared by a and b', source: '' },
            ]), JSON.stringify(error.data.problems));
            assertMatches(
                'Invalid plugin installation:\n  - service "Notes" is provided by a and b\n  - secret "X" is declared by a and b\n',
                error.message,
            );
        });

        it('an installation the project\'s tooling can\'t read, with the one problem it names', async () => {
            const project = await makeProject();

            const tooling = {
                ...project.tooling,
                tooling: {
                    ...project.tooling.tooling,
                    async renderProjectFiles() {
                        const error = new Error('Invalid JSON in plugins/doc-store/plugin.json: unexpected token');
                        error.name = 'OperationalError';
                        throw error;
                    },
                },
            };

            const error = await refuse({ ...project, tooling }, 'doc-store');

            assertEqual('PluginNotInstallable', error.code);
            assertEqual(
                JSON.stringify([ { message: 'Invalid JSON in plugins/doc-store/plugin.json: unexpected token', source: null } ]),
                JSON.stringify(error.data.problems),
            );
            assertMatches('found:\n\nInvalid JSON in plugins/doc-store/plugin.json: unexpected token\n', error.message);
        });

        it('a defect in the project\'s tooling, which it rethrows as it is', async () => {
            const project = await makeProject();
            const defect = new TypeError('renderRegistryFiles is not a function');

            const tooling = {
                ...project.tooling,
                tooling: {
                    ...project.tooling.tooling,
                    async renderProjectFiles() {
                        throw defect;
                    },
                },
            };

            const error = await refuse({ ...project, tooling }, 'doc-store');

            assert(error === defect, 'the same error');
            assertEqual(1, describeError(error).exitCode);
        });

        it('a Cloudflare config it can\'t parse', async () => {
            const project = await makeProject({ [CONFIG]: '{ "environments": {\n' });
            const error = await refuse(project, 'doc-store');

            assertEqual('UsageError', error.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches(`Unable to parse JSONC in ${ CONFIG }`, error.message);
            assertMatches('Nothing was written.', error.message);
        });

        it('a Cloudflare config it can\'t edit safely, with the members to set by hand', async () => {
            const project = await makeProject({
                [CONFIG]: CLOUDFLARE_CONFIG.replace('"WORKER": { "name": "my-site-staging" }', '"WORKER": { "name": "my-site-staging" },\n            "DOCUMENT_STORE": "d1"'),
            });

            const error = await refuse(project, 'doc-store');

            assertEqual('UsageError', error.code);
            assertMatches('environments.staging.DOCUMENT_STORE is not an object', error.message);
            assertMatches('Nothing was written.', error.message);
            assertMatches('    environments.production.DOCUMENT_STORE.databaseName: "my-site-document-store"', error.message);
        });
    });

    // The lockfile's own record of core's version is not what is checked: a
    // developer may vendor core by hand.
    it('installs when the lockfile records another Kixx version than kixx/plugin.json holds', async () => {
        const project = await makeProject();
        const lockfile = JSON.parse(text(project.memory, 'kixx.lock.json'));

        await project.memory.writeFile(LOCKFILE, serializeLockfile({ ...lockfile, kixx: { version: '7.0.0' } }));

        const result = await add(project, 'doc-store');

        assertEqual('installed', result.plugins[0].action);
        assertEqual('7.1.0', result.kixxVersion);
        assertEqual('7.0.0', JSON.parse(text(project.memory, 'kixx.lock.json')).kixx.version);
    });

    it('rethrows the project\'s own error when nothing is to be installed', async () => {
        const project = await makeProject();

        await add(project, 'doc-store');

        const projectError = new Error('Invalid plugin installation: something else');
        projectError.name = 'ValidationError';

        const tooling = {
            ...project.tooling,
            tooling: {
                ...project.tooling.tooling,
                async renderProjectFiles() {
                    throw projectError;
                },
            },
        };

        let error = null;

        try {
            await add({ ...project, tooling }, 'doc-store');
        } catch (caught) {
            error = caught;
        }

        assert(error === projectError, 'the project\'s error, not a refusal of the plugin');
    });
});
