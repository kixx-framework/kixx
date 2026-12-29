import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import EnvCreateCommand from '../../../commands/env/create.js';
import commands, { groups } from '../../../commands/index.js';
import runCli from '../../../lib/run-cli.js';
import captureOutput from '../../helpers/capture-output.js';
import { parseJsonc } from '../../helpers/fake-parsers.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';
import { withTemporaryDirectory, writeProjectMarker } from '../../helpers/temporary-project.js';


const DEVKIT_DIRECTORY = fileURLToPath(new URL('../../../', import.meta.url));

const NODE_CONFIG = '{\n    "name": "my-site",\n    "environments": {\n        "production": {}\n    }\n}\n';
const EXAMPLE_ENV = 'TRUST_PROXY=false\n';

// A project with no plugins: its installation declares no resource of a
// plugin's.
const TOOLING = Object.freeze({
    tooling: { parseJsonc, readInstallation: async () => ({ kvNamespaces: [], d1Databases: [] }) },
    createProjectFileSystem: (directory) => ({ directory }),
});

// Runs the real command line in a temporary project that deploys to Node.js
// only, with a loader that hands over the stand-in parser.
async function runInProject(argv, fn) {
    return await withTemporaryDirectory(async (directory) => {
        const project = await writeProjectMarker(path.join(directory, 'project'));

        await fsp.writeFile(path.join(project, 'node-config.jsonc'), NODE_CONFIG);
        await fsp.writeFile(path.join(project, 'example.env'), EXAMPLE_ENV);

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
                return TOOLING;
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


describe('env create', ({ it }) => {

    it('is registered, loads the project\'s tooling, and takes a name, --branch, and --origin', () => {
        assertEqual(EnvCreateCommand, commands['env create']);
        assertEqual(true, EnvCreateCommand.requiresTooling);
        assertEqual('name', EnvCreateCommand.positionals.map(({ name }) => name).join(','));
        assertEqual('branch,origin', Object.keys(EnvCreateCommand.options).join(','));

        for (const option of Object.values(EnvCreateCommand.options)) {
            assertEqual('string', option.type);
            assertEqual(undefined, option.short);
        }
    });

    it('prints each file, the steps to take, and the note, and returns them as data', async () => {
        const output = captureOutput();
        const fileSystem = createMemoryFileSystem({
            '/site/node-config.jsonc': NODE_CONFIG,
            '/site/example.env': EXAMPLE_ENV,
        });

        const command = new EnvCreateCommand({ projectDirectory: '/site', tooling: TOOLING, output, fileSystem });
        const data = await command.run({ origin: 'https://staging.example.com' }, { name: 'staging' });

        assertEqual(
            [
                'Environment "staging": branch staging, site origin https://staging.example.com.',
                '',
                '  created    .kixx/config.json',
                '  updated    node-config.jsonc',
                '  created    .env.staging',
                '  created    .gitignore',
                '',
                'Next:',
                '',
                'Commit the changes:',
                '    git add .kixx/config.json node-config.jsonc .env.staging .gitignore',
                '    git commit -m "Set up the staging environment"',
                '',
                'Create the "staging" branch, unless it exists, and push it:',
                '    git branch staging',
                '    git push -u origin staging',
                '',
                'Make a deploy key and its hash. Keep the key in the KIXX_DEPLOY_KEY environment',
                'variable, or at app.environments.staging.deployKey in .kixx/secrets.json, and',
                'set the hash as DEPLOY_KEY_HASH in the server\'s secrets:',
                '    kixx-dev deploy-key generate',
                '',
                'Note: Committing these changes gives the project a new code fingerprint. An',
                'environment that is already running then refuses content-only publishes from the',
                'new commit until its code is deployed again. On Cloudflare, "kixx-dev deploy -e',
                '<environment>" does that. On a Node.js or Deno host, that means pre-staging the',
                'content under a new build id and restarting the server with it.',
                '',
            ].join('\n'),
            output.chunks.join(''),
        );

        assertEqual('name,branch,origin,files,nextSteps,warnings', Object.keys(data).join(','));
        assertEqual('staging', data.name);
        assertEqual('staging', data.branch);
        assertEqual('https://staging.example.com', data.origin);
        assertEqual(4, data.files.length);
        assertEqual(3, data.nextSteps.length);
        assertEqual(1, data.warnings.length);
    });

    it('keeps a command on one line, however long it is', async () => {
        const output = captureOutput();
        const fileSystem = createMemoryFileSystem({
            '/site/node-config.jsonc': NODE_CONFIG,
            '/site/cloudflare-config.jsonc': NODE_CONFIG,
            '/site/example.env': EXAMPLE_ENV,
        });

        const command = new EnvCreateCommand({ projectDirectory: '/site', tooling: TOOLING, output, fileSystem });

        await command.run({}, { name: 'a-long-environment-name-to-copy' });

        assertMatches(
            '\n    git add .kixx/config.json node-config.jsonc cloudflare-config.jsonc .env.a-long-environment-name-to-copy .gitignore\n',
            output.chunks.join(''),
        );
        assertMatches('a-long-environment-name-to-copy, no site origin recorded.\n', output.chunks.join(''));
        assertMatches('\n    kixx-dev env create a-long-environment-name-to-copy --origin <url>\n', output.chunks.join(''));
    });

    it('returns the documented data under --json, with the text on stderr', async () => {
        await runInProject([ 'env', 'create', 'staging', '--branch', 'next', '--json' ], async ({ code, stdout, stderr }, project) => {
            assertEqual(0, code, stderr);

            const envelope = JSON.parse(stdout);

            assertEqual(true, envelope.ok);
            assertEqual('env create', envelope.command);
            assertEqual(
                JSON.stringify({
                    name: 'staging',
                    branch: 'next',
                    origin: null,
                    files: [
                        { path: '.kixx/config.json', action: 'created' },
                        { path: 'node-config.jsonc', action: 'updated' },
                        { path: '.env.staging', action: 'created' },
                        { path: '.gitignore', action: 'created' },
                    ],
                }),
                JSON.stringify({ ...envelope.data, nextSteps: undefined, warnings: undefined }),
            );
            assert(envelope.data.nextSteps.every((step) => typeof step === 'string'), 'nextSteps holds text');
            assertMatches(/^Commit the changes:\n {4}git add /, envelope.data.nextSteps[0]);
            assertMatches('a new code fingerprint', envelope.data.warnings[0]);

            assertMatches('Environment "staging": branch next, no site origin recorded.', stderr);

            assertEqual(
                '.env.staging,.gitignore,.kixx/config.json,example.env,kixx/plugin.json,node-config.jsonc',
                (await listFiles(project)).join(','),
            );
            assertEqual(
                '{"app":{"environments":{"staging":{"branch":"next"}}}}',
                JSON.stringify(JSON.parse(await fsp.readFile(path.join(project, '.kixx', 'config.json'), 'utf8'))),
            );
        });
    });

    it('exits 2 and writes nothing for a usage error', async () => {
        const commandLines = [
            [ 'env', 'create', 'development' ],
            [ 'env', 'create', 'Staging' ],
            [ 'env', 'create', 'staging', '--branch', 'a..b' ],
            [ 'env', 'create', 'staging', '--origin', 'https://user:secret@staging.example.com' ],
            [ 'env', 'create', 'staging', '--origin', 'https://staging.example.com/path' ],
        ];

        for (const argv of commandLines) {
            // eslint-disable-next-line no-await-in-loop
            await runInProject([ ...argv, '--json' ], async ({ code, stdout }, project) => {
                const envelope = JSON.parse(stdout);

                assertEqual(2, code, argv.join(' '));
                assertEqual('UsageError', envelope.error.code);
                assert(!envelope.error.message.includes('secret'), envelope.error.message);
                assertEqual('example.env,kixx/plugin.json,node-config.jsonc', (await listFiles(project)).join(','));
            });
        }
    });

    it('exits 2 for a missing name', async () => {
        const { code, stderr } = await runInProject([ 'env', 'create' ]);

        assertEqual(2, code);
        assertMatches('Missing required argument <name>', stderr);
    });

    it('has help as text and as data', async () => {
        const text = await runInProject([ 'env', 'create', '--help' ]);
        const json = await runInProject([ 'env', 'create', '--help', '--json' ]);

        assertEqual(0, text.code);
        assertMatches('Usage: kixx-dev env create [options] <name> [directory]', text.stdout);
        assertMatches('--branch', text.stdout);
        assertMatches('--origin', text.stdout);
        assert(!text.stdout.includes('Not available'), text.stdout);

        const { data } = JSON.parse(json.stdout);

        assertEqual(0, json.code);
        assertEqual(true, data.available);
        assertEqual(true, data.requiresProject);
        assertEqual('branch,origin', data.options.map(({ name }) => name).join(','));
        assertEqual('name,directory', data.positionals.map(({ name }) => name).join(','));
    });

    // OP3: it writes files, and creating or pushing a branch stays the
    // developer's call.
    it('runs no git command: neither module can start a process', async () => {
        for (const pathname of [ 'commands/env/create.js', 'lib/environments/create-environment.js', 'lib/jsonc/edit-jsonc.js' ]) {
            // eslint-disable-next-line no-await-in-loop
            const text = await fsp.readFile(path.join(DEVKIT_DIRECTORY, pathname), 'utf8');

            assert(!/run-process|child_process|scaffold\/git|lib\/git\//.test(text), `${ pathname } can run a process`);
        }
    });
});
