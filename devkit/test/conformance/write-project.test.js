import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from '../../lib/vendor/kixx-assert/mod.js';
import commands, { groups } from '../../commands/index.js';
import { createLockfile, serializeLockfile } from '../../lib/lockfile/lockfile.js';
import { locatePayload } from '../../lib/payload/locate-payload.js';
import loadProjectTooling from '../../lib/project/load-project-tooling.js';
import runCli from '../../lib/run-cli.js';
import { writeProject } from '../../lib/scaffold/write-project.js';
import captureOutput from '../helpers/capture-output.js';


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

        it('writes the skeleton, core, the theme, the secrets file, the generated files, and the lockfile', async () => {
            const skeletonCount = (await payload.listFiles('skeleton/')).length;
            const coreCount = (await payload.listFiles('kixx/')).length;
            const themeCount = (await payload.listFiles('themes/2027/')).filter((name) => name !== 'themes/2027/README.md').length;

            assertEqual(skeletonCount + coreCount + themeCount + 1 + GENERATED_FILE_NAMES.length + 1, files.length);

            for (const name of [ '.gitignore', 'README.md', '.env.development.secrets', 'kixx.lock.json', ...GENERATED_FILE_NAMES ]) {
                assert(files.includes(name), `${ name } was written`);
            }
        });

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
});
