import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from '../../lib/vendor/kixx-assert/mod.js';
import commands, { groups } from '../../commands/index.js';
import { describeError } from '../../lib/exit-codes.js';
import { createLockfile, serializeLockfile } from '../../lib/lockfile/lockfile.js';
import { createDirectoryPayload } from '../../lib/payload/directory-payload.js';
import { locatePayload } from '../../lib/payload/locate-payload.js';
import { addPlugin } from '../../lib/plugins/add-plugin.js';
import { removePlugin } from '../../lib/plugins/remove-plugin.js';
import loadProjectTooling from '../../lib/project/load-project-tooling.js';
import runCli from '../../lib/run-cli.js';
import { writeProject } from '../../lib/scaffold/write-project.js';
import captureOutput from '../helpers/capture-output.js';
import { parseJsonc } from '../../../kixx/config/parse-jsonc.js';


// Copying the payload and importing core takes longer than the 1000ms
// default on a busy machine.
const TIMEOUT = { timeout: 20000 };

const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../../../', import.meta.url));

const GENERATED_FILE_NAMES = Object.freeze([
    'node-registry.generated.js',
    'cloudflare-registry.generated.js',
    'cloudflare-durable-objects.generated.js',
    'routes.generated.js',
    'example.env.secrets',
]);

// A plugin another depends on, with a D1 database.
const STORE_MANIFEST = {
    name: 'store',
    version: '1.2.0',
    core: '7.0.0',
    description: 'A fixture plugin with a database.',
    config: {
        keys: [ 'STORE' ],
        defaults: { cloudflare: { STORE: { bindingName: 'STORE_DB' } } },
    },
    cloudflare: { d1Databases: [ { config: 'STORE' } ] },
};

// Everything an install leaves the developer to do: a dependency, a KV
// namespace at a nested config path, a required and an optional secret,
// and a migration.
const NOTES_MANIFEST = {
    name: 'notes',
    version: '1.3.0',
    core: '7.0.0',
    description: 'A fixture plugin with a dependency, a namespace, secrets, and a migration.',
    dependencies: [ 'store' ],
    config: {
        keys: [ 'NOTES' ],
        defaults: { cloudflare: { NOTES: { kvNamespace: { bindingName: 'NOTES_KV' } } } },
    },
    cloudflare: { kvNamespaces: [ { config: 'NOTES.kvNamespace' } ] },
    secrets: [
        { name: 'NOTES_API_KEY', description: 'Calls the notes API.' },
        { name: 'NOTES_WEBHOOK_KEY', description: 'Signs webhooks.', required: false },
    ],
    migrations: [ { id: '2026-12-01-create-notes', module: './migrations/2026-12-01-create-notes.js' } ],
};

// A manifest written for a later Kixx: the validator of this one doesn't
// know one of its keys.
const FUTURE_MANIFEST = {
    name: 'future',
    version: '1.0.0',
    core: '7.0.0',
    description: 'A fixture plugin with a manifest key this Kixx doesn\'t know.',
    futureKey: true,
};

// What only a removal reports: a Durable Object class, and a config
// section with a default for every target under one for Node.js.
const COUNTER_MANIFEST = {
    name: 'counter',
    version: '1.1.0',
    core: '7.0.0',
    description: 'A fixture plugin with a Durable Object class.',
    config: {
        keys: [ 'COUNTER' ],
        defaults: {
            all: { COUNTER: { limit: 10 } },
            node: { COUNTER: { path: 'data/counter.sqlite' } },
            cloudflare: { COUNTER: { durableObject: { bindingName: 'COUNTER_DO' } } },
        },
    },
    cloudflare: {
        durableObjects: [ { className: 'CounterObject', module: './lib/counter-object.js', config: 'COUNTER.durableObject' } ],
    },
};

// A map of R2 buckets, one of them shared by every environment.
const ALBUMS_MANIFEST = {
    name: 'albums',
    version: '1.0.0',
    core: '7.0.0',
    description: 'A fixture plugin with R2 buckets.',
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

const COUNTER_PLUGIN_FILES = Object.freeze({
    'counter/plugin.json': `${ JSON.stringify(COUNTER_MANIFEST, null, 4) }\n`,
    'counter/lib/counter-object.js': 'export class CounterObject {}\n',
});

const FIXTURE_PLUGIN_FILES = Object.freeze({
    'store/plugin.json': `${ JSON.stringify(STORE_MANIFEST, null, 4) }\n`,
    'store/lib/store.js': 'export const store = true;\n',
    'notes/plugin.json': `${ JSON.stringify(NOTES_MANIFEST, null, 4) }\n`,
    'notes/migrations/2026-12-01-create-notes.js': 'export default async function createNotes() {\n    return { done: true };\n}\n',
    'notes/static-assets/icon.bin': Uint8Array.from([ 0, 137, 255, 10, 13 ]),
    'future/plugin.json': `${ JSON.stringify(FUTURE_MANIFEST, null, 4) }\n`,
});

// Runs the real registry, in process, with the real loader.
async function runKixxDev(argv) {
    const stdout = captureOutput();
    const stderr = captureOutput();

    const code = await runCli({
        argv,
        // Not a project, so only the directory argument can find one.
        cwd: os.tmpdir(),
        homeDirectory: path.join(os.tmpdir(), 'kixx-dev-no-such-home'),
        stdout,
        stderr,
        commands,
        groups,
        loadProjectTooling,
    });

    return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };
}

function listFiles(directory) {
    return fs.readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
        .sort();
}

// Every file of a project, by path.
function readTree(directory) {
    return new Map(listFiles(directory).map((name) => [ name, fs.readFileSync(path.join(directory, name)) ]));
}

// The paths at which two trees differ: a file only one has, or other bytes.
function compareTrees(expected, actual) {
    const names = [ ...new Set([ ...expected.keys(), ...actual.keys() ]) ].sort();

    return names.filter((name) => {
        return !expected.has(name) || !actual.has(name) || !expected.get(name).equals(actual.get(name));
    });
}

async function writeFiles(directory, files) {
    for (const [ name, contents ] of Object.entries(files)) {
        const filepath = path.join(directory, ...name.split('/'));

        // eslint-disable-next-line no-await-in-loop
        await fsp.mkdir(path.dirname(filepath), { recursive: true });
        // eslint-disable-next-line no-await-in-loop
        await fsp.writeFile(filepath, contents);
    }
}

async function makeProject(parent, name, options) {
    const { payload, cloudflare = true, plugins } = options;
    const projectDirectory = path.join(parent, name);

    await fsp.mkdir(projectDirectory);

    await writeProject({
        payload,
        targetDirectory: projectDirectory,
        name,
        targets: { cloudflare },
        theme: '2027',
        ...(plugins ? { plugins } : {}),
    });

    return projectDirectory;
}

async function add(projectDirectory, plugin, payload) {
    return await addPlugin({
        projectDirectory,
        plugin,
        payload,
        tooling: await loadProjectTooling(projectDirectory),
    });
}

async function remove(projectDirectory, plugin, options) {
    return await removePlugin({
        projectDirectory,
        plugin,
        tooling: await loadProjectTooling(projectDirectory),
        ...options,
    });
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

// What the project's own drift test does: its generator's files, compared
// with the files on disk.
async function listDriftedFiles(projectDirectory) {
    const tooling = await loadProjectTooling(projectDirectory);
    const rendered = await tooling.tooling.renderProjectFiles({ fileSystem: tooling.createProjectFileSystem(projectDirectory) });

    assertEqual(GENERATED_FILE_NAMES.join(','), [ ...rendered.keys() ].join(','));

    return [ ...rendered ]
        .filter(([ name, text ]) => fs.readFileSync(path.join(projectDirectory, name), 'utf8') !== text)
        .map(([ name ]) => name);
}


// The devkit's installer and remover against real projects, whose own
// validator and generator decide what an installation is (PLUG-3, PLUG-4,
// PLUG-5).
describe('add and remove against a real project', ({ before, after, describe }) => {
    let temporaryDirectory;

    before(async () => {
        temporaryDirectory = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-add-remove-')));
    });

    after(async () => {
        await fsp.rm(temporaryDirectory, { recursive: true, force: true });
    });

    describe('addPlugin() with a payload of fixture plugins', ({ before, it }) => {
        let payload;
        let projectDirectory;
        let original;
        let result;
        let installed;

        before(async () => {
            const pluginsDirectory = path.join(temporaryDirectory, 'fixture-plugins');

            await writeFiles(pluginsDirectory, FIXTURE_PLUGIN_FILES);

            // This repository's core, themes, and skeleton, with other plugins.
            payload = await createDirectoryPayload({
                roots: {
                    kixx: path.join(REPOSITORY_DIRECTORY, 'kixx'),
                    plugins: pluginsDirectory,
                    themes: path.join(REPOSITORY_DIRECTORY, 'themes'),
                    skeleton: path.join(REPOSITORY_DIRECTORY, 'devkit', 'templates', 'project'),
                },
            });

            projectDirectory = await makeProject(temporaryDirectory, 'my-site', { payload });

            const created = await runKixxDev([ 'env', 'create', 'staging', projectDirectory, '--json' ]);

            assertEqual(0, created.code, created.stderr);

            original = readTree(projectDirectory);
            result = await add(projectDirectory, 'notes', payload);
            installed = readTree(projectDirectory);
        }, TIMEOUT);

        it('installs the dependency first, each with its own version and file count (PLUG-3)', () => {
            assertEqual('notes', result.plugin);
            assertEqual(payload.version, result.kixxVersion);
            assertEqual(JSON.stringify([
                { name: 'store', version: '1.2.0', action: 'installed', fileCount: 2 },
                { name: 'notes', version: '1.3.0', action: 'installed', fileCount: 3 },
            ]), JSON.stringify(result.plugins));
        });

        it('copies each plugin\'s files byte for byte, and not the plugin it was not asked for', () => {
            const copied = [ ...installed.keys() ].filter((name) => name.startsWith('plugins/'));

            assertEqual(
                Object.keys(FIXTURE_PLUGIN_FILES).filter((name) => !name.startsWith('future/')).map((name) => `plugins/${ name }`).sort().join('\n'),
                copied.join('\n'),
            );

            for (const name of copied) {
                const contents = FIXTURE_PLUGIN_FILES[name.slice('plugins/'.length)];
                const bytes = typeof contents === 'string' ? new TextEncoder().encode(contents) : contents;

                assert(installed.get(name).equals(bytes), `${ name } differs from the payload's`);
            }
        });

        it('changes only the generated files, the Cloudflare config, and the lockfile', () => {
            const changed = compareTrees(original, installed).filter((name) => !name.startsWith('plugins/'));

            assertEqual(
                [ 'cloudflare-config.jsonc', 'example.env.secrets', 'kixx.lock.json', 'node-registry.generated.js', 'cloudflare-registry.generated.js' ].sort().join('\n'),
                changed.join('\n'),
            );
        });

        it('reports each file with what it did to it', () => {
            assertEqual([
                'cloudflare-config.jsonc updated',
                'node-registry.generated.js updated',
                'cloudflare-registry.generated.js updated',
                'cloudflare-durable-objects.generated.js unchanged',
                'routes.generated.js unchanged',
                'example.env.secrets updated',
                'kixx.lock.json updated',
            ].join('\n'), result.files.map((file) => `${ file.path } ${ file.action }`).join('\n'));
        });

        // PLUG-5: nothing but the generated files wires a plugin in.
        it('leaves generated files the project\'s own generator would write again unchanged (PLUG-5)', async () => {
            assertEqual('', (await listDriftedFiles(projectDirectory)).join(','));
            assertMatches('NOTES_API_KEY', installed.get('example.env.secrets').toString());
        }, TIMEOUT);

        it('names each KV namespace and D1 database in every environment, which the project\'s parser reads', () => {
            assertEqual(JSON.stringify([
                { file: 'cloudflare-config.jsonc', environment: 'production', path: 'NOTES.kvNamespace.namespaceName', value: 'my-site-notes-kv-namespace' },
                { file: 'cloudflare-config.jsonc', environment: 'production', path: 'STORE.databaseName', value: 'my-site-store' },
                { file: 'cloudflare-config.jsonc', environment: 'staging', path: 'NOTES.kvNamespace.namespaceName', value: 'my-site-staging-notes-kv-namespace' },
                { file: 'cloudflare-config.jsonc', environment: 'staging', path: 'STORE.databaseName', value: 'my-site-staging-store' },
            ]), JSON.stringify(result.config));

            const before = parseJsonc(original.get('cloudflare-config.jsonc').toString()).environments;
            const after = parseJsonc(installed.get('cloudflare-config.jsonc').toString()).environments;

            for (const environment of [ 'production', 'staging' ]) {
                const worker = after[environment].WORKER.name;

                assertEqual(JSON.stringify({
                    ...before[environment],
                    NOTES: { kvNamespace: { namespaceName: `${ worker }-notes-kv-namespace` } },
                    STORE: { databaseName: `${ worker }-store` },
                }), JSON.stringify(after[environment]));
            }
        });

        it('lists what the plugins declare: resources, secrets by name, and migrations', () => {
            assertEqual(JSON.stringify({
                kvNamespaces: [ { owner: 'notes', config: 'NOTES.kvNamespace' } ],
                d1Databases: [ { owner: 'store', config: 'STORE' } ],
                r2Buckets: [],
                durableObjects: [],
            }), JSON.stringify(result.cloudflare));

            assertEqual(JSON.stringify([
                { owner: 'notes', name: 'NOTES_API_KEY', required: true, description: 'Calls the notes API.' },
                { owner: 'notes', name: 'NOTES_WEBHOOK_KEY', required: false, description: 'Signs webhooks.' },
            ]), JSON.stringify(result.secrets));

            assertEqual(JSON.stringify([ { owner: 'notes', id: '2026-12-01-create-notes' } ]), JSON.stringify(result.migrations));
        });

        it('lists a next step for each of them, and the commit', () => {
            const steps = result.nextSteps.join('\n\n');

            assertEqual(5, result.nextSteps.length);
            assertMatches('    kixx-dev cloudflare provision -e production\n    kixx-dev cloudflare provision -e staging', steps);
            assertMatches('the notes plugin requires', steps);
            assertMatches('    kixx-dev secrets set -e <environment> NOTES_API_KEY', steps);
            assertMatches('    kixx-dev secrets set -e <environment> NOTES_WEBHOOK_KEY', steps);
            assertMatches(
                '    git add plugins/store plugins/notes cloudflare-config.jsonc node-registry.generated.js '
                + 'cloudflare-registry.generated.js example.env.secrets kixx.lock.json\n'
                + '    git commit -m "Add the notes plugin"',
                steps,
            );
            assertMatches('    kixx-dev admin migrations -e <environment> --run 2026-12-01-create-notes', steps);
            assertFalsy(/kixx-dev upgrade/.test(steps));
        });

        it('writes a lockfile that records both plugins and equals one recomputed over the project', async () => {
            const text = installed.get('kixx.lock.json').toString();
            const lockfile = JSON.parse(text);

            assertEqual(serializeLockfile(await createLockfile({ directory: projectDirectory })), text);
            assertEqual(
                JSON.stringify({ notes: { version: '1.3.0' }, store: { version: '1.2.0' } }),
                JSON.stringify(lockfile.plugins),
            );
        });

        it('passes kixx-dev check with the plugins installed', async () => {
            const { code, stderr } = await runKixxDev([ 'check', projectDirectory ]);

            assertEqual(0, code, stderr);
        }, TIMEOUT);

        it('changes nothing when it is run again, and reports both plugins unchanged', async () => {
            const again = await add(projectDirectory, 'notes', payload);

            assertEqual('', compareTrees(installed, readTree(projectDirectory)).join(','));
            assertEqual('unchanged,unchanged', again.plugins.map(({ action }) => action).join(','));
            assertEqual('2,3', again.plugins.map(({ fileCount }) => fileCount).join(','));
            assert(again.files.every(({ action }) => action === 'unchanged'), 'every file is unchanged');
            assertEqual('[]', JSON.stringify(again.config));
            assertEqual(JSON.stringify(result.secrets), JSON.stringify(again.secrets));
        }, TIMEOUT);

        // A project whose Kixx is older than the plugin was written for.
        it('refuses a plugin the project\'s validator rejects, with its problems, and writes nothing', async () => {
            const before = readTree(projectDirectory);
            const error = await catchAsyncError(() => add(projectDirectory, 'future', payload));
            const report = describeError(error);

            assertEqual('PluginNotInstallableError', error.name);
            assertEqual('PluginNotInstallable', report.code);
            assertEqual(29, report.exitCode);
            assertEqual(JSON.stringify({
                plugin: 'future',
                plugins: [ 'future' ],
                kixxVersion: payload.version,
                problems: [ { message: '"futureKey" is not a manifest key', source: 'futureKey' } ],
            }), JSON.stringify(error.data));
            assertEqual(
                `This project's Kixx (version ${ payload.version }) can't take the "future" plugin, so nothing was written. `
                + 'Its own check of the installation with the plugin added found:\n\n'
                + 'Invalid plugin manifest plugins/future/plugin.json:\n'
                + '  - "futureKey" is not a manifest key\n',
                error.message,
            );

            assertEqual('', compareTrees(before, readTree(projectDirectory)).join(','));
        }, TIMEOUT);

        it('refuses a project whose Kixx is another version than the payload, and writes nothing', async () => {
            const manifestPath = path.join(projectDirectory, 'kixx', 'plugin.json');
            const manifestText = await fsp.readFile(manifestPath, 'utf8');

            await fsp.writeFile(manifestPath, manifestText.replace(`"version": "${ payload.version }"`, '"version": "7.0.0-alpha.1"'));

            try {
                const before = readTree(projectDirectory);
                const error = await catchAsyncError(() => add(projectDirectory, 'future', payload));

                assertEqual('KixxVersionMismatch', describeError(error).code);
                assertEqual(28, describeError(error).exitCode);
                assertEqual(
                    JSON.stringify({ plugin: 'future', kixxDevVersion: payload.version, projectVersion: '7.0.0-alpha.1' }),
                    JSON.stringify(error.data),
                );
                assertEqual('', compareTrees(before, readTree(projectDirectory)).join(','));
            } finally {
                await fsp.writeFile(manifestPath, manifestText);
            }
        }, TIMEOUT);
    });

    // CF-1: each environment has its own resources, but for a shared bucket.
    describe('a plugin with a map of R2 buckets', ({ before, it }) => {
        const listNames = (projectDirectory) => {
            const { environments } = parseJsonc(fs.readFileSync(path.join(projectDirectory, 'cloudflare-config.jsonc'), 'utf8'));

            return Object.entries(environments).flatMap(([ environment, { ALBUMS } ]) => {
                return Object.entries(ALBUMS?.buckets ?? {}).map(([ bucket, { bucketName } ]) => `${ environment } ${ bucket } ${ bucketName }`);
            }).join('\n');
        };

        let payload;
        let projectDirectory;
        let original;

        before(async () => {
            const pluginsDirectory = path.join(temporaryDirectory, 'bucket-plugins');

            await writeFiles(pluginsDirectory, { 'albums/plugin.json': JSON.stringify(ALBUMS_MANIFEST) });

            payload = await createDirectoryPayload({
                roots: {
                    kixx: path.join(REPOSITORY_DIRECTORY, 'kixx'),
                    plugins: pluginsDirectory,
                    themes: path.join(REPOSITORY_DIRECTORY, 'themes'),
                    skeleton: path.join(REPOSITORY_DIRECTORY, 'devkit', 'templates', 'project'),
                },
            });

            projectDirectory = await makeProject(temporaryDirectory, 'my-albums', { payload });
            original = readTree(projectDirectory);

            await add(projectDirectory, 'albums', payload);
        }, TIMEOUT);

        it('names the buckets on add, and then for an environment env create adds (PLUG-3, CF-1)', async () => {
            assertEqual('production exports my-albums-exports\nproduction media my-albums-media', listNames(projectDirectory));

            // In a copy, so what `remove` leaves can be compared below.
            const copy = path.join(temporaryDirectory, 'my-albums-copy');

            await fsp.cp(projectDirectory, copy, { recursive: true });

            const { code, stderr } = await runKixxDev([ 'env', 'create', 'staging', copy ]);

            assertEqual(0, code, stderr);
            assertEqual(
                'production exports my-albums-exports\nproduction media my-albums-media\n'
                + 'staging exports my-albums-staging-exports\nstaging media my-albums-media',
                listNames(copy),
            );
        }, TIMEOUT);

        it('names them the same in a project made with the plugin', async () => {
            await fsp.mkdir(path.join(temporaryDirectory, 'with-buckets'));

            const scaffolded = await makeProject(path.join(temporaryDirectory, 'with-buckets'), 'my-albums', { payload, plugins: [ 'albums' ] });

            assertEqual('', compareTrees(readTree(scaffolded), readTree(projectDirectory)).join(','));
        }, TIMEOUT);

        it('leaves every file as it was but the Cloudflare config when it is removed (PLUG-4)', async () => {
            const result = await remove(projectDirectory, 'albums');

            assertEqual(JSON.stringify([
                { config: 'ALBUMS.buckets.exports', environment: 'production', bucketName: 'my-albums-exports', shared: false },
                { config: 'ALBUMS.buckets.media', environment: 'production', bucketName: 'my-albums-media', shared: true },
            ]), JSON.stringify(result.remains.cloudflare.r2Buckets));
            assertEqual('cloudflare-config.jsonc', compareTrees(original, readTree(projectDirectory)).join(','));
        }, TIMEOUT);
    });

    // PLUG-3, SCAF-4: a preset is `new`, then `add` for each of its plugins.
    describe('addPlugin() with the source payload', ({ before, it }) => {
        let payload;
        let added;
        let scaffolded;
        let result;

        before(async () => {
            payload = await locatePayload();

            // The same name, in two directories, so the names written agree.
            await fsp.mkdir(path.join(temporaryDirectory, 'added'));
            await fsp.mkdir(path.join(temporaryDirectory, 'scaffolded'));

            added = await makeProject(path.join(temporaryDirectory, 'added'), 'my-docs', { payload });
            scaffolded = await makeProject(path.join(temporaryDirectory, 'scaffolded'), 'my-docs', { payload, plugins: [ 'doc-store' ] });

            result = await add(added, 'doc-store', payload);
        }, TIMEOUT);

        it('makes the project the writer makes with the plugin, file for file and byte for byte', () => {
            const expected = readTree(scaffolded);
            const actual = readTree(added);

            assertEqual([ ...expected.keys() ].join('\n'), [ ...actual.keys() ].join('\n'));
            assertEqual('', compareTrees(expected, actual).join(','));
        });

        it('reports doc-store installed at the payload\'s version, with its database named in production', async () => {
            const fileCount = (await payload.listFiles('plugins/doc-store/')).length;

            assertEqual(
                JSON.stringify([ { name: 'doc-store', version: payload.version, action: 'installed', fileCount } ]),
                JSON.stringify(result.plugins),
            );
            assertEqual(JSON.stringify([
                { file: 'cloudflare-config.jsonc', environment: 'production', path: 'DOCUMENT_STORE.databaseName', value: 'my-docs-document-store' },
            ]), JSON.stringify(result.config));
            assertEqual(JSON.stringify([ { owner: 'doc-store', config: 'DOCUMENT_STORE' } ]), JSON.stringify(result.cloudflare.d1Databases));
            assertMatches('    kixx-dev cloudflare provision -e production', result.nextSteps[0]);
        });

        it('writes a lockfile equal to one recomputed over the project', async () => {
            assertEqual(
                serializeLockfile(await createLockfile({ directory: added })),
                await fsp.readFile(path.join(added, 'kixx.lock.json'), 'utf8'),
            );
        });

        // PLUG-5: the entry points import the generated files, which name it.
        it('leaves generated files the project\'s own generator would write again unchanged (PLUG-5)', async () => {
            assertEqual('', (await listDriftedFiles(added)).join(','));
            assertMatches('./plugins/doc-store/routes.js', await fsp.readFile(path.join(added, 'routes.generated.js'), 'utf8'));
        }, TIMEOUT);

        it('passes kixx-dev check, and lists the plugin\'s routes', async () => {
            const check = await runKixxDev([ 'check', added ]);

            assertEqual(0, check.code, check.stderr);

            const routes = await runKixxDev([ 'routes', added ]);

            assertEqual(0, routes.code, routes.stderr);
            assertMatches('/admin-api/v1/migrations', routes.stdout);
        }, TIMEOUT);
    });

    // DATA-2: every environment's own bucket, and the one all of them share.
    describe('object-store from the source payload', ({ before, it }) => {
        let payload;
        let projectDirectory;
        let original;
        let result;

        before(async () => {
            payload = await locatePayload();
            projectDirectory = await makeProject(temporaryDirectory, 'my-media', { payload });
            original = readTree(projectDirectory);
            result = await add(projectDirectory, 'object-store', payload);
        }, TIMEOUT);

        it('installs alone, with both buckets named in production (PLUG-3)', () => {
            assertEqual('object-store', result.plugins.map(({ name }) => name).join(','));
            assertEqual(JSON.stringify([
                { file: 'cloudflare-config.jsonc', environment: 'production', path: 'OBJECT_STORE.buckets.files.bucketName', value: 'my-media-files' },
                { file: 'cloudflare-config.jsonc', environment: 'production', path: 'OBJECT_STORE.buckets.media.bucketName', value: 'my-media-media' },
            ]), JSON.stringify(result.config));
            assertEqual(
                JSON.stringify([ { owner: 'object-store', configMap: 'OBJECT_STORE.buckets', shared: [ 'media' ] } ]),
                JSON.stringify(result.cloudflare.r2Buckets),
            );
        });

        it('passes kixx-dev check with the plugin installed', async () => {
            const { code, stderr } = await runKixxDev([ 'check', projectDirectory ]);

            assertEqual(0, code, stderr);
        }, TIMEOUT);

        it('leaves every file as it was but the Cloudflare config when it is removed (PLUG-4)', async () => {
            const { remains } = await remove(projectDirectory, 'object-store');

            assertEqual('my-media-files,my-media-media', remains.cloudflare.r2Buckets.map(({ bucketName }) => bucketName).join(','));
            assertEqual('cloudflare-config.jsonc', compareTrees(original, readTree(projectDirectory)).join(','));
        }, TIMEOUT);
    });

    // DATA-4: the queue needs no other plugin and no config of its own.
    describe('job-queue from the source payload', ({ before, it }) => {
        let projectDirectory;
        let original;
        let result;

        before(async () => {
            const payload = await locatePayload();
            projectDirectory = await makeProject(temporaryDirectory, 'my-jobs', { payload });
            original = readTree(projectDirectory);
            result = await add(projectDirectory, 'job-queue', payload);
        }, TIMEOUT);

        it('installs alone, and writes nothing to a config file (PLUG-3)', () => {
            assertEqual('job-queue', result.plugins.map(({ name }) => name).join(','));
            assertEqual('[]', JSON.stringify(result.config));
            assertEqual('JobQueueStore', result.cloudflare.durableObjects.map(({ className }) => className).join(','));
        });

        it('passes kixx-dev check, and kixx-dev routes ends without starting the queue', async () => {
            for (const command of [ 'check', 'routes' ]) {
                const { code, stderr } = await runKixxDev([ command, projectDirectory ]);

                assertEqual(0, code, stderr);
            }

            assertFalsy(readTree(projectDirectory).has('data/job-queue.sqlite'));
        }, TIMEOUT);

        it('leaves every file as it was when it is removed (PLUG-4)', async () => {
            const { remains } = await remove(projectDirectory, 'job-queue');

            assertEqual('JobQueueStore', remains.cloudflare.durableObjects.map(({ className }) => className).join(','));
            assertEqual('', compareTrees(original, readTree(projectDirectory)).join(','));
        }, TIMEOUT);
    });

    // DATA-5: Files is part of object-store, and works only beside doc-store.
    // Neither plugin depends on the other.
    describe('object-store and doc-store from the source payload', ({ before, it }) => {
        let mediaOnly;
        let withBoth;
        let withoutDocStore;

        // Node.js loads a project's routes once, so each state of the project
        // is a copy with a directory of its own.
        before(async () => {
            const payload = await locatePayload();

            mediaOnly = await makeProject(temporaryDirectory, 'my-files', { payload });
            withBoth = path.join(temporaryDirectory, 'my-files-with-both');
            withoutDocStore = path.join(temporaryDirectory, 'my-files-without-doc-store');

            await add(mediaOnly, 'object-store', payload);

            await fsp.cp(mediaOnly, withBoth, { recursive: true });
            await add(withBoth, 'doc-store', payload);

            await fsp.cp(withBoth, withoutDocStore, { recursive: true });
            await remove(withoutDocStore, 'doc-store');
        }, TIMEOUT);

        async function runOver(projectDirectory, command) {
            const { code, stdout, stderr } = await runKixxDev([ command, projectDirectory ]);
            assertEqual(0, code, stderr);
            return stdout;
        }

        it('has no /files route while doc-store is not installed (PLUG-3)', async () => {
            const routes = await runOver(mediaOnly, 'routes');

            assertMatches('/media/:filename', routes);
            assertMatches('/admin-api/v1/media', routes);
            assertFalsy(routes.includes('/files'));
        }, TIMEOUT);

        it('gains the /files route when doc-store is added, and passes kixx-dev check (PLUG-3)', async () => {
            const routes = await runOver(withBoth, 'routes');

            assertMatches('/files/:fileId', routes);
            assertMatches('/media/:filename', routes);
            await runOver(withBoth, 'check');
        }, TIMEOUT);

        it('lets doc-store be removed, and is as it was before (PLUG-4)', async () => {
            assertEqual('cloudflare-config.jsonc', compareTrees(readTree(mediaOnly), readTree(withoutDocStore)).join(','));

            const routes = await runOver(withoutDocStore, 'routes');

            assertMatches('/media/:filename', routes);
            assertFalsy(routes.includes('/files'));
            await runOver(withoutDocStore, 'check');
        }, TIMEOUT);
    });

    // CLI-5: the command, as a developer runs it, with the real loader.
    describe('kixx-dev add', ({ before, it }) => {
        let projectDirectory;
        let first;
        let installed;

        before(async () => {
            projectDirectory = await makeProject(temporaryDirectory, 'cli-site', { payload: await locatePayload() });
            first = await runKixxDev([ 'add', 'doc-store', projectDirectory, '--json' ]);
            installed = readTree(projectDirectory);
        }, TIMEOUT);

        it('installs the plugin, and reports it in the envelope and as text on stderr (PLUG-3)', () => {
            assertEqual(0, first.code, first.stderr);

            const envelope = JSON.parse(first.stdout);

            assertEqual(true, envelope.ok);
            assertEqual('add', envelope.command);
            assertEqual('doc-store', envelope.data.plugin);
            assertEqual('doc-store installed', envelope.data.plugins.map(({ name, action }) => `${ name } ${ action }`).join(','));
            assertEqual(
                'plugin,kixxVersion,plugins,files,config,cloudflare,secrets,migrations,nextSteps,warnings',
                Object.keys(envelope.data).join(','),
            );

            assertMatches(/^Installed the doc-store plugin for Kixx /, first.stderr);
            assertMatches('\n  installed  plugins/doc-store  (version ', first.stderr);
            assertMatches('\n    kixx-dev cloudflare provision -e production\n', first.stderr);
            assert(installed.has('plugins/doc-store/plugin.json'), 'the plugin is there');
        });

        it('changes nothing when it is run again, and exits 0', async () => {
            const again = await runKixxDev([ 'add', 'doc-store', projectDirectory ]);

            assertEqual(0, again.code, again.stderr);
            assertMatches(/^The "doc-store" plugin is already installed\. Nothing changed\.\n/, again.stdout);
            assertEqual('', compareTrees(installed, readTree(projectDirectory)).join(','));
        }, TIMEOUT);

        it('exits 2 for a plugin this kixx-dev doesn\'t carry', async () => {
            const { code, stderr } = await runKixxDev([ 'add', 'nope', projectDirectory ]);

            assertEqual(2, code);
            assertMatches('This kixx-dev has no plugin named "nope". It carries: ', stderr);
            assertEqual('', compareTrees(installed, readTree(projectDirectory)).join(','));
        }, TIMEOUT);

        it('lists the plugin\'s routes with kixx-dev routes', async () => {
            const { code, stdout, stderr } = await runKixxDev([ 'routes', projectDirectory ]);

            assertEqual(0, code, stderr);
            assertMatches('/admin-api/v1/migrations', stdout);
        }, TIMEOUT);
    });

    describe('addPlugin() in a project that does not target Cloudflare', ({ before, it }) => {
        const EDITED_FILE = 'kixx/tooling/mod.js';

        let payload;
        let projectDirectory;
        let recordedDigest;
        let result;

        before(async () => {
            payload = await locatePayload();
            projectDirectory = await makeProject(temporaryDirectory, 'node-only', { payload, cloudflare: false });

            // The developer edits a core file after the lockfile is written.
            recordedDigest = JSON.parse(await fsp.readFile(path.join(projectDirectory, 'kixx.lock.json'), 'utf8')).files[EDITED_FILE];
            await fsp.appendFile(path.join(projectDirectory, EDITED_FILE), '\n// Edited in the project.\n');

            result = await add(projectDirectory, 'doc-store', payload);
        }, TIMEOUT);

        it('installs the plugin and writes no Cloudflare config', () => {
            assertEqual('installed', result.plugins[0].action);
            assert(fs.existsSync(path.join(projectDirectory, 'plugins', 'doc-store', 'plugin.json')), 'the plugin is there');
            assertFalsy(fs.existsSync(path.join(projectDirectory, 'cloudflare-config.jsonc')));
            assertEqual('[]', JSON.stringify(result.config));
            assertEqual(
                [ ...GENERATED_FILE_NAMES, 'kixx.lock.json' ].join(','),
                result.files.map((file) => file.path).join(','),
            );
        });

        it('lists no Cloudflare step', () => {
            const printed = [ ...result.nextSteps, ...result.warnings ].join('\n');

            assertFalsy(printed.includes('kixx-dev cloudflare'), 'a provision step');
            assertFalsy(printed.includes('kixx-dev secrets'), 'a Worker secret step');
            assertMatches('git add plugins/doc-store ', printed);
        });

        // The lockfile is edited one plugin at a time, never rebuilt, so a
        // developer's edit still shows as a digest that differs from the file.
        it('leaves the stale digest of the edited core file as it was', async () => {
            const lockfile = JSON.parse(await fsp.readFile(path.join(projectDirectory, 'kixx.lock.json'), 'utf8'));
            const recomputed = await createLockfile({ directory: projectDirectory });

            assertEqual(recordedDigest, lockfile.files[EDITED_FILE]);
            assert(recordedDigest !== recomputed.files[EDITED_FILE], 'the file\'s digest is another now');
            assertEqual(JSON.stringify({ 'doc-store': { version: payload.version } }), JSON.stringify(lockfile.plugins));
        });
    });

    // PLUG-4: `remove` reverses `add`, and refuses while a plugin depends
    // on the plugin.
    describe('removePlugin() with a payload of fixture plugins', ({ before, it }) => {
        let payload;
        let projectDirectory;
        let scaffolded;
        let installed;

        before(async () => {
            const pluginsDirectory = path.join(temporaryDirectory, 'removable-plugins');

            await writeFiles(pluginsDirectory, { ...FIXTURE_PLUGIN_FILES, ...COUNTER_PLUGIN_FILES });

            payload = await createDirectoryPayload({
                roots: {
                    kixx: path.join(REPOSITORY_DIRECTORY, 'kixx'),
                    plugins: pluginsDirectory,
                    themes: path.join(REPOSITORY_DIRECTORY, 'themes'),
                    skeleton: path.join(REPOSITORY_DIRECTORY, 'devkit', 'templates', 'project'),
                },
            });

            await fsp.mkdir(path.join(temporaryDirectory, 'removal'));
            projectDirectory = await makeProject(path.join(temporaryDirectory, 'removal'), 'my-site', { payload });

            const created = await runKixxDev([ 'env', 'create', 'staging', projectDirectory, '--json' ]);

            assertEqual(0, created.code, created.stderr);

            scaffolded = readTree(projectDirectory);

            await add(projectDirectory, 'notes', payload);
            await add(projectDirectory, 'counter', payload);

            // What provisioning records for production: each resource's id.
            const configPath = path.join(projectDirectory, 'cloudflare-config.jsonc');
            const configText = await fsp.readFile(configPath, 'utf8');

            await fsp.writeFile(configPath, configText
                .replace('"namespaceName": "my-site-notes-kv-namespace"', '"namespaceName": "my-site-notes-kv-namespace",\n                    "namespaceId": "kv-id-production"')
                .replace('"databaseName": "my-site-store"', '"databaseName": "my-site-store",\n                "databaseId": "d1-id-production"'));

            installed = readTree(projectDirectory);
        }, TIMEOUT);

        it('refuses a plugin another installed plugin depends on, with force too, and changes nothing (PLUG-4)', async () => {
            const refuse = async (force) => await catchAsyncError(() => remove(projectDirectory, 'store', { force }));

            for (const force of [ false, true ]) {
                // eslint-disable-next-line no-await-in-loop
                const error = await refuse(force);
                const report = describeError(error);

                assertEqual('PluginInUseError', error.name);
                assertEqual('PluginInUse', report.code);
                assertEqual(30, report.exitCode);
                assertEqual(JSON.stringify({ plugin: 'store', dependents: [ 'notes' ] }), JSON.stringify(error.data));
                assertEqual('', compareTrees(installed, readTree(projectDirectory)).join(','));
            }
        }, TIMEOUT);

        it('refuses a plugin with an edited file, and changes nothing', async () => {
            const filepath = path.join(projectDirectory, 'plugins', 'counter', 'lib', 'counter-object.js');
            const original = await fsp.readFile(filepath);

            await fsp.appendFile(filepath, '// Edited in the project.\n');

            try {
                const before = readTree(projectDirectory);
                const error = await catchAsyncError(() => remove(projectDirectory, 'counter'));
                const report = describeError(error);

                assertEqual('PluginFilesEdited', report.code);
                assertEqual(31, report.exitCode);
                assertEqual(JSON.stringify({
                    plugin: 'counter',
                    changed: [ 'plugins/counter/lib/counter-object.js' ],
                    missing: [],
                    added: [],
                }), JSON.stringify(error.data));
                assertEqual('', compareTrees(before, readTree(projectDirectory)).join(','));
            } finally {
                await fsp.writeFile(filepath, original);
            }
        }, TIMEOUT);

        it('removes a plugin with a Durable Object class, and warns that Cloudflare won\'t drop the class', async () => {
            const result = await remove(projectDirectory, 'counter');

            assertEqual('counter', result.plugin);
            assertEqual('1.1.0', result.version);
            assertEqual(false, result.forced);
            assertEqual(2, result.removedFiles);
            assertFalsy(fs.existsSync(path.join(projectDirectory, 'plugins', 'counter')));

            assertEqual([
                'node-registry.generated.js updated',
                'cloudflare-registry.generated.js updated',
                'cloudflare-durable-objects.generated.js updated',
                'routes.generated.js unchanged',
                'example.env.secrets unchanged',
                'kixx.lock.json updated',
            ].join('\n'), result.files.map((file) => `${ file.path } ${ file.action }`).join('\n'));

            // The project's own merge: the default for every target, under
            // the one for Node.js.
            assertEqual(JSON.stringify({
                config: [],
                cloudflare: {
                    kvNamespaces: [],
                    d1Databases: [],
                    r2Buckets: [],
                    durableObjects: [ { className: 'CounterObject', config: 'COUNTER.durableObject' } ],
                },
                secrets: [],
                nodeDefaults: [ { key: 'COUNTER', value: { limit: 10, path: 'data/counter.sqlite' } } ],
            }), JSON.stringify(result.remains));

            const warnings = result.warnings.join('\n');

            assertMatches('The plugin declared the Durable Object class CounterObject.', warnings);
            assertMatches('Cloudflare\'s error 100402', warnings);
            assertFalsy(fs.readFileSync(path.join(projectDirectory, 'cloudflare-durable-objects.generated.js'), 'utf8').includes('CounterObject'));
        }, TIMEOUT);

        it('removes a plugin with a namespace and secrets, and lists what each environment records of them', async () => {
            const result = await remove(projectDirectory, 'notes');

            assertEqual('1.3.0', result.version);
            assertEqual(3, result.removedFiles);

            assertEqual(JSON.stringify({
                config: [
                    { file: 'cloudflare-config.jsonc', environment: 'production', key: 'NOTES' },
                    { file: 'cloudflare-config.jsonc', environment: 'staging', key: 'NOTES' },
                ],
                cloudflare: {
                    kvNamespaces: [
                        { config: 'NOTES.kvNamespace', environment: 'production', namespaceName: 'my-site-notes-kv-namespace', namespaceId: 'kv-id-production' },
                        { config: 'NOTES.kvNamespace', environment: 'staging', namespaceName: 'my-site-staging-notes-kv-namespace', namespaceId: null },
                    ],
                    d1Databases: [],
                    r2Buckets: [],
                    durableObjects: [],
                },
                secrets: [ 'NOTES_API_KEY', 'NOTES_WEBHOOK_KEY' ],
                nodeDefaults: [],
            }), JSON.stringify(result.remains));

            assertMatches('The plugin\'s secrets stay where you set them', result.warnings.join('\n'));
            assertMatches(
                '    git rm -r -q --cached --ignore-unmatch plugins/notes\n'
                + '    git add node-registry.generated.js cloudflare-registry.generated.js example.env.secrets kixx.lock.json\n'
                + '    git commit -m "Remove the notes plugin"',
                result.nextSteps.join('\n\n'),
            );
        }, TIMEOUT);

        // PLUG-5: nothing but the generated files takes a plugin out.
        it('leaves generated files the project\'s own generator would write again unchanged (PLUG-5)', async () => {
            assertEqual('', (await listDriftedFiles(projectDirectory)).join(','));
            assertFalsy(fs.readFileSync(path.join(projectDirectory, 'example.env.secrets'), 'utf8').includes('NOTES_API_KEY'));
        }, TIMEOUT);

        it('then removes the plugin it depended on, with its database, and the plugins directory', async () => {
            const result = await remove(projectDirectory, 'store');

            assertEqual(JSON.stringify([
                { config: 'STORE', environment: 'production', databaseName: 'my-site-store', databaseId: 'd1-id-production' },
                { config: 'STORE', environment: 'staging', databaseName: 'my-site-staging-store', databaseId: null },
            ]), JSON.stringify(result.remains.cloudflare.d1Databases));

            assertFalsy(fs.existsSync(path.join(projectDirectory, 'plugins')));
        }, TIMEOUT);

        it('leaves the project as it was before the plugins were added, but for the Cloudflare config (PLUG-4)', async () => {
            const removed = readTree(projectDirectory);

            assertEqual('cloudflare-config.jsonc', compareTrees(scaffolded, removed).join(','));
            assertEqual('', compareTrees(installed, removed).filter((name) => name === 'cloudflare-config.jsonc').join(','));

            assertEqual(
                serializeLockfile(await createLockfile({ directory: projectDirectory })),
                removed.get('kixx.lock.json').toString(),
            );
            assertEqual('', (await listDriftedFiles(projectDirectory)).join(','));
        }, TIMEOUT);

        it('passes kixx-dev check with the plugins removed', async () => {
            const { code, stderr } = await runKixxDev([ 'check', projectDirectory ]);

            assertEqual(0, code, stderr);
        }, TIMEOUT);

        it('refuses a plugin the project doesn\'t have', async () => {
            const error = await catchAsyncError(() => remove(projectDirectory, 'store'));

            assertEqual('UsageError', describeError(error).code);
            assertEqual('The project has no plugin named "store". It has no plugins.', error.message);
        }, TIMEOUT);
    });

    // PLUG-4: after `add` and `remove`, every file is what it was, but for
    // the resource names `add` wrote into the Cloudflare config.
    describe('removePlugin() with the source payload', ({ before, it }) => {
        const EDITED_FILE = 'kixx/tooling/mod.js';

        let payload;

        before(async () => {
            payload = await locatePayload();
        }, TIMEOUT);

        it('undoes add doc-store in a project that targets Cloudflare, but for the database names (PLUG-4)', async () => {
            const projectDirectory = await makeProject(temporaryDirectory, 'round-trip', { payload });
            const original = readTree(projectDirectory);

            await add(projectDirectory, 'doc-store', payload);

            const added = readTree(projectDirectory);
            const result = await remove(projectDirectory, 'doc-store');
            const removed = readTree(projectDirectory);

            assertEqual((await payload.listFiles('plugins/doc-store/')).length, result.removedFiles);
            assertEqual(payload.version, result.version);

            assertEqual('cloudflare-config.jsonc', compareTrees(original, removed).join(','));
            assert(added.get('cloudflare-config.jsonc').equals(removed.get('cloudflare-config.jsonc')), 'the config add wrote is kept');
            assertFalsy(fs.existsSync(path.join(projectDirectory, 'plugins')));

            assertEqual(
                JSON.stringify([ { config: 'DOCUMENT_STORE', environment: 'production', databaseName: 'round-trip-document-store', databaseId: null } ]),
                JSON.stringify(result.remains.cloudflare.d1Databases),
            );
            assertEqual(
                JSON.stringify([ { file: 'cloudflare-config.jsonc', environment: 'production', key: 'DOCUMENT_STORE' } ]),
                JSON.stringify(result.remains.config),
            );
            assertEqual(
                JSON.stringify([ { key: 'DOCUMENT_STORE', value: { path: 'data/document-store.sqlite' } } ]),
                JSON.stringify(result.remains.nodeDefaults),
            );

            assertEqual(
                serializeLockfile(await createLockfile({ directory: projectDirectory })),
                removed.get('kixx.lock.json').toString(),
            );

            // PLUG-5: the generated files alone took the plugin out.
            assertEqual('', (await listDriftedFiles(projectDirectory)).join(','));

            const routes = await runKixxDev([ 'routes', projectDirectory ]);

            assertEqual(0, routes.code, routes.stderr);
            assertFalsy(routes.stdout.includes('/admin-api/v1/migrations'), 'the plugin\'s routes are listed');
        }, TIMEOUT);

        it('undoes add doc-store in a project made for Node.js only, byte for byte', async () => {
            const projectDirectory = await makeProject(temporaryDirectory, 'node-round-trip', { payload, cloudflare: false });

            // The developer edits a core file after the lockfile is written.
            await fsp.appendFile(path.join(projectDirectory, EDITED_FILE), '\n// Edited in the project.\n');

            const original = readTree(projectDirectory);
            const recordedDigest = JSON.parse(original.get('kixx.lock.json').toString()).files[EDITED_FILE];

            await add(projectDirectory, 'doc-store', payload);

            const result = await remove(projectDirectory, 'doc-store');
            const removed = readTree(projectDirectory);

            assertEqual('', compareTrees(original, removed).join(','));
            assertFalsy(fs.existsSync(path.join(projectDirectory, 'plugins')));
            assertFalsy(fs.existsSync(path.join(projectDirectory, 'cloudflare-config.jsonc')));

            // The lockfile is edited one plugin at a time, never rebuilt, so
            // the developer's edit still shows as a digest that differs.
            const lockfile = JSON.parse(removed.get('kixx.lock.json').toString());
            const recomputed = await createLockfile({ directory: projectDirectory });

            assertEqual(recordedDigest, lockfile.files[EDITED_FILE]);
            assert(recordedDigest !== recomputed.files[EDITED_FILE], 'the file\'s digest is another now');
            assertEqual('{}', JSON.stringify(lockfile.plugins));

            assertEqual(
                JSON.stringify({ kvNamespaces: [], d1Databases: [], r2Buckets: [], durableObjects: [] }),
                JSON.stringify(result.remains.cloudflare),
            );
            assertEqual(
                [ ...GENERATED_FILE_NAMES, 'kixx.lock.json' ].join(','),
                result.files.map((file) => file.path).join(','),
            );

            const printed = [ ...result.nextSteps, ...result.warnings ].join('\n');

            assertFalsy(/Cloudflare resources|Worker/.test(printed), 'it speaks of Cloudflare');
            assertEqual('', (await listDriftedFiles(projectDirectory)).join(','));
        }, TIMEOUT);
    });

    // CLI-5: the command, as a developer runs it, with the real loader.
    describe('kixx-dev remove', ({ before, it }) => {
        let projectDirectory;
        let original;
        let edited;
        let removed;

        before(async () => {
            projectDirectory = await makeProject(temporaryDirectory, 'cli-removal', { payload: await locatePayload() });
            original = readTree(projectDirectory);

            const added = await runKixxDev([ 'add', 'doc-store', projectDirectory, '--json' ]);

            assertEqual(0, added.code, added.stderr);

            await fsp.appendFile(path.join(projectDirectory, 'plugins', 'doc-store', 'plugin.js'), '\n// Edited in the project.\n');

            edited = await runKixxDev([ 'remove', 'doc-store', projectDirectory, '--json' ]);
            removed = await runKixxDev([ 'remove', 'doc-store', '--force', projectDirectory, '--json' ]);
        }, TIMEOUT);

        it('exits 31 for an edited plugin, with the file as data on the envelope', () => {
            const envelope = JSON.parse(edited.stdout);

            assertEqual(31, edited.code);
            assertEqual(false, envelope.ok);
            assertEqual('remove', envelope.command);
            assertEqual('PluginFilesEdited', envelope.error.code);
            assertEqual(
                JSON.stringify({ plugin: 'doc-store', changed: [ 'plugins/doc-store/plugin.js' ], missing: [], added: [] }),
                JSON.stringify(envelope.data),
            );
            assertEqual('', edited.stderr);
        });

        it('removes it with --force, and reports it in the envelope and as text on stderr (PLUG-4)', () => {
            assertEqual(0, removed.code, removed.stderr);

            const envelope = JSON.parse(removed.stdout);

            assertEqual(true, envelope.ok);
            assertEqual('remove', envelope.command);
            assertEqual('doc-store', envelope.data.plugin);
            assertEqual(true, envelope.data.forced);
            assertEqual(
                'plugin,version,forced,removedFiles,files,remains,nextSteps,warnings',
                Object.keys(envelope.data).join(','),
            );

            assertMatches(/^Removed the doc-store plugin \(version /, removed.stderr);
            assertMatches('\n  removed    plugins/doc-store  (', removed.stderr);
            assertMatches('\nLeft in cloudflare-config.jsonc, where nothing reads it now:\n  environments.production.DOCUMENT_STORE\n', removed.stderr);
            assertMatches('\n    git commit -m "Remove the doc-store plugin"\n', removed.stderr);
        });

        it('leaves the project as it was before the add, but for the Cloudflare config', () => {
            assertEqual('cloudflare-config.jsonc', compareTrees(original, readTree(projectDirectory)).join(','));
            assertFalsy(fs.existsSync(path.join(projectDirectory, 'plugins')));
        });

        it('exits 2 when it is run again: the project no longer has the plugin', async () => {
            const { code, stderr } = await runKixxDev([ 'remove', 'doc-store', projectDirectory ]);

            assertEqual(2, code);
            assertMatches('The project has no plugin named "doc-store". It has no plugins.', stderr);
        }, TIMEOUT);

        it('no longer lists the plugin\'s routes with kixx-dev routes', async () => {
            const { code, stdout, stderr } = await runKixxDev([ 'routes', projectDirectory ]);

            assertEqual(0, code, stderr);
            assertFalsy(stdout.includes('/admin-api/v1/migrations'), 'the plugin\'s routes are listed');
        }, TIMEOUT);
    });
});
