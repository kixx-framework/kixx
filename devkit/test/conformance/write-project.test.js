import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from '../../lib/vendor/kixx-assert/mod.js';
import commands, { groups } from '../../commands/index.js';
import { createLockfile, serializeLockfile } from '../../lib/lockfile/lockfile.js';
import { locatePayload } from '../../lib/payload/locate-payload.js';
import loadProjectTooling from '../../lib/project/load-project-tooling.js';
import runCli from '../../lib/run-cli.js';
import { writeProject } from '../../lib/scaffold/write-project.js';
import captureOutput from '../helpers/capture-output.js';
import { parseJsonc } from '../../../kixx/config/parse-jsonc.js';


// Copying the payload and importing core takes longer than the 1000ms
// default on a busy machine.
const TIMEOUT = { timeout: 20000 };

const GENERATED_FILE_NAMES = [
    'cloudflare-durable-objects.generated.js',
    'cloudflare-registry.generated.js',
    'example.env.secrets',
    'node-registry.generated.js',
    'routes.generated.js',
];

const SETTINGS_FILE = '.kixx/config.json';

const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../../../', import.meta.url));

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

// What `kixx-dev new` writes, from this repository's payload with the real
// loader (SCAF-5, A-ONE-WRITER).
describe('writeProject with the source payload', ({ before, after, describe }) => {
    let temporaryDirectory;
    let payload;

    before(async () => {
        temporaryDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-write-project-'));
        payload = await locatePayload();
    });

    after(async () => {
        await fsp.rm(temporaryDirectory, { recursive: true, force: true });
    });

    describe('for Cloudflare and Node.js', ({ before, it }) => {
        let projectDirectory;
        let files;

        before(async () => {
            projectDirectory = path.join(temporaryDirectory, 'my-site');
            await fsp.mkdir(projectDirectory);

            ({ files } = await writeProject({
                payload,
                targetDirectory: projectDirectory,
                name: 'my-site',
                targets: { cloudflare: true },
                theme: '2027',
            }));
        }, TIMEOUT);

        it('writes every file it lists, and nothing else', () => {
            assertEqual(listFiles(projectDirectory).join('\n'), files.join('\n'));
        });

        it('writes the skeleton, core, the theme, the secrets file, the settings file, the generated files, and the lockfile', async () => {
            const skeletonCount = (await payload.listFiles('skeleton/')).length;
            const coreCount = (await payload.listFiles('kixx/')).length;
            const themeCount = (await payload.listFiles('themes/2027/')).filter((name) => name !== 'themes/2027/README.md').length;

            assertEqual(skeletonCount + coreCount + themeCount + 2 + GENERATED_FILE_NAMES.length + 1, files.length);

            for (const name of [ '.gitignore', 'README.md', '.env.development.secrets', SETTINGS_FILE, 'kixx.lock.json', ...GENERATED_FILE_NAMES ]) {
                assert(files.includes(name), `${ name } was written`);
            }
        });

        it('writes .kixx/config.json, which maps production to main (GIT-2)', async () => {
            const settings = JSON.parse(await fsp.readFile(path.join(projectDirectory, SETTINGS_FILE), 'utf8'));

            assertEqual('{"app":{"environments":{"production":{"branch":"main"}}}}', JSON.stringify(settings));
        });

        it('lists production on main with kixx-dev env list', async () => {
            const { code, stdout, stderr } = await runKixxDev([ 'env', 'list', projectDirectory, '--json' ]);

            assertEqual(0, code, stderr);
            assertEqual(
                JSON.stringify([ { name: 'production', branch: 'main', origin: null } ]),
                JSON.stringify(JSON.parse(stdout).data.environments),
            );
        }, TIMEOUT);

        it('substitutes the project name', async () => {
            const read = (name) => fsp.readFile(path.join(projectDirectory, name), 'utf8');

            assertMatches(/^# my-site\n/, await read('README.md'));
            assertMatches('"name": "my-site"', await read('node-config.jsonc'));
            assertMatches('name: \'my-site\'', await read('virtual-hosts.js'));
            assertMatches('"WORKER": { "name": "my-site" }', await read('cloudflare-config.jsonc'));
            assertMatches('"namespaceName": "my-site-key-value-store"', await read('cloudflare-config.jsonc'));
            assertMatches('"namespaceName": "my-site-content-store"', await read('cloudflare-config.jsonc'));
        });

        it('passes kixx-dev check', async () => {
            const { code, stdout, stderr } = await runKixxDev([ 'check', projectDirectory ]);

            assertEqual(0, code, stderr);
            assertMatches('1 page:\n  /\n', stdout);
            assertMatches(/\nNo problems found\.\n$/, stdout);
        }, TIMEOUT);

        it('renders / with the theme\'s home page', async () => {
            const { code, stdout, stderr } = await runKixxDev([ 'render', '/', projectDirectory ]);

            assertEqual(0, code, stderr);
            assertMatches('<title>A Kixx App</title>', stdout);
            assertMatches('CSS Zen Garden', stdout);
        }, TIMEOUT);

        it('writes a lockfile equal to one recomputed over the project, covering all of core', async () => {
            const text = await fsp.readFile(path.join(projectDirectory, 'kixx.lock.json'), 'utf8');
            const lockfile = JSON.parse(text);

            assertEqual(serializeLockfile(await createLockfile({ directory: projectDirectory })), text);
            assertEqual(payload.version, lockfile.kixx.version);
            assertEqual('{}', JSON.stringify(lockfile.plugins));
            assertEqual(
                (await payload.listFiles('kixx/')).join(','),
                Object.keys(lockfile.files).join(','),
            );
        });
    });

    describe('for Node.js only (OP1)', ({ before, it }) => {
        let projectDirectory;
        let files;

        before(async () => {
            projectDirectory = path.join(temporaryDirectory, 'node-only');
            await fsp.mkdir(projectDirectory);

            ({ files } = await writeProject({
                payload,
                targetDirectory: projectDirectory,
                name: 'node-only',
                targets: { cloudflare: false },
                theme: '2027',
            }));
        }, TIMEOUT);

        it('has no Cloudflare entry point or config', () => {
            assertFalsy(files.includes('cloudflare-server.js'));
            assertFalsy(files.includes('cloudflare-config.jsonc'));
            assertFalsy(fs.existsSync(path.join(projectDirectory, 'cloudflare-server.js')));
            assertFalsy(fs.existsSync(path.join(projectDirectory, 'cloudflare-config.jsonc')));
        });

        it('has the settings file', () => {
            assert(files.includes(SETTINGS_FILE));
            assert(fs.existsSync(path.join(projectDirectory, SETTINGS_FILE)));
        });

        it('still generates both targets\' registries', () => {
            for (const name of GENERATED_FILE_NAMES) {
                assert(files.includes(name), `${ name } was written`);
            }
        });

        it('passes kixx-dev check', async () => {
            const { code, stderr } = await runKixxDev([ 'check', projectDirectory ]);

            assertEqual(0, code, stderr);
        }, TIMEOUT);
    });

    // PLUG-3, SCAF-4: a preset is `new` plus its plugins. The writer installs
    // a plugin from the payload as `kixx-dev add` does.
    describe('with the doc-store plugin', ({ before, it }) => {
        let projectDirectory;
        let files;

        before(async () => {
            projectDirectory = path.join(temporaryDirectory, 'my-docs');
            await fsp.mkdir(projectDirectory);

            ({ files } = await writeProject({
                payload,
                targetDirectory: projectDirectory,
                name: 'my-docs',
                targets: { cloudflare: true },
                theme: '2027',
                plugins: [ 'doc-store' ],
            }));
        }, TIMEOUT);

        it('writes every file it lists, and nothing else', () => {
            assertEqual(listFiles(projectDirectory).join('\n'), files.join('\n'));
        });

        it('writes plugins/doc-store/ equal to the repository\'s, file for file (PLUG-3)', () => {
            const source = path.join(REPOSITORY_DIRECTORY, 'plugins', 'doc-store');
            const installed = path.join(projectDirectory, 'plugins', 'doc-store');

            assertEqual(listFiles(source).join('\n'), listFiles(installed).join('\n'));
            assertEqual('doc-store', fs.readdirSync(path.join(projectDirectory, 'plugins')).join(','));

            for (const name of listFiles(source)) {
                assert(
                    fs.readFileSync(path.join(source, name)).equals(fs.readFileSync(path.join(installed, name))),
                    `plugins/doc-store/${ name } differs from the repository's`,
                );
            }
        });

        // PLUG-5: the entry points import the generated files, which name it.
        it('generates files that register the plugin', async () => {
            const read = (name) => fsp.readFile(path.join(projectDirectory, name), 'utf8');

            assertMatches('./plugins/doc-store/adapters/node/plugin.js', await read('node-registry.generated.js'));
            assertMatches('./plugins/doc-store/adapters/cloudflare/plugin.js', await read('cloudflare-registry.generated.js'));
            assertMatches('./plugins/doc-store/routes.js', await read('routes.generated.js'));
        });

        it('names the document store\'s database after the project, and writes nothing else of its block', async () => {
            const config = parseJsonc(await fsp.readFile(path.join(projectDirectory, 'cloudflare-config.jsonc'), 'utf8'));

            assertEqual('production', Object.keys(config.environments).join(','));
            assertEqual(
                JSON.stringify({ databaseName: 'my-docs-document-store' }),
                JSON.stringify(config.environments.production.DOCUMENT_STORE),
            );
        });

        it('writes a lockfile that records the plugin and equals one recomputed over the project', async () => {
            const text = await fsp.readFile(path.join(projectDirectory, 'kixx.lock.json'), 'utf8');
            const lockfile = JSON.parse(text);

            assertEqual(serializeLockfile(await createLockfile({ directory: projectDirectory })), text);
            assertEqual(JSON.stringify({ 'doc-store': { version: payload.version } }), JSON.stringify(lockfile.plugins));
            assertEqual(
                (await payload.listFiles('plugins/doc-store/')).join(','),
                Object.keys(lockfile.files).filter((name) => name.startsWith('plugins/')).join(','),
            );
        });

        it('passes kixx-dev check, and lists the plugin\'s routes', async () => {
            const check = await runKixxDev([ 'check', projectDirectory ]);

            assertEqual(0, check.code, check.stderr);

            const routes = await runKixxDev([ 'routes', projectDirectory ]);

            assertEqual(0, routes.code, routes.stderr);
            assertMatches('/admin-api/v1/migrations', routes.stdout);
        }, TIMEOUT);
    });

    // A new project already records production on main and ignores the rest
    // of .kixx/, so the first `env create production --origin` has only the
    // origin to add, and the `.env` file to make.
    describe('then kixx-dev env create production --origin', ({ before, it }) => {
        const UNTOUCHED_FILE_NAMES = [ '.gitignore', 'node-config.jsonc', 'cloudflare-config.jsonc' ];

        let projectDirectory;
        let original;
        let created;

        const read = (name) => fsp.readFile(path.join(projectDirectory, name), 'utf8');

        before(async () => {
            projectDirectory = path.join(temporaryDirectory, 'with-origin');
            await fsp.mkdir(projectDirectory);

            await writeProject({
                payload,
                targetDirectory: projectDirectory,
                name: 'with-origin',
                targets: { cloudflare: true },
                theme: '2027',
            });

            original = new Map();

            for (const name of [ SETTINGS_FILE, ...UNTOUCHED_FILE_NAMES ]) {
                // eslint-disable-next-line no-await-in-loop
                original.set(name, await read(name));
            }

            created = await runKixxDev([ 'env', 'create', 'production', '--origin', 'https://www.example.com', projectDirectory, '--json' ]);
        }, TIMEOUT);

        it('reports the settings file updated, .env.production created, and the rest unchanged', () => {
            assertEqual(0, created.code, created.stderr);

            assertEqual(
                [
                    '.kixx/config.json updated',
                    'node-config.jsonc unchanged',
                    'cloudflare-config.jsonc unchanged',
                    '.env.production created',
                    '.gitignore unchanged',
                ].join('\n'),
                JSON.parse(created.stdout).data.files.map(({ path: pathname, action }) => `${ pathname } ${ action }`).join('\n'),
            );
        });

        it('adds the origin member to .kixx/config.json and changes no other byte', async () => {
            const branchLine = '                "branch": "main"\n';

            assertEqual(1, original.get(SETTINGS_FILE).split(branchLine).length - 1);
            assertEqual(
                original.get(SETTINGS_FILE).replace(
                    branchLine,
                    '                "branch": "main",\n                "origin": "https://www.example.com"\n',
                ),
                await read(SETTINGS_FILE),
            );
        });

        it('leaves .gitignore and the config files byte for byte', async () => {
            for (const name of UNTOUCHED_FILE_NAMES) {
                // eslint-disable-next-line no-await-in-loop
                assertEqual(original.get(name), await read(name), name);
            }
        });

        it('creates .env.production as a copy of example.env', async () => {
            assertEqual(await read('example.env'), await read('.env.production'));
        });
    });
});
