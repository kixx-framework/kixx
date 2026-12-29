import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from '../../lib/vendor/kixx-assert/mod.js';
import AddCommand from '../../commands/add.js';
import commands, { groups } from '../../commands/index.js';
import realFileSystem from '../../lib/file-system.js';
import { createLockfile, serializeLockfile } from '../../lib/lockfile/lockfile.js';
import { FINGERPRINT_NOTE } from '../../lib/next-steps.js';
import { createDirectoryPayload } from '../../lib/payload/directory-payload.js';
import { locatePayload } from '../../lib/payload/locate-payload.js';
import runCli from '../../lib/run-cli.js';
import { wrapText } from '../../lib/text-wrap.js';
import captureOutput from '../helpers/capture-output.js';
import createFakeInstallationTooling from '../helpers/fake-installation-tooling.js';
import createMemoryFileSystem from '../helpers/memory-file-system.js';
import { withTemporaryDirectory, writeProjectMarker } from '../helpers/temporary-project.js';


const PROJECT = '/work/my-site';

const DOC_STORE_MANIFEST = {
    name: 'doc-store',
    version: '7.1.0',
    cloudflare: { d1Databases: [ { config: 'DOCUMENT_STORE' } ] },
};

const NOTES_MANIFEST = {
    name: 'notes',
    version: '7.1.0',
    dependencies: [ 'doc-store' ],
    secrets: [ { name: 'NOTES_API_KEY', description: 'Calls the notes API.', required: true } ],
    migrations: [ { id: '2026-12-01-create-notes', module: './migrations/create-notes.js' } ],
};

const FILES = {
    '/payload/kixx/plugin.json': '{ "name": "kixx", "version": "7.1.0" }\n',
    '/payload/plugins/doc-store/plugin.json': `${ JSON.stringify(DOC_STORE_MANIFEST) }\n`,
    '/payload/plugins/doc-store/lib/store.js': 'export const store = true;\n',
    '/payload/plugins/notes/plugin.json': `${ JSON.stringify(NOTES_MANIFEST) }\n`,
    [`${ PROJECT }/kixx/plugin.json`]: '{ "name": "kixx", "version": "7.1.0" }\n',
    [`${ PROJECT }/cloudflare-config.jsonc`]: [
        '{',
        '    "name": "my-site",',
        '    "environments": {',
        '        "production": {',
        '            "WORKER": { "name": "my-site" }',
        '        }',
        '    }',
        '}',
        '',
    ].join('\n'),
};

// The commands that are not built: nothing a command prints may send the
// user to one.
const PLACEHOLDER_NAMES = [ 'upgrade', 'agents sync', 'local seed', 'local publish', 'media upload', 'admin invite', 'admin reset', 'admin jobs' ];

// A project with no plugins in a memory file system, with the generated
// files and the lockfile `kixx-dev new` leaves, and a command over it.
async function makeCommand(options) {
    const { cloudflare = true } = options ?? {};
    const files = { ...FILES };

    if (!cloudflare) {
        delete files[`${ PROJECT }/cloudflare-config.jsonc`];
    }

    const fileSystem = createMemoryFileSystem(files);
    const tooling = createFakeInstallationTooling(fileSystem);

    await tooling.tooling.writeProjectFiles({ fileSystem: tooling.createProjectFileSystem(PROJECT) });
    await fileSystem.writeFile(`${ PROJECT }/kixx.lock.json`, serializeLockfile(await createLockfile({ directory: PROJECT, fileSystem })));

    const output = captureOutput();
    const located = [];

    const command = new AddCommand({
        projectDirectory: PROJECT,
        tooling,
        output,
        fileSystem,
        async locatePayload(...args) {
            located.push(args);
            return await createDirectoryPayload({ fileSystem, roots: { kixx: '/payload/kixx', plugins: '/payload/plugins' } });
        },
    });

    // What the command printed since the last read.
    const read = () => output.chunks.splice(0).join('');

    return { command, fileSystem, located, read };
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

// Runs the real command line, with the payload this repository carries, in
// a temporary project whose Kixx is the given version. The project's
// tooling is the stand-in, over the real file system.
async function runInProject(argv, options, fn) {
    const { version, lockfile = true } = options ?? {};

    return await withTemporaryDirectory(async (directory) => {
        const project = await writeProjectMarker(path.join(directory, 'project'), { version });

        if (lockfile) {
            await fsp.writeFile(
                path.join(project, 'kixx.lock.json'),
                serializeLockfile(await createLockfile({ directory: project })),
            );
        }

        const stdout = captureOutput();
        const stderr = captureOutput();

        const code = await runCli({
            argv,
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

        const result = { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };

        return fn ? await fn(result, project) : result;
    });
}

async function listFiles(directory) {
    const entries = await fsp.readdir(directory, { withFileTypes: true, recursive: true });

    return entries
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
        .sort();
}


// PLUG-3: `kixx-dev add <plugin>` installs a plugin and its dependencies.
describe('add', ({ describe, it }) => {

    // CLI-5: the command tree's `add` is a command that works.
    it('is registered, loads the project\'s tooling, and takes a plugin name and no option (CLI-5)', () => {
        assertEqual(AddCommand, commands.add);
        assert(AddCommand.available !== false, 'available');
        assertEqual(true, AddCommand.requiresTooling);
        assertEqual('plugin', AddCommand.positionals.map(({ name }) => name).join(','));
        assertEqual(undefined, AddCommand.options);
    });

    describe('a plugin with a dependency, in a project that targets Cloudflare', ({ before, it }) => {
        let project;
        let data;
        let printed;

        before(async () => {
            project = await makeCommand();
            data = await project.command.run({}, { plugin: 'notes' });
            printed = project.read();
        });

        it('prints each plugin, each file, the config members, the steps, and the note (PLUG-3)', () => {
            assertEqual(
                [
                    'Installed the doc-store and notes plugins for Kixx 7.1.0.',
                    '',
                    '  installed  plugins/doc-store  (version 7.1.0, 2 files)',
                    '  installed  plugins/notes  (version 7.1.0, 1 file)',
                    '  updated    cloudflare-config.jsonc',
                    '  updated    node-registry.generated.js',
                    '  updated    routes.generated.js',
                    '  updated    example.env.secrets',
                    '  updated    kixx.lock.json',
                    '',
                    'Added to cloudflare-config.jsonc:',
                    '  environments.production.DOCUMENT_STORE.databaseName: "my-site-document-store"',
                    '',
                    'Next:',
                    '',
                    'Create the Cloudflare resources the doc-store plugin declares, in each',
                    'environment:',
                    '    kixx-dev cloudflare provision -e production',
                    '',
                    'Give every environment a value for each secret the notes plugin requires. On a',
                    'Node.js or Deno host it goes in .env.<environment>.secrets. On Cloudflare, this',
                    'sets it on the Worker:',
                    '    kixx-dev secrets set -e <environment> NOTES_API_KEY',
                    '',
                    'Commit the changes:',
                    '    git add plugins/doc-store plugins/notes cloudflare-config.jsonc node-registry.generated.js routes.generated.js example.env.secrets kixx.lock.json',
                    '    git commit -m "Add the notes plugin"',
                    '',
                    'Run the migrations the notes plugin declares in each environment, after its code',
                    'is deployed. The first command lists them, and each of the others runs one batch',
                    'of a migration:',
                    '    kixx-dev admin migrations -e <environment>',
                    '    kixx-dev admin migrations -e <environment> --run 2026-12-01-create-notes',
                    '',
                    wrapText(`Note: ${ FINGERPRINT_NOTE }`),
                    '',
                ].join('\n'),
                printed,
            );
        });

        it('returns what addPlugin() resolved', () => {
            assertEqual(
                'plugin,kixxVersion,plugins,files,config,cloudflare,secrets,migrations,nextSteps,warnings',
                Object.keys(data).join(','),
            );
            assertEqual('notes', data.plugin);
            assertEqual('7.1.0', data.kixxVersion);
            assertEqual(
                JSON.stringify([
                    { name: 'doc-store', version: '7.1.0', action: 'installed', fileCount: 2 },
                    { name: 'notes', version: '7.1.0', action: 'installed', fileCount: 1 },
                ]),
                JSON.stringify(data.plugins),
            );
            assertEqual(4, data.nextSteps.length);
            assertEqual(1, data.warnings.length);

            // Serializable as it is, for the --json envelope.
            assertEqual(JSON.stringify(data), JSON.stringify(JSON.parse(JSON.stringify(data))));
        });

        it('installs from the payload it locates, into the project', () => {
            assertEqual(1, project.located.length);
            assertEqual(0, project.located[0].length);
            assertEqual(
                'export const store = true;\n',
                new TextDecoder().decode(project.fileSystem.files.get(`${ PROJECT }/plugins/doc-store/lib/store.js`)),
            );
            assertEqual('// routes: kixx, doc-store, notes\n', project.fileSystem.files.get(`${ PROJECT }/routes.generated.js`));
        });

        it('says in one line that a plugin it has changed nothing, and still lists what is left to do', async () => {
            const again = await project.command.run({}, { plugin: 'notes' });

            assertEqual(
                [
                    'The "notes" plugin is already installed. Nothing changed.',
                    '',
                    'Next:',
                    '',
                    'Create the Cloudflare resources the doc-store plugin declares, in each',
                    'environment:',
                    '    kixx-dev cloudflare provision -e production',
                    '',
                    'Give every environment a value for each secret the notes plugin requires. On a',
                    'Node.js or Deno host it goes in .env.<environment>.secrets. On Cloudflare, this',
                    'sets it on the Worker:',
                    '    kixx-dev secrets set -e <environment> NOTES_API_KEY',
                    '',
                    'Run the migrations the notes plugin declares in each environment, after its code',
                    'is deployed. The first command lists them, and each of the others runs one batch',
                    'of a migration:',
                    '    kixx-dev admin migrations -e <environment>',
                    '    kixx-dev admin migrations -e <environment> --run 2026-12-01-create-notes',
                    '',
                ].join('\n'),
                project.read(),
            );

            assertEqual('unchanged,unchanged', again.plugins.map(({ action }) => action).join(','));
        });

        it('lists the plugins and the files when a plugin it has is left alone and a file changed', async () => {
            const configPath = `${ PROJECT }/cloudflare-config.jsonc`;

            // The environment loses the name the first run wrote.
            await project.fileSystem.writeFile(configPath, FILES[configPath]);
            await project.command.run({}, { plugin: 'doc-store' });

            assertEqual(
                [
                    'The "doc-store" plugin is already installed. Its files were left as they are.',
                    '',
                    '  unchanged  plugins/doc-store  (version 7.1.0, 2 files)',
                    '  updated    cloudflare-config.jsonc',
                    '  unchanged  node-registry.generated.js',
                    '  unchanged  routes.generated.js',
                    '  unchanged  example.env.secrets',
                    '  unchanged  kixx.lock.json',
                    '',
                    'Added to cloudflare-config.jsonc:',
                    '  environments.production.DOCUMENT_STORE.databaseName: "my-site-document-store"',
                    '',
                    'Next:',
                    '',
                    'Create the Cloudflare resources the doc-store plugin declares, in each',
                    'environment:',
                    '    kixx-dev cloudflare provision -e production',
                    '',
                    'Commit the changes:',
                    '    git add cloudflare-config.jsonc',
                    '    git commit -m "Update the project for the doc-store plugin"',
                    '',
                    wrapText(`Note: ${ FINGERPRINT_NOTE }`),
                    '',
                ].join('\n'),
                project.read(),
            );
        });
    });

    describe('in a project that does not target Cloudflare', ({ before, it }) => {
        let project;
        let data;
        let printed;

        before(async () => {
            project = await makeCommand({ cloudflare: false });
            data = await project.command.run({}, { plugin: 'doc-store' });
            printed = project.read();
        });

        it('prints the plugin and the files, and no Cloudflare config or step', () => {
            assertEqual(
                [
                    'Installed the doc-store plugin for Kixx 7.1.0.',
                    '',
                    '  installed  plugins/doc-store  (version 7.1.0, 2 files)',
                    '  updated    node-registry.generated.js',
                    '  updated    routes.generated.js',
                    '  unchanged  example.env.secrets',
                    '  updated    kixx.lock.json',
                    '',
                    'Next:',
                    '',
                    'Commit the changes:',
                    '    git add plugins/doc-store node-registry.generated.js routes.generated.js kixx.lock.json',
                    '    git commit -m "Add the doc-store plugin"',
                    '',
                    wrapText(`Note: ${ FINGERPRINT_NOTE }`),
                    '',
                ].join('\n'),
                printed,
            );
        });

        it('returns no config member, and writes no Cloudflare config', () => {
            assertEqual('[]', JSON.stringify(data.config));
            assertFalsy(project.fileSystem.files.has(`${ PROJECT }/cloudflare-config.jsonc`));
        });

        it('prints only that nothing changed when it is run again and nothing is left to do', async () => {
            await project.command.run({}, { plugin: 'doc-store' });

            assertEqual('The "doc-store" plugin is already installed. Nothing changed.\n', project.read());
        });
    });

    it('keeps a command on one line, however long it is', async () => {
        const project = await makeCommand();

        await project.command.run({}, { plugin: 'notes' });

        const line = project.read().split('\n').find((text) => text.startsWith('    git add '));

        assert(line.length > 80, 'the line is longer than the wrap width');
        assertMatches(/ kixx\.lock\.json$/, line);
    });

    it('prints nothing and writes nothing when the install is refused', async () => {
        const project = await makeCommand();
        const before = [ ...project.fileSystem.files.keys() ].join(',');

        const error = await catchAsyncError(() => project.command.run({}, { plugin: 'job-queue' }));

        assertEqual('UsageError', error.code);
        assertEqual('This kixx-dev has no plugin named "job-queue". It carries: doc-store, notes.', error.message);
        assertEqual('', project.read());
        assertEqual(before, [ ...project.fileSystem.files.keys() ].join(','));
    });

    it('names no command that is not built in anything it prints', async () => {
        const project = await makeCommand();

        await project.command.run({}, { plugin: 'notes' });
        await project.command.run({}, { plugin: 'notes' });

        const printed = project.read();

        for (const name of PLACEHOLDER_NAMES) {
            assertFalsy(printed.includes(`kixx-dev ${ name }`), `it names kixx-dev ${ name }`);
        }

        assertFalsy(/\bupgrade\b/i.test(printed), 'it names upgrade');
    });

    describe('through the runner', ({ before, it }) => {
        let payloadVersion;

        before(async () => {
            payloadVersion = (await locatePayload()).version;
        });

        it('has help as text and as data, and is available (CLI-5)', async () => {
            const text = await runInProject([ 'add', '--help' ]);
            const json = await runInProject([ 'add', '--help', '--json' ]);

            assertEqual(0, text.code);
            assertMatches('Usage: kixx-dev add [options] <plugin> [directory]', text.stdout);
            assertMatches('Install a plugin, and every plugin it depends on', text.stdout);
            assertFalsy(text.stdout.includes('Not available in this version'));

            const { data } = JSON.parse(json.stdout);

            assertEqual(0, json.code);
            assertEqual('add', data.name);
            assertEqual(true, data.available);
            assertEqual(true, data.requiresProject);
            assertEqual('kixx-dev add [options] <plugin> [directory]', data.usage);
            assertEqual('plugin,directory', data.positionals.map(({ name }) => name).join(','));
            assertEqual('true,false', data.positionals.map(({ required }) => required).join(','));
            assertEqual(0, data.options.length);
        });

        it('exits 2 without a plugin name', async () => {
            const { code, stdout } = await runInProject([ 'add', '--json' ]);
            const envelope = JSON.parse(stdout);

            assertEqual(2, code);
            assertEqual('UsageError', envelope.error.code);
            assertMatches('Missing required argument <plugin>', envelope.error.message);
        });

        it('exits 2 for a plugin this kixx-dev doesn\'t carry, and names the ones it does', async () => {
            await runInProject([ 'add', 'no-such-plugin', '--json' ], { version: payloadVersion }, ({ code, stdout }) => {
                const envelope = JSON.parse(stdout);

                assertEqual(2, code);
                assertEqual('UsageError', envelope.error.code);
                assertMatches('This kixx-dev has no plugin named "no-such-plugin". It carries: ', envelope.error.message);
                assertMatches(/\bdoc-store\b/, envelope.error.message);
            });
        });

        it('exits 2 in a project with no lockfile, and writes nothing', async () => {
            await runInProject([ 'add', 'doc-store', '--json' ], { version: payloadVersion, lockfile: false }, async ({ code, stdout }, project) => {
                const envelope = JSON.parse(stdout);

                assertEqual(2, code);
                assertEqual('UsageError', envelope.error.code);
                assertMatches('kixx.lock.json', envelope.error.message);
                assertEqual('kixx/plugin.json', (await listFiles(project)).join(','));
            });
        });

        // The payload holds one version of every plugin, tested with that
        // version of core.
        it('exits 28 for a project of another Kixx version, with both versions as data', async () => {
            await runInProject([ 'add', 'doc-store', '--json' ], { version: '7.0.0' }, async ({ code, stdout, stderr }, project) => {
                const envelope = JSON.parse(stdout);

                assertEqual(28, code);
                assertEqual(false, envelope.ok);
                assertEqual('add', envelope.command);
                assertEqual('KixxVersionMismatch', envelope.error.code);
                assertEqual(28, envelope.error.exitCode);
                assertMatches('    npx kixx-dev@7.0.0 add doc-store\n', envelope.error.message);
                assertEqual(
                    JSON.stringify({ plugin: 'doc-store', kixxDevVersion: payloadVersion, projectVersion: '7.0.0' }),
                    JSON.stringify(envelope.data),
                );
                assertEqual('', stderr);
                assertEqual('kixx.lock.json,kixx/plugin.json', (await listFiles(project)).join(','));
            });
        });

        it('prints the version mismatch on stderr without --json, with the command to run', async () => {
            const { code, stdout, stderr } = await runInProject([ 'add', 'doc-store' ], { version: '7.0.0' });

            assertEqual(28, code);
            assertEqual('', stdout);
            assertMatches(`This kixx-dev is version ${ payloadVersion }, and the project's Kixx is version 7.0.0.`, stderr.replace(/\s+/g, ' '));
            assertMatches('\n    npx kixx-dev@7.0.0 add doc-store\n', stderr);
            assertFalsy(/\bupgrade\b/i.test(stderr), 'it names upgrade');
        });

        // The stand-in validator knows fewer manifest keys than the real
        // doc-store manifest holds, as an older Kixx would.
        it('exits 29 for a plugin the project\'s own validator rejects, with its problems as data', async () => {
            await runInProject([ 'add', 'doc-store', '--json' ], { version: payloadVersion }, async ({ code, stdout }, project) => {
                const envelope = JSON.parse(stdout);

                assertEqual(29, code);
                assertEqual(false, envelope.ok);
                assertEqual('PluginNotInstallable', envelope.error.code);
                assertEqual(29, envelope.error.exitCode);
                assertMatches(`This project's Kixx (version ${ payloadVersion }) can't take the "doc-store" plugin`, envelope.error.message);

                assertEqual('plugin,plugins,kixxVersion,problems', Object.keys(envelope.data).join(','));
                assertEqual('doc-store', envelope.data.plugin);
                assertEqual('doc-store', envelope.data.plugins.join(','));
                assertEqual(payloadVersion, envelope.data.kixxVersion);
                assert(envelope.data.problems.length > 0, 'it has problems');
                assertEqual('message,source', Object.keys(envelope.data.problems[0]).join(','));
                assert(
                    envelope.data.problems.some(({ message, source }) => source === 'core' && message === '"core" is not a manifest key'),
                    'it names a manifest key the validator doesn\'t know',
                );

                assertEqual('kixx.lock.json,kixx/plugin.json', (await listFiles(project)).join(','));
            });
        });

        it('prints one line for each of the validator\'s problems without --json', async () => {
            const { code, stdout, stderr } = await runInProject([ 'add', 'doc-store' ], { version: payloadVersion });

            assertEqual(29, code);
            assertEqual('', stdout);
            assertMatches('Invalid plugin manifest plugins/doc-store/plugin.json:\n', stderr);
            assertMatches('\n  - "core" is not a manifest key\n', stderr);
        });
    });
});
