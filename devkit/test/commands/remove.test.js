import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from '../../lib/vendor/kixx-assert/mod.js';
import commands, { groups } from '../../commands/index.js';
import RemoveCommand from '../../commands/remove.js';
import realFileSystem from '../../lib/file-system.js';
import { createLockfile, serializeLockfile } from '../../lib/lockfile/lockfile.js';
import { FINGERPRINT_NOTE } from '../../lib/next-steps.js';
import { createDirectoryPayload } from '../../lib/payload/directory-payload.js';
import { addPlugin } from '../../lib/plugins/add-plugin.js';
import runCli from '../../lib/run-cli.js';
import { wrapText } from '../../lib/text-wrap.js';
import captureOutput from '../helpers/capture-output.js';
import createFakeInstallationTooling from '../helpers/fake-installation-tooling.js';
import createMemoryFileSystem from '../helpers/memory-file-system.js';
import { withTemporaryDirectory, writeProjectMarker } from '../helpers/temporary-project.js';


const PROJECT = '/work/my-site';
const CLOUDFLARE_CONFIG = `${ PROJECT }/cloudflare-config.jsonc`;

const DOC_STORE_MANIFEST = {
    name: 'doc-store',
    version: '7.1.0',
    config: {
        keys: [ 'DOCUMENT_STORE' ],
        defaults: { node: { DOCUMENT_STORE: { path: 'data/document-store.sqlite' } } },
    },
    cloudflare: { d1Databases: [ { config: 'DOCUMENT_STORE' } ] },
};

// Something of every kind a plugin leaves behind.
const NOTES_MANIFEST = {
    name: 'notes',
    version: '7.2.0',
    dependencies: [ 'doc-store' ],
    config: {
        keys: [ 'NOTES' ],
        defaults: { node: { NOTES: { path: 'data/notes' } } },
    },
    cloudflare: {
        kvNamespaces: [ { config: 'NOTES.kvNamespace' } ],
        durableObjects: [ { className: 'NotesCounter', module: './lib/counter.js', config: 'NOTES.durableObject' } ],
    },
    secrets: [ { name: 'NOTES_API_KEY', description: 'Calls the notes API.', required: true } ],
};

const FILES = {
    '/payload/kixx/plugin.json': '{ "name": "kixx", "version": "7.1.0" }\n',
    '/payload/plugins/doc-store/plugin.json': `${ JSON.stringify(DOC_STORE_MANIFEST) }\n`,
    '/payload/plugins/doc-store/lib/store.js': 'export const store = true;\n',
    '/payload/plugins/notes/plugin.json': `${ JSON.stringify(NOTES_MANIFEST) }\n`,
    '/payload/plugins/notes/lib/notes.js': 'export const notes = true;\n',
    [`${ PROJECT }/kixx/plugin.json`]: '{ "name": "kixx", "version": "7.1.0" }\n',
    [CLOUDFLARE_CONFIG]: [
        '{',
        '    "name": "my-site",',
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
    ].join('\n'),
};

// After both plugins were added and production was provisioned. Staging
// was made by hand, and names nothing of either plugin.
const PROVISIONED_CLOUDFLARE_CONFIG_TEXT = [
    '{',
    '    "name": "my-site",',
    '    "environments": {',
    '        "production": {',
    '            "WORKER": { "name": "my-site" },',
    '            "NOTES": { "kvNamespace": { "namespaceName": "my-site-notes-kv-namespace", "namespaceId": "kv-id-production" } },',
    '            "DOCUMENT_STORE": { "databaseName": "my-site-document-store" }',
    '        },',
    '        "staging": {',
    '            "WORKER": { "name": "my-site-staging" }',
    '        }',
    '    }',
    '}',
    '',
].join('\n');

const STORED_DATA_NOTE = 'Only the plugin\'s code was removed. What it stored is untouched: its files under the app\'s data '
    + 'directory on Node.js and Deno, and its Cloudflare resources. Delete them yourself when you no longer need the data.';

// The commands that are not built: nothing a command prints may send the
// user to one.
const PLACEHOLDER_NAMES = [ 'upgrade', 'agents sync', 'local seed', 'local publish', 'admin invite', 'admin reset', 'admin jobs' ];

// A project in a memory file system with the notes plugin and the plugin it
// depends on, as `kixx-dev add` leaves them, and a command over it.
async function makeCommand(options) {
    const { cloudflare = true } = options ?? {};
    const files = { ...FILES };

    if (!cloudflare) {
        delete files[CLOUDFLARE_CONFIG];
    }

    const fileSystem = createMemoryFileSystem(files);
    const tooling = createFakeInstallationTooling(fileSystem);

    await tooling.tooling.writeProjectFiles({ fileSystem: tooling.createProjectFileSystem(PROJECT) });
    await fileSystem.writeFile(`${ PROJECT }/kixx.lock.json`, serializeLockfile(await createLockfile({ directory: PROJECT, fileSystem })));

    await addPlugin({
        projectDirectory: PROJECT,
        plugin: 'notes',
        payload: await createDirectoryPayload({ fileSystem, roots: { kixx: '/payload/kixx', plugins: '/payload/plugins' } }),
        tooling,
        fileSystem,
    });

    if (cloudflare) {
        await fileSystem.writeFile(CLOUDFLARE_CONFIG, PROVISIONED_CLOUDFLARE_CONFIG_TEXT);
    }

    const output = captureOutput();
    const command = new RemoveCommand({ projectDirectory: PROJECT, tooling, output, fileSystem });

    // What the command printed since the last read.
    const read = () => output.chunks.splice(0).join('');

    return { command, fileSystem, read };
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

// Runs the real command line in a temporary project that holds two small
// plugins, one depending on the other, and a lockfile that records both.
// The project's tooling is the stand-in, over the real file system.
async function runInProject(argv, fn) {
    return await withTemporaryDirectory(async (directory) => {
        const project = await writeProjectMarker(path.join(directory, 'project'));

        const files = {
            'plugins/doc-store/plugin.json': '{ "name": "doc-store", "version": "7.1.0" }\n',
            'plugins/doc-store/lib/store.js': 'export const store = true;\n',
            'plugins/notes/plugin.json': '{ "name": "notes", "version": "7.2.0", "dependencies": [ "doc-store" ] }\n',
        };

        for (const [ name, contents ] of Object.entries(files)) {
            // eslint-disable-next-line no-await-in-loop
            await fsp.mkdir(path.dirname(path.join(project, name)), { recursive: true });
            // eslint-disable-next-line no-await-in-loop
            await fsp.writeFile(path.join(project, name), contents);
        }

        await fsp.writeFile(
            path.join(project, 'kixx.lock.json'),
            serializeLockfile(await createLockfile({ directory: project })),
        );

        const run = async (args) => {
            const stdout = captureOutput();
            const stderr = captureOutput();

            const code = await runCli({
                argv: args,
                cwd: project,
                homeDirectory: path.join(directory, 'home'),
                stdout,
                stderr,
                commands,
                groups,
                version: '7.0.0',
                async loadProjectTooling() {
                    return createFakeInstallationTooling(realFileSystem);
                },
            });

            return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };
        };

        const result = argv ? await run(argv) : null;

        return fn ? await fn(result, project, run) : result;
    });
}

async function listFiles(directory) {
    const entries = await fsp.readdir(directory, { withFileTypes: true, recursive: true });

    return entries
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
        .sort();
}


// PLUG-4: `kixx-dev remove <plugin>` reverses `add`.
describe('remove', ({ describe, it }) => {

    // CLI-5: the command tree's `remove` is a command that works.
    it('is registered, loads the project\'s tooling, and takes a plugin name and --force (CLI-5)', () => {
        assertEqual(RemoveCommand, commands.remove);
        assert(RemoveCommand.available !== false, 'available');
        assertEqual(true, RemoveCommand.requiresTooling);
        assertEqual('plugin', RemoveCommand.positionals.map(({ name }) => name).join(','));
        assertEqual('force', Object.keys(RemoveCommand.options).join(','));
        assertEqual('boolean', RemoveCommand.options.force.type);
    });

    describe('a plugin that leaves something of every kind, in a project that targets Cloudflare', ({ before, it }) => {
        let project;
        let data;
        let printed;

        before(async () => {
            project = await makeCommand();
            data = await project.command.run({}, { plugin: 'notes' });
            printed = project.read();
        });

        it('prints what it deleted, each file, what the plugin leaves, the step, and the notes (PLUG-4)', () => {
            assertEqual(
                [
                    'Removed the notes plugin (version 7.2.0).',
                    '',
                    '  removed    plugins/notes  (2 files)',
                    '  updated    node-registry.generated.js',
                    '  updated    routes.generated.js',
                    '  updated    example.env.secrets',
                    '  updated    kixx.lock.json',
                    '',
                    'Left in cloudflare-config.jsonc, where nothing reads it now:',
                    '  environments.production.NOTES',
                    '',
                    'Its Cloudflare resources, which this command never deletes:',
                    '  production: KV namespace my-site-notes-kv-namespace (id kv-id-production)',
                    '  Durable Object class NotesCounter, in each environment deployed with the plugin',
                    '',
                    'Its secrets, left wherever they are set:',
                    '  NOTES_API_KEY',
                    '',
                    'Its default settings on Node.js and Deno were:',
                    '  NOTES: {"path":"data/notes"}',
                    '',
                    'Next:',
                    '',
                    'Commit the changes:',
                    '    git rm -r -q --cached --ignore-unmatch plugins/notes',
                    '    git add node-registry.generated.js routes.generated.js example.env.secrets kixx.lock.json',
                    '    git commit -m "Remove the notes plugin"',
                    '',
                    wrapText(
                        'For each environment that was deployed with the plugin (yours: production and staging), add this member to its '
                        + '"WORKER" block in cloudflare-config.jsonc, and commit. The next deploy there then permanently '
                        + 'deletes the Durable Object class NotesCounter, and everything it stored:',
                    ),
                    '    "deletedDurableObjects": [ "NotesCounter" ]',
                    '',
                    wrapText(`Note: ${ STORED_DATA_NOTE }`),
                    '',
                    'Note: The plugin\'s secret stays where you set it: in each',
                    '.env.<environment>.secrets file, and on each environment\'s Worker. Remove it',
                    'there when nothing else uses it.',
                    '',
                    'Note: App code that imports from plugins/notes/, and a migration in app/app.json',
                    'that uses it, fails until you change it.',
                    '',
                    wrapText(
                        'Note: The plugin declared the Durable Object class NotesCounter. Cloudflare refuses an upload that '
                        + 'drops a class it has storage for, so "kixx-dev deploy" stops with Cloudflare\'s error 100402 for '
                        + 'an environment that was deployed with the plugin, until its config marks the class deleted. An '
                        + 'environment that never had the plugin needs no entry.',
                    ),
                    '',
                    wrapText(`Note: ${ FINGERPRINT_NOTE }`),
                    '',
                ].join('\n'),
                printed,
            );
        });

        it('returns what removePlugin() resolved', () => {
            assertEqual('plugin,version,forced,removedFiles,files,remains,nextSteps,warnings', Object.keys(data).join(','));
            assertEqual('config,cloudflare,secrets,nodeDefaults', Object.keys(data.remains).join(','));
            assertEqual('kvNamespaces,d1Databases,r2Buckets,durableObjects', Object.keys(data.remains.cloudflare).join(','));
            assertEqual('notes', data.plugin);
            assertEqual('7.2.0', data.version);
            assertEqual(false, data.forced);
            assertEqual(2, data.removedFiles);
            assertEqual(2, data.nextSteps.length);
            assertEqual(5, data.warnings.length);

            // The environment that records nothing is in the data, though
            // not in the text.
            assertEqual(JSON.stringify([
                { config: 'NOTES.kvNamespace', environment: 'production', namespaceName: 'my-site-notes-kv-namespace', namespaceId: 'kv-id-production' },
                { config: 'NOTES.kvNamespace', environment: 'staging', namespaceName: null, namespaceId: null },
            ]), JSON.stringify(data.remains.cloudflare.kvNamespaces));

            // Serializable as it is, for the --json envelope.
            assertEqual(JSON.stringify(data), JSON.stringify(JSON.parse(JSON.stringify(data))));
        });

        it('deletes the plugin from the project, and regenerates', () => {
            const names = [ ...project.fileSystem.files.keys() ].filter((name) => name.startsWith(`${ PROJECT }/plugins/`));

            assertEqual(`${ PROJECT }/plugins/doc-store/lib/store.js,${ PROJECT }/plugins/doc-store/plugin.json`, names.sort().join(','));
            assertEqual('// routes: kixx, doc-store\n', project.fileSystem.files.get(`${ PROJECT }/routes.generated.js`));
        });

        it('prints a database with a name and no id, and no secret, class, or environment that has none', async () => {
            await project.command.run({}, { plugin: 'doc-store' });

            assertEqual(
                [
                    'Removed the doc-store plugin (version 7.1.0).',
                    '',
                    '  removed    plugins/doc-store  (2 files)',
                    '  updated    node-registry.generated.js',
                    '  updated    routes.generated.js',
                    '  unchanged  example.env.secrets',
                    '  updated    kixx.lock.json',
                    '',
                    'Left in cloudflare-config.jsonc, where nothing reads it now:',
                    '  environments.production.DOCUMENT_STORE',
                    '',
                    'Its Cloudflare resources, which this command never deletes:',
                    '  production: D1 database my-site-document-store (no id recorded)',
                    '',
                    'Its default settings on Node.js and Deno were:',
                    '  DOCUMENT_STORE: {"path":"data/document-store.sqlite"}',
                    '',
                    'Next:',
                    '',
                    'Commit the changes:',
                    '    git rm -r -q --cached --ignore-unmatch plugins/doc-store',
                    '    git add node-registry.generated.js routes.generated.js kixx.lock.json',
                    '    git commit -m "Remove the doc-store plugin"',
                    '',
                    wrapText(`Note: ${ STORED_DATA_NOTE }`),
                    '',
                    'Note: App code that imports from plugins/doc-store/, and a migration in',
                    'app/app.json that uses it, fails until you change it.',
                    '',
                    wrapText(`Note: ${ FINGERPRINT_NOTE }`),
                    '',
                ].join('\n'),
                project.read(),
            );
        });
    });

    it('prints each R2 bucket with a name, and says which one every environment uses (PLUG-4)', async () => {
        const { command, fileSystem, read } = await makeCommand();

        await fileSystem.writeFile(`${ PROJECT }/plugins/albums/plugin.json`, JSON.stringify({
            name: 'albums',
            version: '1.0.0',
            cloudflare: { r2Buckets: [ { configMap: 'ALBUMS.buckets', shared: [ 'media' ] } ] },
        }));
        await fileSystem.writeFile(CLOUDFLARE_CONFIG, JSON.stringify({
            environments: {
                production: { ALBUMS: { buckets: { files: { bucketName: 'my-site-files' }, media: { bucketName: 'my-site-media' }, new: {} } } },
            },
        }));

        await command.run({ force: true }, { plugin: 'albums' });

        const printed = read();

        assertMatches(
            'Its Cloudflare resources, which this command never deletes:\n'
            + '  production: R2 bucket my-site-files\n'
            + '  production: R2 bucket my-site-media (shared by every environment)\n\n',
            printed,
        );
        assertMatches(
            wrapText('Note: kixx-dev never deletes an R2 bucket, or anything in one. Every environment uses the shared bucket my-site-media.'),
            printed,
        );
    });

    describe('in a project that does not target Cloudflare', ({ before, it }) => {
        let project;
        let printed;

        before(async () => {
            project = await makeCommand({ cloudflare: false });
            await project.command.run({}, { plugin: 'notes' });
            printed = project.read();
        });

        it('prints no config section and nothing on Cloudflare, and speaks of no Worker', () => {
            assertEqual(
                [
                    'Removed the notes plugin (version 7.2.0).',
                    '',
                    '  removed    plugins/notes  (2 files)',
                    '  updated    node-registry.generated.js',
                    '  updated    routes.generated.js',
                    '  updated    example.env.secrets',
                    '  updated    kixx.lock.json',
                    '',
                    'Its secrets, left wherever they are set:',
                    '  NOTES_API_KEY',
                    '',
                    'Its default settings on Node.js and Deno were:',
                    '  NOTES: {"path":"data/notes"}',
                    '',
                    'Next:',
                    '',
                    'Commit the changes:',
                    '    git rm -r -q --cached --ignore-unmatch plugins/notes',
                    '    git add node-registry.generated.js routes.generated.js example.env.secrets kixx.lock.json',
                    '    git commit -m "Remove the notes plugin"',
                    '',
                    'Note: Only the plugin\'s code was removed. What it stored is untouched: its files',
                    'under the app\'s data directory on Node.js and Deno. Delete them yourself when',
                    'you no longer need the data.',
                    '',
                    'Note: The plugin\'s secret stays where you set it: in each',
                    '.env.<environment>.secrets file. Remove it there when nothing else uses it.',
                    '',
                    'Note: App code that imports from plugins/notes/, and a migration in app/app.json',
                    'that uses it, fails until you change it.',
                    '',
                    wrapText(`Note: ${ FINGERPRINT_NOTE }`),
                    '',
                ].join('\n'),
                printed,
            );
        });
    });

    it('passes --force on, and reports it', async () => {
        const project = await makeCommand();

        await project.fileSystem.writeFile(`${ PROJECT }/plugins/notes/lib/notes.js`, 'export const notes = "edited";\n');

        const refusal = await catchAsyncError(() => project.command.run({}, { plugin: 'notes' }));

        assertEqual('PluginFilesEdited', refusal.code);
        assertEqual('', project.read());

        const data = await project.command.run({ force: true }, { plugin: 'notes' });

        assertEqual(true, data.forced);
        assertMatches(/^Removed the notes plugin \(version 7\.2\.0\)\.\n/, project.read());
    });

    // A removal that stopped after the deletion.
    it('says so when the plugin had no files left to delete, and lists no directory', async () => {
        const project = await makeCommand();

        await project.fileSystem.remove(`${ PROJECT }/plugins/notes`);
        await project.command.run({}, { plugin: 'notes' });

        const printed = project.read();

        assertMatches(/^Removed the notes plugin \(version 7\.2\.0\)\. It had no files in plugins\/notes\/\.\n\n {2}updated {4}node-registry\.generated\.js\n/, printed);
        assertFalsy(printed.includes('  removed  '), 'it lists a directory it removed');
    });

    it('prints a plugin that has no version without one', async () => {
        const project = await makeCommand();

        await project.fileSystem.writeFile(`${ PROJECT }/plugins/drafts/notes.md`, '# Notes\n');
        await project.command.run({ force: true }, { plugin: 'drafts' });

        assertMatches(/^Removed the drafts plugin\.\n\n {2}removed {4}plugins\/drafts {2}\(1 file\)\n/, project.read());
    });

    it('keeps a command on one line, however long it is', async () => {
        const project = await makeCommand();

        await project.command.run({}, { plugin: 'notes' });

        const line = project.read().split('\n').find((text) => text.startsWith('    git add '));

        assert(line.length > 80, 'the line is longer than the wrap width');
        assertMatches(/ kixx\.lock\.json$/, line);
    });

    it('prints nothing and changes nothing when the removal is refused', async () => {
        const project = await makeCommand();
        const before = [ ...project.fileSystem.files.keys() ].join(',');

        const error = await catchAsyncError(() => project.command.run({ force: true }, { plugin: 'doc-store' }));

        assertEqual('PluginInUse', error.code);
        assertEqual('', project.read());
        assertEqual(before, [ ...project.fileSystem.files.keys() ].join(','));
    });

    it('names no command that is not built in anything it prints', async () => {
        const project = await makeCommand();

        await project.command.run({}, { plugin: 'notes' });
        await project.command.run({}, { plugin: 'doc-store' });

        const printed = project.read();

        for (const name of PLACEHOLDER_NAMES) {
            assertFalsy(printed.includes(`kixx-dev ${ name }`), `it names kixx-dev ${ name }`);
        }

        assertFalsy(/\bupgrade\b/i.test(printed), 'it names upgrade');
    });

    describe('through the runner', ({ it }) => {

        it('has help as text and as data, and is available (CLI-5)', async () => {
            const text = await runInProject([ 'remove', '--help' ]);
            const json = await runInProject([ 'remove', '--help', '--json' ]);

            assertEqual(0, text.code);
            assertMatches('Usage: kixx-dev remove [options] <plugin> [directory]', text.stdout);
            assertMatches('Remove a plugin from the project', text.stdout);
            assertMatches(/^ {6}--force {2,}Delete the plugin's files though they differ from$/m, text.stdout);
            assertFalsy(text.stdout.includes('Not available in this version'));

            const { data } = JSON.parse(json.stdout);

            assertEqual(0, json.code);
            assertEqual('remove', data.name);
            assertEqual(true, data.available);
            assertEqual(true, data.requiresProject);
            assertEqual('kixx-dev remove [options] <plugin> [directory]', data.usage);
            assertEqual('plugin,directory', data.positionals.map(({ name }) => name).join(','));
            assertEqual('true,false', data.positionals.map(({ required }) => required).join(','));
            assertEqual('force', data.options.map(({ name }) => name).join(','));
            assertEqual('boolean', data.options[0].type);
        });

        it('exits 2 without a plugin name', async () => {
            const { code, stdout } = await runInProject([ 'remove', '--json' ]);
            const envelope = JSON.parse(stdout);

            assertEqual(2, code);
            assertEqual('UsageError', envelope.error.code);
            assertMatches('Missing required argument <plugin>', envelope.error.message);
        });

        it('exits 2 for a plugin the project doesn\'t have, and names the ones it has', async () => {
            await runInProject([ 'remove', 'job-queue', '--json' ], ({ code, stdout }) => {
                const envelope = JSON.parse(stdout);

                assertEqual(2, code);
                assertEqual('UsageError', envelope.error.code);
                assertEqual('The project has no plugin named "job-queue". Its plugins: doc-store, notes.', envelope.error.message);
            });
        });

        it('exits 2 in a project with no lockfile, and changes nothing', async () => {
            await runInProject(null, async (_result, project, run) => {
                await fsp.rm(path.join(project, 'kixx.lock.json'));

                const before = (await listFiles(project)).join(',');
                const { code, stdout } = await run([ 'remove', 'notes', '--json' ]);
                const envelope = JSON.parse(stdout);

                assertEqual(2, code);
                assertEqual('UsageError', envelope.error.code);
                assertMatches('kixx.lock.json', envelope.error.message);
                assertEqual(before, (await listFiles(project)).join(','));
            });
        });

        // PLUG-4: it refuses while another installed plugin depends on it.
        it('exits 30 for a plugin another plugin depends on, with the dependents as data, with --force too (PLUG-4)', async () => {
            await runInProject([ 'remove', 'doc-store', '--force', '--json' ], async ({ code, stdout, stderr }, project) => {
                const envelope = JSON.parse(stdout);

                assertEqual(30, code);
                assertEqual(false, envelope.ok);
                assertEqual('remove', envelope.command);
                assertEqual('PluginInUse', envelope.error.code);
                assertEqual(30, envelope.error.exitCode);
                assertMatches('    kixx-dev remove notes\n', envelope.error.message);
                assertEqual(JSON.stringify({ plugin: 'doc-store', dependents: [ 'notes' ] }), JSON.stringify(envelope.data));
                assertEqual('', stderr);
                assert((await listFiles(project)).includes('plugins/doc-store/plugin.json'), 'the plugin is there');
            });
        });

        it('prints the dependents on stderr without --json, with the command to run', async () => {
            const { code, stdout, stderr } = await runInProject([ 'remove', 'doc-store' ]);

            assertEqual(30, code);
            assertEqual('', stdout);
            assertMatches('the notes plugin depends on it.', stderr.replace(/\s+/g, ' '));
            assertMatches('\n    kixx-dev remove notes\n', stderr);
        });

        it('exits 31 for a plugin whose files were edited, with the files as data, and removes it with --force', async () => {
            await runInProject(null, async (_result, project, run) => {
                await fsp.appendFile(path.join(project, 'plugins', 'notes', 'plugin.json'), '\n');
                await fsp.writeFile(path.join(project, 'plugins', 'notes', 'mine.js'), 'export {};\n');

                const refused = await run([ 'remove', 'notes', '--json' ]);
                const envelope = JSON.parse(refused.stdout);

                assertEqual(31, refused.code);
                assertEqual(false, envelope.ok);
                assertEqual('PluginFilesEdited', envelope.error.code);
                assertEqual(31, envelope.error.exitCode);
                assertMatches('    kixx-dev remove notes --force\n', envelope.error.message);
                assertEqual(JSON.stringify({
                    plugin: 'notes',
                    changed: [ 'plugins/notes/plugin.json' ],
                    missing: [],
                    added: [ 'plugins/notes/mine.js' ],
                }), JSON.stringify(envelope.data));
                assert((await listFiles(project)).includes('plugins/notes/mine.js'), 'the plugin is there');

                const text = await run([ 'remove', 'notes' ]);

                assertEqual(31, text.code);
                assertEqual('', text.stdout);
                assertMatches('\n  changed  plugins/notes/plugin.json\n  added    plugins/notes/mine.js\n', text.stderr);

                const forced = await run([ 'remove', 'notes', '--force', '--json' ]);
                const result = JSON.parse(forced.stdout);

                assertEqual(0, forced.code, forced.stderr);
                assertEqual(true, result.ok);
                assertEqual('remove', result.command);
                assertEqual(true, result.data.forced);
                assertEqual(2, result.data.removedFiles);
                assertMatches(/^Removed the notes plugin \(version 7\.2\.0\)\.\n/, forced.stderr);

                assertEqual(
                    'example.env.secrets,kixx.lock.json,kixx/plugin.json,node-registry.generated.js,'
                    + 'plugins/doc-store/lib/store.js,plugins/doc-store/plugin.json,routes.generated.js',
                    (await listFiles(project)).join(','),
                );
            });
        });

        it('removes the last plugin, and the plugins directory with it', async () => {
            await runInProject(null, async (_result, project, run) => {
                const first = await run([ 'remove', 'notes' ]);
                const second = await run([ 'remove', 'doc-store' ]);

                assertEqual(0, first.code, first.stderr);
                assertEqual(0, second.code, second.stderr);
                assertMatches(/^Removed the doc-store plugin \(version 7\.1\.0\)\.\n/, second.stdout);

                const entries = await fsp.readdir(project);

                assertFalsy(entries.includes('plugins'), 'the plugins directory is there');
                assertEqual('{}', JSON.stringify(JSON.parse(await fsp.readFile(path.join(project, 'kixx.lock.json'), 'utf8')).plugins));
            });
        });
    });
});
