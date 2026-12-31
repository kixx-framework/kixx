import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { describeError } from '../../../lib/exit-codes.js';
import { createLockfile, serializeLockfile } from '../../../lib/lockfile/lockfile.js';
import { FINGERPRINT_NOTE } from '../../../lib/next-steps.js';
import { createDirectoryPayload } from '../../../lib/payload/directory-payload.js';
import { addPlugin } from '../../../lib/plugins/add-plugin.js';
import { removePlugin } from '../../../lib/plugins/remove-plugin.js';
import UsageError from '../../../lib/usage-error.js';
import createFakeInstallationTooling from '../../helpers/fake-installation-tooling.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


const PROJECT = '/work/my-site';
const LOCKFILE = `${ PROJECT }/kixx.lock.json`;
const CLOUDFLARE_CONFIG = `${ PROJECT }/cloudflare-config.jsonc`;
const NODE_CONFIG = `${ PROJECT }/node-config.jsonc`;

const ICON = Uint8Array.from([ 137, 80, 78, 71, 0, 255 ]);

// Values that must never reach the result: remove reports names, never
// what a config section or a secrets file holds.
const SECRET_VALUE = 'secret-value-not-to-report';
const CONFIG_VALUE = 'config-value-not-to-report';

const DOC_STORE_MANIFEST = {
    name: 'doc-store',
    version: '7.1.0',
    config: {
        keys: [ 'DOCUMENT_STORE' ],
        defaults: {
            node: { DOCUMENT_STORE: { path: 'data/document-store.sqlite' } },
            cloudflare: { DOCUMENT_STORE: { bindingName: 'DOCUMENT_STORE' } },
        },
    },
    cloudflare: { d1Databases: [ { config: 'DOCUMENT_STORE' } ] },
};

// Everything a plugin can leave behind: a config section in both config
// files, a default for every target and one for Node.js, a KV namespace at
// a nested config path, a Durable Object class, and two secrets. It has a
// config key with no default and no section, which nothing reports.
const NOTES_MANIFEST = {
    name: 'notes',
    version: '7.2.0',
    dependencies: [ 'doc-store' ],
    config: {
        keys: [ 'NOTES', 'NOTES_FEED' ],
        defaults: {
            all: { NOTES: { pageSize: 20 } },
            node: { NOTES: { path: 'data/notes' } },
            cloudflare: { NOTES: { kvNamespace: { bindingName: 'NOTES_KV' } } },
        },
    },
    cloudflare: {
        kvNamespaces: [ { config: 'NOTES.kvNamespace' } ],
        durableObjects: [ { className: 'NotesCounter', module: './lib/counter.js', config: 'NOTES.durableObject' } ],
    },
    secrets: [
        { name: 'NOTES_API_KEY', description: 'Calls the notes API.', required: true },
        { name: 'NOTES_WEBHOOK_KEY', description: 'Signs webhooks.', required: false },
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
    '/payload/plugins/albums/plugin.json': `${ JSON.stringify(ALBUMS_MANIFEST) }\n`,
    '/payload/kixx/plugin.json': '{ "name": "kixx", "version": "7.1.0" }\n',
    '/payload/kixx/mod.js': 'export {};\n',
    '/payload/plugins/doc-store/plugin.json': `${ JSON.stringify(DOC_STORE_MANIFEST, null, 4) }\n`,
    '/payload/plugins/doc-store/lib/store.js': 'export const store = true;\n',
    '/payload/plugins/notes/plugin.json': `${ JSON.stringify(NOTES_MANIFEST, null, 4) }\n`,
    '/payload/plugins/notes/lib/notes.js': 'export const notes = true;\n',
    '/payload/plugins/notes/static-assets/icon.png': ICON,
};

// As `kixx-dev new` leaves it, with a second environment.
const CLOUDFLARE_CONFIG_TEXT = [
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

// After the plugins were added and production was provisioned: production
// records both ids, staging has a placeholder for the namespace and a
// database with no id, and preview was made by hand with no section of
// either plugin. A section at the top level is part of no environment.
const PROVISIONED_CLOUDFLARE_CONFIG_TEXT = [
    '{',
    '    "name": "my-site",',
    '    "NOTES": { "kvNamespace": { "namespaceName": "top-level-notes", "namespaceId": "top-level-id" } },',
    '    "environments": {',
    '        "production": {',
    '            "WORKER": { "name": "my-site" },',
    '            "NOTES": { "kvNamespace": { "namespaceName": "my-site-notes-kv-namespace", "namespaceId": "kv-id-production" } },',
    '            "DOCUMENT_STORE": { "databaseName": "my-site-document-store", "databaseId": "d1-id-production" }',
    '        },',
    '        "staging": {',
    '            "WORKER": { "name": "my-site-staging" },',
    '            "NOTES": { "kvNamespace": { "namespaceName": "replace-with-notes-kv-namespace-name" } },',
    '            "DOCUMENT_STORE": { "databaseName": "my-site-staging-document-store" }',
    '        },',
    '        "preview": {',
    '            "WORKER": { "name": "my-site-preview" }',
    '        }',
    '    }',
    '}',
    '',
].join('\n');

const NODE_CONFIG_TEXT = [
    '{',
    '    "name": "my-site",',
    '    "environments": {',
    '        "development": {',
    '            "LOGGER": { "level": "DEBUG" }',
    '        },',
    '        "production": {',
    `            "NOTES": { "path": "/var/notes", "apiToken": "${ CONFIG_VALUE }" }`,
    '        }',
    '    }',
    '}',
    '',
].join('\n');

const PROJECT_FILES = {
    [`${ PROJECT }/kixx/plugin.json`]: '{ "name": "kixx", "version": "7.1.0" }\n',
    [`${ PROJECT }/kixx/mod.js`]: 'export {};\n',
    [`${ PROJECT }/app/app.js`]: 'export {};\n',
    [`${ PROJECT }/.env.production.secrets`]: `NOTES_API_KEY=${ SECRET_VALUE }\n`,
    [NODE_CONFIG]: NODE_CONFIG_TEXT,
    [CLOUDFLARE_CONFIG]: CLOUDFLARE_CONFIG_TEXT,
};

// A plugin of the developer's own, which kixx-dev did not install.
const BLOG_FILES = {
    [`${ PROJECT }/plugins/blog/plugin.json`]: '{ "name": "blog", "version": "0.3.0", "dependencies": [ "doc-store" ] }\n',
    [`${ PROJECT }/plugins/blog/lib/blog.js`]: 'export const blog = true;\n',
};

const STORED_DATA_NOTE = 'Only the plugin\'s code was removed. What it stored is untouched: its files under the app\'s data '
    + 'directory on Node.js and Deno, and its Cloudflare resources. Delete them yourself when you no longer need the data.';

// The commands that are not built: nothing a result holds may send the
// user to one.
const PLACEHOLDER_NAMES = [ 'upgrade', 'agents sync', 'local seed', 'local publish', 'admin invite', 'admin reset', 'admin jobs' ];

// The memory file system, with each read of a file, each write, and each
// deletion named in `events`, in order. A project file is named by its path
// in the project.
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
        async remove(filepath) {
            events.push(`remove ${ describePath(filepath) }`);
            await memory.remove(filepath);
        },
    };
}

// A project as `kixx-dev new` leaves one, then as `kixx-dev add` leaves it
// for each plugin of `install`. `files` is what the developer did after
// that: it replaces or adds files, and a null deletes one. `regenerate`
// then writes the generated files again, as `kixx-dev generate` does.
async function makeProject(options) {
    const { install = [], files = {}, regenerate = false, cloudflare = true } = options ?? {};
    const contents = { ...PAYLOAD_FILES, ...PROJECT_FILES };

    if (!cloudflare) {
        delete contents[CLOUDFLARE_CONFIG];
    }

    const memory = createMemoryFileSystem(contents);
    const events = [];
    const fileSystem = recordFileSystem(memory, events);
    const tooling = createFakeInstallationTooling(fileSystem, { events });
    const projectFileSystem = tooling.createProjectFileSystem(PROJECT);

    await tooling.tooling.writeProjectFiles({ fileSystem: projectFileSystem });
    await memory.writeFile(LOCKFILE, serializeLockfile(await createLockfile({ directory: PROJECT, fileSystem: memory })));

    const scaffolded = new Map(memory.files);

    const payload = await createDirectoryPayload({
        fileSystem: memory,
        roots: { kixx: '/payload/kixx', plugins: '/payload/plugins' },
    });

    for (const plugin of install) {
        // eslint-disable-next-line no-await-in-loop
        await addPlugin({ projectDirectory: PROJECT, plugin, payload, tooling, fileSystem });
    }

    for (const [ filepath, value ] of Object.entries(files)) {
        if (value === null) {
            memory.files.delete(filepath);
        } else {
            memory.files.set(filepath, value);
        }
    }

    if (regenerate) {
        await tooling.tooling.writeProjectFiles({ fileSystem: projectFileSystem });
    }

    // Only what removePlugin() does is recorded.
    events.length = 0;

    return { memory, fileSystem, events, tooling, scaffolded };
}

async function remove(project, plugin, options) {
    const { fileSystem, tooling } = project;

    return await removePlugin({ projectDirectory: PROJECT, plugin, tooling, fileSystem, ...options });
}

// Every file's path and bytes.
function snapshot(files) {
    return JSON.stringify([ ...files ].sort(([ a ], [ b ]) => (a < b ? -1 : 1)).map(([ filepath, value ]) => {
        return [ filepath, typeof value === 'string' ? value : [ ...value ] ];
    }));
}

// Runs a removal that must refuse, and checks what every refusal promises:
// the project is byte for byte what it was.
async function refuse(project, plugin, options) {
    const before = snapshot(project.memory.files);
    let error = null;

    try {
        await remove(project, plugin, options);
    } catch (caught) {
        error = caught;
    }

    assert(error, 'expected a refusal');
    assertEqual(before, snapshot(project.memory.files), 'the file system is what it was');
    assertEqual('', changes(project.events).join(','));

    return error;
}

function text(memory, projectPath) {
    const value = memory.files.get(`${ PROJECT }/${ projectPath }`);
    return typeof value === 'string' ? value : new TextDecoder().decode(value);
}

// The project's files under plugins/, by their path in the project.
function listPluginFiles(memory) {
    return [ ...memory.files.keys() ]
        .filter((name) => name.startsWith(`${ PROJECT }/plugins/`))
        .map((name) => name.slice(PROJECT.length + 1))
        .sort();
}

// The writes and the deletions, in order.
function changes(events) {
    return events.filter((event) => event.startsWith('write ') || event.startsWith('remove '));
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


// PLUG-4: `kixx-dev remove <plugin>` reverses `add`, and refuses while
// another installed plugin depends on the plugin.
describe('removePlugin', ({ describe, it }) => {

    it('names the environments that already list deleted classes on their own, and none that lists the class (CF-2)', async () => {
        const configText = JSON.stringify({
            environments: {
                production: { WORKER: { name: 'my-site', deletedDurableObjects: [ 'OldCounter' ] } },
                staging: { WORKER: { name: 'my-site-staging' } },
                preview: { WORKER: { name: 'my-site-preview', deletedDurableObjects: [ 'NotesCounter' ] } },
            },
        });
        const project = await makeProject({ install: [ 'notes' ], files: { [CLOUDFLARE_CONFIG]: configText } });
        const [ , withoutList, withList, ...others ] = (await remove(project, 'notes')).nextSteps;

        assertMatches('(yours: staging)', withoutList);
        assertEqual('    "deletedDurableObjects": [ "NotesCounter" ]', withoutList.split('\n')[1]);
        assertMatches('If the production environment was deployed with the plugin, add to the "deletedDurableObjects" list', withList);
        assertMatches('permanently deletes the Durable Object class NotesCounter, and everything', withList);
        assertEqual('    "NotesCounter"', withList.split('\n')[1]);
        assertEqual(0, others.length);
        assertEqual(configText, text(project.memory, 'cloudflare-config.jsonc'));
    });

    describe('a plugin that leaves something of every kind, in a project that targets Cloudflare', ({ before, it }) => {
        let project;
        let result;

        before(async () => {
            project = await makeProject({
                install: [ 'notes' ],
                files: {
                    [CLOUDFLARE_CONFIG]: PROVISIONED_CLOUDFLARE_CONFIG_TEXT,
                    // Dotfiles are not the plugin's, at any depth.
                    [`${ PROJECT }/plugins/notes/.DS_Store`]: 'finder',
                    [`${ PROJECT }/plugins/notes/lib/.cache/index`]: 'cache',
                },
            });

            result = await remove(project, 'notes');
        });

        it('reports the plugin, the version the lockfile recorded, and how many files it deleted', () => {
            assertEqual('notes', result.plugin);
            assertEqual('7.2.0', result.version);
            assertEqual(false, result.forced);

            // Its three files, and the two dotfiles.
            assertEqual(5, result.removedFiles);
        });

        it('deletes the plugin\'s directory, dotfiles too, and no other plugin (PLUG-4)', () => {
            assertEqual(
                'plugins/doc-store/lib/store.js,plugins/doc-store/plugin.json',
                listPluginFiles(project.memory).join(','),
            );
        });

        it('deletes the directory, then writes the generated files, then the lockfile', () => {
            assertEqual([
                'remove plugins/notes',
                'write node-registry.generated.js',
                'write routes.generated.js',
                'write example.env.secrets',
                'write kixx.lock.json',
            ].join('\n'), changes(project.events).join('\n'));
        });

        it('reads the lockfile, the installation without the plugin, and both config files before it deletes anything', () => {
            const { events } = project;
            const deletion = events.indexOf('remove plugins/notes');

            assert(deletion > events.indexOf('read kixx.lock.json'), 'the lockfile is read first');
            assert(deletion > events.indexOf('render'), 'the installation without the plugin is rendered first');
            assert(deletion > events.indexOf('read node-config.jsonc'), 'the Node.js config is read first');
            assert(deletion > events.indexOf('read cloudflare-config.jsonc'), 'the Cloudflare config is read first');
            assert(deletion < events.indexOf('generate'), 'the generated files are written after it');
        });

        // PLUG-5: the entry points import the generated files, so nothing
        // else is edited to take a plugin out.
        it('regenerates with the project\'s own generator, and reports each generated file (PLUG-5)', () => {
            assertEqual('// registry: kixx, doc-store\n', text(project.memory, 'node-registry.generated.js'));
            assertEqual('// routes: kixx, doc-store\n', text(project.memory, 'routes.generated.js'));
            assertEqual('', text(project.memory, 'example.env.secrets'));
            assertEqual(1, project.events.filter((event) => event === 'generate').length);

            assertEqual(JSON.stringify([
                { path: 'node-registry.generated.js', action: 'updated' },
                { path: 'routes.generated.js', action: 'updated' },
                { path: 'example.env.secrets', action: 'updated' },
                { path: 'kixx.lock.json', action: 'updated' },
            ]), JSON.stringify(result.files));
        });

        it('drops the plugin from a lockfile that equals one recomputed over the project', async () => {
            const lockfileText = text(project.memory, 'kixx.lock.json');

            assertEqual(serializeLockfile(await createLockfile({ directory: PROJECT, fileSystem: project.memory })), lockfileText);
            assertEqual(JSON.stringify({ 'doc-store': { version: '7.1.0' } }), JSON.stringify(JSON.parse(lockfileText).plugins));
        });

        it('edits no config file, and leaves the secrets file as it is', () => {
            assertEqual(PROVISIONED_CLOUDFLARE_CONFIG_TEXT, text(project.memory, 'cloudflare-config.jsonc'));
            assertEqual(NODE_CONFIG_TEXT, text(project.memory, 'node-config.jsonc'));
            assertEqual(`NOTES_API_KEY=${ SECRET_VALUE }\n`, text(project.memory, '.env.production.secrets'));
        });

        it('lists each config section an environment of a config file still holds, and never a top-level one', () => {
            assertEqual(JSON.stringify([
                { file: 'node-config.jsonc', environment: 'production', key: 'NOTES' },
                { file: 'cloudflare-config.jsonc', environment: 'production', key: 'NOTES' },
                { file: 'cloudflare-config.jsonc', environment: 'staging', key: 'NOTES' },
            ]), JSON.stringify(result.remains.config));
        });

        it('lists its KV namespace in each environment, with the name and id recorded there', () => {
            assertEqual(JSON.stringify([
                { config: 'NOTES.kvNamespace', environment: 'production', namespaceName: 'my-site-notes-kv-namespace', namespaceId: 'kv-id-production' },
                // A placeholder records nothing.
                { config: 'NOTES.kvNamespace', environment: 'staging', namespaceName: null, namespaceId: null },
                { config: 'NOTES.kvNamespace', environment: 'preview', namespaceName: null, namespaceId: null },
            ]), JSON.stringify(result.remains.cloudflare.kvNamespaces));

            assertEqual('[]', JSON.stringify(result.remains.cloudflare.d1Databases));
        });

        it('lists its Durable Object class, its secrets by name, and its defaults on Node.js', () => {
            assertEqual(
                JSON.stringify([ { className: 'NotesCounter', config: 'NOTES.durableObject' } ]),
                JSON.stringify(result.remains.cloudflare.durableObjects),
            );
            assertEqual('NOTES_API_KEY,NOTES_WEBHOOK_KEY', result.remains.secrets.join(','));

            // The default for every target, under the one for Node.js. A
            // key with no default has none to list.
            assertEqual(
                JSON.stringify([ { key: 'NOTES', value: { pageSize: 20, path: 'data/notes' } } ]),
                JSON.stringify(result.remains.nodeDefaults),
            );
        });

        it('lists the next steps: the commit, which also works when the plugin was never committed, and the entry that retires the class', () => {
            assertEqual(JSON.stringify([
                'Commit the changes:\n'
                + '    git rm -r -q --cached --ignore-unmatch plugins/notes\n'
                + '    git add node-registry.generated.js routes.generated.js example.env.secrets kixx.lock.json\n'
                + '    git commit -m "Remove the notes plugin"',
                'For each environment that was deployed with the plugin (yours: production, staging, and preview), add this '
                + 'member to its "WORKER" block in cloudflare-config.jsonc, and commit. The next deploy there then '
                + 'permanently deletes the Durable Object class NotesCounter, and everything it stored:\n'
                + '    "deletedDurableObjects": [ "NotesCounter" ]',
            ]), JSON.stringify(result.nextSteps));
        });

        it('notes what stays, what breaks, the class Cloudflare won\'t drop, and the new code fingerprint', () => {
            assertEqual(JSON.stringify([
                STORED_DATA_NOTE,
                'The plugin\'s secrets stay where you set them: in each .env.<environment>.secrets file, and on each '
                + 'environment\'s Worker. Remove them there when nothing else uses them.',
                'App code that imports from plugins/notes/, and a migration in app/app.json that uses it, fails until you change it.',
                'The plugin declared the Durable Object class NotesCounter. Cloudflare refuses an upload that drops a class '
                + 'it has storage for, so "kixx-dev deploy" stops with Cloudflare\'s error 100402 for an environment that was '
                + 'deployed with the plugin, until its config marks the class deleted. An environment that never had the '
                + 'plugin needs no entry.',
                FINGERPRINT_NOTE,
            ]), JSON.stringify(result.warnings));
        });

        it('holds no secret value and no config value', () => {
            const serialized = JSON.stringify(result);

            assertFalsy(serialized.includes(SECRET_VALUE), 'a secret value');
            assertFalsy(serialized.includes(CONFIG_VALUE), 'a config value');
            assertFalsy(project.events.some((event) => event.includes('.env.production.secrets')), 'it read a secrets file');

            // Serializable as it is, for the --json envelope.
            assertEqual(serialized, JSON.stringify(JSON.parse(serialized)));
        });

        it('names no placeholder command', () => {
            const printed = [ ...result.nextSteps, ...result.warnings ].join('\n');

            for (const name of PLACEHOLDER_NAMES) {
                assertFalsy(printed.includes(`kixx-dev ${ name }`), `it names kixx-dev ${ name }`);
            }

            assertFalsy(/\bupgrade\b/i.test(printed), 'it names upgrade');
        });

        it('then removes the plugin it depended on, and lists that plugin\'s D1 database in each environment', async () => {
            const second = await remove(project, 'doc-store');

            assertEqual('7.1.0', second.version);
            assertEqual(2, second.removedFiles);
            assertEqual('', listPluginFiles(project.memory).join(','));

            assertEqual(JSON.stringify({
                config: [
                    { file: 'cloudflare-config.jsonc', environment: 'production', key: 'DOCUMENT_STORE' },
                    { file: 'cloudflare-config.jsonc', environment: 'staging', key: 'DOCUMENT_STORE' },
                ],
                cloudflare: {
                    kvNamespaces: [],
                    d1Databases: [
                        { config: 'DOCUMENT_STORE', environment: 'production', databaseName: 'my-site-document-store', databaseId: 'd1-id-production' },
                        { config: 'DOCUMENT_STORE', environment: 'staging', databaseName: 'my-site-staging-document-store', databaseId: null },
                        { config: 'DOCUMENT_STORE', environment: 'preview', databaseName: null, databaseId: null },
                    ],
                    r2Buckets: [],
                    durableObjects: [],
                },
                secrets: [],
                nodeDefaults: [ { key: 'DOCUMENT_STORE', value: { path: 'data/document-store.sqlite' } } ],
            }), JSON.stringify(second.remains));

            // No secret and no class: neither has a note.
            assertEqual(JSON.stringify([
                STORED_DATA_NOTE,
                'App code that imports from plugins/doc-store/, and a migration in app/app.json that uses it, fails until you change it.',
                FINGERPRINT_NOTE,
            ]), JSON.stringify(second.warnings));

            assertEqual('{}', JSON.stringify(JSON.parse(text(project.memory, 'kixx.lock.json')).plugins));
        });
    });

    // PLUG-4: what `add` wrote, `remove` takes back.
    describe('a plugin with a map of R2 buckets', ({ before, it }) => {
        const ENVIRONMENTS = {
            production: {
                WORKER: { name: 'my-site' },
                ALBUMS: {
                    buckets: {
                        media: { bucketName: 'my-site-media' },
                        exports: { bucketName: 'my-site-exports' },
                        reports: { bindingName: 'REPORTS_BUCKET', bucketName: 'team-reports' },
                    },
                },
            },
            staging: {
                WORKER: { name: 'my-site-staging' },
                ALBUMS: { buckets: { exports: { bucketName: 'replace-with-exports-name' }, media: { bucketName: 'my-site-media' } } },
            },
        };

        let project;
        let result;

        before(async () => {
            project = await makeProject({
                install: [ 'albums' ],
                files: { [CLOUDFLARE_CONFIG]: JSON.stringify({ name: 'my-site', environments: ENVIRONMENTS }) },
            });
            result = await remove(project, 'albums');
        });

        it('lists each bucket of each environment, and which one is shared (PLUG-4)', () => {
            assertEqual(JSON.stringify([
                { config: 'ALBUMS.buckets.exports', environment: 'production', bucketName: 'my-site-exports', shared: false },
                { config: 'ALBUMS.buckets.media', environment: 'production', bucketName: 'my-site-media', shared: true },
                { config: 'ALBUMS.buckets.reports', environment: 'production', bucketName: 'team-reports', shared: false },
                // A placeholder records nothing.
                { config: 'ALBUMS.buckets.exports', environment: 'staging', bucketName: null, shared: false },
                { config: 'ALBUMS.buckets.media', environment: 'staging', bucketName: 'my-site-media', shared: true },
            ]), JSON.stringify(result.remains.cloudflare.r2Buckets));
        });

        it('notes that no bucket is deleted, and that every environment uses the shared one', () => {
            assertEqual(
                'kixx-dev never deletes an R2 bucket, or anything in one. Every environment uses the shared bucket my-site-media.',
                result.warnings[1],
            );
        });

        it('leaves the names in the file', () => {
            assertEqual(JSON.stringify(ENVIRONMENTS), JSON.stringify(JSON.parse(text(project.memory, 'cloudflare-config.jsonc')).environments));
        });
    });

    it('leaves the project as it was before the plugins were added, but for the resource names add wrote (PLUG-4)', async () => {
        const project = await makeProject({ install: [ 'notes' ] });

        await remove(project, 'notes');
        await remove(project, 'doc-store');

        const names = [ ...new Set([ ...project.scaffolded.keys(), ...project.memory.files.keys() ]) ].sort();
        const read = (files, name) => (files.has(name) ? snapshot([ [ name, files.get(name) ] ]) : null);

        // A file only one of them has, or other bytes.
        const differing = names.filter((name) => read(project.scaffolded, name) !== read(project.memory.files, name));

        assertEqual(CLOUDFLARE_CONFIG, differing.join(','));
        assertMatches('"databaseName": "my-site-document-store"', text(project.memory, 'cloudflare-config.jsonc'));
    });

    it('deletes the plugins directory when the removal leaves it empty, and not while a plugin is in it', async () => {
        const project = await makeProject({ install: [ 'notes' ] });
        const pluginsDirectory = `${ PROJECT }/plugins`;

        // In the memory file system a directory with no file exists only
        // when it was made.
        await project.memory.makeDirectory(pluginsDirectory);

        await remove(project, 'notes');

        assertEqual('remove plugins/notes', changes(project.events).filter((event) => event.startsWith('remove ')).join(','));
        assert((await project.memory.stat(pluginsDirectory)).isDirectory(), 'the directory is there');

        project.events.length = 0;
        await remove(project, 'doc-store');

        assertEqual(
            'remove plugins/doc-store,remove plugins',
            changes(project.events).filter((event) => event.startsWith('remove ')).join(','),
        );
        assertEqual('ENOENT', (await catchAsyncError(() => project.memory.stat(pluginsDirectory))).code);
    });

    it('leaves the stale digest of an edited core file as it is', async () => {
        const project = await makeProject({ install: [ 'doc-store' ] });
        const recorded = JSON.parse(text(project.memory, 'kixx.lock.json')).files['kixx/mod.js'];

        // The developer edits a vendored file after the lockfile is written.
        project.memory.files.set(`${ PROJECT }/kixx/mod.js`, 'export const edited = true;\n');

        await remove(project, 'doc-store');

        const lockfile = JSON.parse(text(project.memory, 'kixx.lock.json'));
        const recomputed = await createLockfile({ directory: PROJECT, fileSystem: project.memory });

        assertEqual(recorded, lockfile.files['kixx/mod.js']);
        assert(recorded !== recomputed.files['kixx/mod.js'], 'the file\'s digest is another now');
    });

    describe('with force', ({ it }) => {
        it('deletes a plugin whose files were changed, added, and deleted', async () => {
            const project = await makeProject({
                install: [ 'notes' ],
                files: {
                    [`${ PROJECT }/plugins/notes/lib/notes.js`]: 'export const notes = "edited";\n',
                    [`${ PROJECT }/plugins/notes/lib/extra.js`]: 'export const extra = true;\n',
                    [`${ PROJECT }/plugins/notes/static-assets/icon.png`]: null,
                },
            });

            const result = await remove(project, 'notes', { force: true });

            assertEqual(true, result.forced);

            // What was on disk: the manifest, the edited file, and the added one.
            assertEqual(3, result.removedFiles);
            assertEqual('plugins/doc-store/lib/store.js,plugins/doc-store/plugin.json', listPluginFiles(project.memory).join(','));
            assertEqual(JSON.stringify({ 'doc-store': { version: '7.1.0' } }), JSON.stringify(JSON.parse(text(project.memory, 'kixx.lock.json')).plugins));
        });

        it('reports that it was given for a plugin nobody edited', async () => {
            const project = await makeProject({ install: [ 'doc-store' ] });
            const result = await remove(project, 'doc-store', { force: true });

            assertEqual(true, result.forced);
            assertEqual(2, result.removedFiles);
        });
    });

    // The lockfile vouches for a plugin kixx-dev installed, and for no other.
    describe('a plugin of the developer\'s own, which the lockfile doesn\'t record', ({ it }) => {
        it('refuses without force, with every one of its files as added', async () => {
            const project = await makeProject({ install: [ 'doc-store' ], files: BLOG_FILES, regenerate: true });
            const error = await refuse(project, 'blog');
            const report = describeError(error);

            assertEqual('PluginFilesEditedError', error.name);
            assertEqual('PluginFilesEdited', report.code);
            assertEqual(31, report.exitCode);
            assertEqual(JSON.stringify({
                plugin: 'blog',
                changed: [],
                missing: [],
                added: [ 'plugins/blog/lib/blog.js', 'plugins/blog/plugin.json' ],
            }), JSON.stringify(error.data));
            assertEqual(
                'kixx.lock.json doesn\'t record a "blog" plugin, so every file in plugins/blog/ counts as added. Nothing was changed.\n\n'
                + '  added    plugins/blog/lib/blog.js\n'
                + '  added    plugins/blog/plugin.json\n\n'
                + 'Removing the plugin deletes plugins/blog/ and everything in it. Keep what you want to keep, then run the '
                + 'command again with --force:\n\n'
                + '    kixx-dev remove blog --force\n',
                error.message,
            );
        });

        it('deletes it with force, reports its manifest\'s version, and leaves the lockfile unchanged', async () => {
            const project = await makeProject({ install: [ 'doc-store' ], files: BLOG_FILES, regenerate: true });
            const lockfileText = text(project.memory, 'kixx.lock.json');

            assertEqual('// registry: kixx, doc-store, blog\n', text(project.memory, 'node-registry.generated.js'));

            const result = await remove(project, 'blog', { force: true });

            assertEqual('0.3.0', result.version);
            assertEqual(2, result.removedFiles);
            assertEqual('plugins/doc-store/lib/store.js,plugins/doc-store/plugin.json', listPluginFiles(project.memory).join(','));
            assertEqual('// registry: kixx, doc-store\n', text(project.memory, 'node-registry.generated.js'));

            assertEqual(lockfileText, text(project.memory, 'kixx.lock.json'));
            assertEqual('unchanged', result.files.find((file) => file.path === 'kixx.lock.json').action);
            assertFalsy(project.events.includes('write kixx.lock.json'), 'the lockfile was written');

            // Only the generated files changed.
            assertMatches('    git add node-registry.generated.js routes.generated.js\n', result.nextSteps[0]);
        });

        it('deletes a directory with no manifest with force, with no version and nothing left to list', async () => {
            const project = await makeProject({ files: { [`${ PROJECT }/plugins/drafts/notes.md`]: '# Notes\n' } });
            const result = await remove(project, 'drafts', { force: true });

            assertEqual(null, result.version);
            assertEqual(1, result.removedFiles);
            assertEqual('', listPluginFiles(project.memory).join(','));
            assert(result.files.every(({ action }) => action === 'unchanged'), 'every file is unchanged');
            assertEqual(
                JSON.stringify({
                    config: [],
                    cloudflare: { kvNamespaces: [], d1Databases: [], r2Buckets: [], durableObjects: [] },
                    secrets: [],
                    nodeDefaults: [],
                }),
                JSON.stringify(result.remains),
            );

            // Nothing tracked changed but the directory.
            assertEqual(
                'Commit the changes:\n'
                + '    git rm -r -q --cached --ignore-unmatch plugins/drafts\n'
                + '    git commit -m "Remove the drafts plugin"',
                result.nextSteps[0],
            );
        });
    });

    // OD6 of the plan: the lockfile never records a dotfile, so one is not
    // an edit.
    it('deletes a plugin that holds only dotfiles beside what the lockfile records, without force', async () => {
        const project = await makeProject({
            install: [ 'doc-store' ],
            files: { [`${ PROJECT }/plugins/doc-store/.DS_Store`]: 'finder' },
        });

        const result = await remove(project, 'doc-store');

        assertEqual(false, result.forced);
        assertEqual(3, result.removedFiles);
        assertEqual('', listPluginFiles(project.memory).join(','));
    });

    // A removal that stopped after the deletion: the lockfile still lists
    // the plugin, so the command finishes it.
    it('finishes for a plugin the lockfile records whose directory is gone, without force', async () => {
        const project = await makeProject({
            install: [ 'doc-store' ],
            files: {
                [`${ PROJECT }/plugins/doc-store/plugin.json`]: null,
                [`${ PROJECT }/plugins/doc-store/lib/store.js`]: null,
            },
        });

        const result = await remove(project, 'doc-store');

        assertEqual('7.1.0', result.version);
        assertEqual(0, result.removedFiles);
        assertEqual(false, result.forced);

        // Nothing is deleted: there is no path to delete.
        assertEqual(
            'write node-registry.generated.js,write routes.generated.js,write example.env.secrets,write kixx.lock.json',
            changes(project.events).join(','),
        );
        assertEqual('// registry: kixx\n', text(project.memory, 'node-registry.generated.js'));
        assertEqual('{}', JSON.stringify(JSON.parse(text(project.memory, 'kixx.lock.json')).plugins));
        assertEqual(
            serializeLockfile(await createLockfile({ directory: PROJECT, fileSystem: project.memory })),
            text(project.memory, 'kixx.lock.json'),
        );

        // The plugin was in no installation, so nothing of it is known.
        assertEqual(
            JSON.stringify({
                config: [],
                cloudflare: { kvNamespaces: [], d1Databases: [], r2Buckets: [], durableObjects: [] },
                secrets: [],
                nodeDefaults: [],
            }),
            JSON.stringify(result.remains),
        );
    });

    describe('a project that does not target Cloudflare', ({ before, it }) => {
        let project;
        let result;

        before(async () => {
            project = await makeProject({ install: [ 'notes' ], cloudflare: false });
            result = await remove(project, 'notes');
        });

        it('removes the plugin, and lists the section in the Node.js config', () => {
            assertEqual('plugins/doc-store/lib/store.js,plugins/doc-store/plugin.json', listPluginFiles(project.memory).join(','));
            assertEqual(
                JSON.stringify([ { file: 'node-config.jsonc', environment: 'production', key: 'NOTES' } ]),
                JSON.stringify(result.remains.config),
            );
            assertFalsy(project.memory.files.has(CLOUDFLARE_CONFIG));
        });

        it('lists nothing on Cloudflare, and still the secrets and the defaults', () => {
            assertEqual(
                JSON.stringify({ kvNamespaces: [], d1Databases: [], r2Buckets: [], durableObjects: [] }),
                JSON.stringify(result.remains.cloudflare),
            );
            assertEqual('NOTES_API_KEY,NOTES_WEBHOOK_KEY', result.remains.secrets.join(','));
            assertEqual('NOTES', result.remains.nodeDefaults.map(({ key }) => key).join(','));
        });

        it('speaks of no Worker, no Cloudflare resource, and no deploy', () => {
            assertEqual(JSON.stringify([
                'Only the plugin\'s code was removed. What it stored is untouched: its files under the app\'s data '
                + 'directory on Node.js and Deno. Delete them yourself when you no longer need the data.',
                'The plugin\'s secrets stay where you set them: in each .env.<environment>.secrets file. Remove them there '
                + 'when nothing else uses them.',
                'App code that imports from plugins/notes/, and a migration in app/app.json that uses it, fails until you change it.',
                FINGERPRINT_NOTE,
            ]), JSON.stringify(result.warnings));
        });
    });

    it('speaks of one secret as one', async () => {
        const manifest = { ...NOTES_MANIFEST, secrets: [ NOTES_MANIFEST.secrets[0] ] };
        const project = await makeProject({
            install: [ 'notes' ],
            files: { [`${ PROJECT }/plugins/notes/plugin.json`]: `${ JSON.stringify(manifest, null, 4) }\n` },
            regenerate: true,
        });

        const result = await remove(project, 'notes', { force: true });

        assertEqual(
            'The plugin\'s secret stays where you set it: in each .env.<environment>.secrets file, and on each '
            + 'environment\'s Worker. Remove it there when nothing else uses it.',
            result.warnings[1],
        );
    });

    describe('refuses, and changes nothing,', ({ it }) => {

        it('a project with no lockfile', async () => {
            const project = await makeProject({ install: [ 'doc-store' ] });

            project.memory.files.delete(LOCKFILE);

            const error = await refuse(project, 'doc-store');

            assertEqual('UsageError', error.code);
            assertEqual(2, describeError(error).exitCode);
            assertMatches(LOCKFILE, error.message);
            assertMatches('Restore it from git', error.message);
        });

        it('a lockfile of a later version', async () => {
            const project = await makeProject({ install: [ 'doc-store' ] });

            project.memory.files.set(LOCKFILE, '{ "lockfileVersion": 2 }');

            const error = await refuse(project, 'doc-store');

            assertEqual('UsageError', error.code);
            assertMatches('written by a newer kixx-dev', error.message);
        });

        it('a name that is neither a directory under plugins/ nor in the lockfile, naming the plugins it has', async () => {
            const project = await makeProject({
                install: [ 'notes' ],
                files: {
                    ...BLOG_FILES,
                    // The lockfile still records notes: its directory is gone.
                    [`${ PROJECT }/plugins/notes/plugin.json`]: null,
                    [`${ PROJECT }/plugins/notes/lib/notes.js`]: null,
                    [`${ PROJECT }/plugins/notes/static-assets/icon.png`]: null,
                },
            });

            const error = await refuse(project, 'job-queue');

            assert(error instanceof UsageError, 'a UsageError');
            assertEqual('UsageError', error.code);
            assertEqual(2, describeError(error).exitCode);
            assertEqual('The project has no plugin named "job-queue". Its plugins: blog, doc-store, notes.', error.message);

            // Before the installation is read.
            assertFalsy(project.events.includes('read installation'), 'it read the installation');
        });

        it('any name, in a project with no plugins', async () => {
            const project = await makeProject();
            const error = await refuse(project, 'doc-store');

            assertEqual('The project has no plugin named "doc-store". It has no plugins.', error.message);
        });

        // A name reaches a path only after the plugins directory listed it.
        it('a name that is a path to another directory, and core\'s own name', async () => {
            const project = await makeProject({ install: [ 'doc-store' ] });

            for (const name of [ '../kixx', 'doc-store/lib', '.', '..', 'kixx' ]) {
                // eslint-disable-next-line no-await-in-loop
                const error = await refuse(project, name, { force: true });

                assertEqual(`The project has no plugin named "${ name }". Its plugins: doc-store.`, error.message);
            }
        });

        it('a plugin another installed plugin depends on, with exit 30 (PLUG-4)', async () => {
            const project = await makeProject({ install: [ 'notes' ] });
            const error = await refuse(project, 'doc-store');
            const report = describeError(error);

            assert(error instanceof UsageError, 'a UsageError');
            assertEqual('PluginInUseError', error.name);
            assertEqual('PluginInUse', report.code);
            assertEqual(30, report.exitCode);
            assertEqual(JSON.stringify({ plugin: 'doc-store', dependents: [ 'notes' ] }), JSON.stringify(error.data));
            assertEqual(
                'The "doc-store" plugin can\'t be removed: the notes plugin depends on it. Nothing was changed, and --force '
                + 'does not override this. Remove that plugin first:\n\n'
                + '    kixx-dev remove notes\n',
                error.message,
            );

            // Before its files are compared with the lockfile: only the
            // manifests are read, for the installation.
            assertEqual(
                '',
                project.events.filter((event) => event.startsWith('read plugins/') && !event.endsWith('/plugin.json')).join(','),
            );
        });

        it('a plugin with a dependent, with force too (PLUG-4)', async () => {
            const project = await makeProject({ install: [ 'notes' ] });
            const error = await refuse(project, 'doc-store', { force: true });

            assertEqual('PluginInUse', describeError(error).code);
        });

        it('a plugin with two dependents, naming both and the one to remove first', async () => {
            const project = await makeProject({
                install: [ 'notes' ],
                files: {
                    [`${ PROJECT }/plugins/blog/plugin.json`]: '{ "name": "blog", "version": "0.3.0", "dependencies": [ "doc-store", "notes" ] }\n',
                },
            });

            const error = await refuse(project, 'doc-store');

            // As the installation orders them: a dependency first.
            assertEqual(JSON.stringify({ plugin: 'doc-store', dependents: [ 'notes', 'blog' ] }), JSON.stringify(error.data));
            assertMatches('the notes and blog plugins depend on it.', error.message);
            assertMatches('Remove those plugins first:\n\n    kixx-dev remove blog\n    kixx-dev remove notes\n', error.message);
        });

        it('a plugin with a changed, an added, and a deleted file, with exit 31', async () => {
            const project = await makeProject({
                install: [ 'notes' ],
                files: {
                    [`${ PROJECT }/plugins/notes/lib/notes.js`]: 'export const notes = "edited";\n',
                    [`${ PROJECT }/plugins/notes/lib/extra.js`]: 'export const extra = true;\n',
                    [`${ PROJECT }/plugins/notes/static-assets/icon.png`]: null,
                },
            });

            const error = await refuse(project, 'notes');
            const report = describeError(error);

            assert(error instanceof UsageError, 'a UsageError');
            assertEqual('PluginFilesEditedError', error.name);
            assertEqual('PluginFilesEdited', report.code);
            assertEqual(31, report.exitCode);
            assertEqual(JSON.stringify({
                plugin: 'notes',
                changed: [ 'plugins/notes/lib/notes.js' ],
                missing: [ 'plugins/notes/static-assets/icon.png' ],
                added: [ 'plugins/notes/lib/extra.js' ],
            }), JSON.stringify(error.data));
            assertEqual(
                'The files in plugins/notes/ are not the files kixx.lock.json records for the "notes" plugin. Nothing was changed.\n\n'
                + '  changed  plugins/notes/lib/notes.js\n'
                + '  added    plugins/notes/lib/extra.js\n'
                + '  missing  plugins/notes/static-assets/icon.png\n\n'
                + 'Removing the plugin deletes plugins/notes/ and everything in it. Keep what you want to keep, then run the '
                + 'command again with --force:\n\n'
                + '    kixx-dev remove notes --force\n',
                error.message,
            );
        });

        it('a plugin with one file of each kind of difference, each on its own', async () => {
            const differences = [
                [ { [`${ PROJECT }/plugins/doc-store/lib/store.js`]: 'export const store = false;\n' }, 'changed' ],
                [ { [`${ PROJECT }/plugins/doc-store/notes.txt`]: 'Mine.\n' }, 'added' ],
                [ { [`${ PROJECT }/plugins/doc-store/lib/store.js`]: null }, 'missing' ],
            ];

            for (const [ files, kind ] of differences) {
                // eslint-disable-next-line no-await-in-loop
                const project = await makeProject({ install: [ 'doc-store' ], files });
                // eslint-disable-next-line no-await-in-loop
                const error = await refuse(project, 'doc-store');

                assertEqual('PluginFilesEdited', describeError(error).code, kind);
                assertEqual(1, error.data[kind].length, kind);
                assertEqual(1, error.data.changed.length + error.data.added.length + error.data.missing.length, kind);
            }
        });

        it('a plugin with many edited files, naming twenty of them and holding every one as data', async () => {
            const files = {};

            for (let index = 10; index < 35; index += 1) {
                files[`${ PROJECT }/plugins/doc-store/drafts/${ index }.md`] = `Draft ${ index }.\n`;
            }

            const project = await makeProject({ install: [ 'doc-store' ], files });
            const error = await refuse(project, 'doc-store');

            assertEqual(25, error.data.added.length);
            assertEqual(20, error.message.split('\n').filter((line) => line.startsWith('  added    ')).length);
            assertMatches('\n  added    plugins/doc-store/drafts/29.md\n  and 5 more\n\n', error.message);
        });

        // A plugin is never removed around a manifest that is not valid.
        it('a project whose installation can\'t be read, with the project\'s own error, with force too', async () => {
            const project = await makeProject({
                install: [ 'notes' ],
                files: { [`${ PROJECT }/plugins/notes/plugin.json`]: '{ "name": "notes", "version": "7.2.0", "typo": true }\n' },
            });

            for (const force of [ false, true ]) {
                // eslint-disable-next-line no-await-in-loop
                const error = await refuse(project, 'notes', { force });
                const report = describeError(error);

                assertEqual('ValidationError', error.name);
                assertEqual('ValidationError', report.code);
                assertEqual(2, report.exitCode);
                assertEqual('Invalid plugin manifest plugins/notes/plugin.json: "typo" is not a manifest key', error.message);
            }
        });

        it('a project that is not valid without the plugin, with the project\'s own error', async () => {
            const project = await makeProject({ install: [ 'doc-store' ] });
            const projectError = new Error('Invalid plugin installation: the app needs a document store');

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

            const error = await refuse({ ...project, tooling }, 'doc-store');

            assert(error === projectError, 'the same error');
            assertEqual(2, describeError(error).exitCode);
        });

        it('a defect in the project\'s tooling, which it rethrows as it is', async () => {
            const project = await makeProject({ install: [ 'doc-store' ] });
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

        it('a config file it can\'t parse, naming the file', async () => {
            for (const filepath of [ NODE_CONFIG, CLOUDFLARE_CONFIG ]) {
                // eslint-disable-next-line no-await-in-loop
                const project = await makeProject({ install: [ 'doc-store' ], files: { [filepath]: '{ "environments": {\n' } });
                // eslint-disable-next-line no-await-in-loop
                const error = await refuse(project, 'doc-store');

                assertEqual('UsageError', error.code);
                assertEqual(2, describeError(error).exitCode);
                assertMatches(`Unable to parse JSONC in ${ filepath }: `, error.message);
                assertMatches('Nothing was changed. Fix the file and run the command again.', error.message);
            }
        });
    });

    it('lists nothing for a config file whose environments are not an object', async () => {
        const project = await makeProject({
            install: [ 'doc-store' ],
            files: {
                [NODE_CONFIG]: '{ "environments": [ "production" ] }\n',
                [CLOUDFLARE_CONFIG]: '{ "environments": { "production": "none" } }\n',
            },
        });

        const result = await remove(project, 'doc-store');

        assertEqual('[]', JSON.stringify(result.remains.config));
        assertEqual('[]', JSON.stringify(result.remains.cloudflare.d1Databases));
    });
});
