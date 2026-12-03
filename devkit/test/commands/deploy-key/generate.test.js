import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import DeployKeyGenerateCommand from '../../../commands/deploy-key/generate.js';
import commands, { groups } from '../../../commands/index.js';
import { UnsupportedProjectVersionError } from '../../../lib/project/project-version.js';
import runCli from '../../../lib/run-cli.js';
import captureOutput from '../../helpers/capture-output.js';
import { withTemporaryDirectory, writeProjectMarker } from '../../helpers/temporary-project.js';


// A made-up pair in the shape core's generateDeployKey() resolves.
const KEY = `kxdk_${ '0123456789abcdef'.repeat(4) }`;
const HASH = 'fedcba9876543210'.repeat(4);

// The tooling bag, with only what the command uses.
function makeTooling(generateDeployKey) {
    const calls = [];

    return {
        calls,
        async loadDeployKey() {
            calls.push('loadDeployKey');

            return {
                generateDeployKey: generateDeployKey ?? (async () => {
                    calls.push('generateDeployKey');
                    return { key: KEY, hash: HASH };
                }),
            };
        },
    };
}

function countOccurrences(text, part) {
    return text.split(part).length - 1;
}

// Runs the real command line in a temporary project with a fake loader.
async function runInProject(argv, tooling, fn) {
    return await withTemporaryDirectory(async (directory) => {
        const project = await writeProjectMarker(path.join(directory, 'project'));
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
                return tooling;
            },
        });

        const result = { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };

        return fn ? await fn(result, directory) : result;
    });
}

async function listFiles(directory) {
    const entries = await fsp.readdir(directory, { withFileTypes: true, recursive: true });

    return entries
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
        .sort();
}


describe('deploy-key generate', ({ it }) => {

    it('is registered, loads the project\'s tooling, and takes no options and no arguments', () => {
        assertEqual(DeployKeyGenerateCommand, commands['deploy-key generate']);
        assertEqual(true, DeployKeyGenerateCommand.requiresTooling);
        assertEqual(undefined, DeployKeyGenerateCommand.options);
        assertEqual(undefined, DeployKeyGenerateCommand.positionals);
        assertEqual(undefined, DeployKeyGenerateCommand.requiredConfig);
        assertEqual(undefined, DeployKeyGenerateCommand.requiredSecrets);
    });

    it('prints the key once and the hash once, each on a line of its own, and says where each goes', async () => {
        const output = captureOutput();
        const tooling = makeTooling();

        const data = await new DeployKeyGenerateCommand({ tooling, output }).run({}, {});
        const text = output.chunks.join('');

        assertEqual(1, countOccurrences(text, KEY));
        assertEqual(1, countOccurrences(text, HASH));

        assertEqual(
            [
                'The deploy key. It is shown this once and is not saved anywhere:',
                '',
                `    ${ KEY }`,
                '',
                'Its hash, which is the server\'s DEPLOY_KEY_HASH:',
                '',
                `    ${ HASH }`,
                '',
                'Where each goes:',
                '',
                '- The key: where kixx-dev reads it. Either the KIXX_DEPLOY_KEY environment',
                '  variable, such as a CI secret, or app.environments.<env>.deployKey in',
                '  .kixx/secrets.json, which git must ignore.',
                '- The hash: the server\'s secrets, as DEPLOY_KEY_HASH. On a Node.js or Deno host',
                '  that is the .env.<env>.secrets file.',
                '',
            ].join('\n'),
            text,
        );

        assertEqual(JSON.stringify({ key: KEY, hash: HASH }), JSON.stringify(data));
        assertEqual('loadDeployKey,generateDeployKey', tooling.calls.join(','));
    });

    it('names no command that is not available as the next step', async () => {
        const output = captureOutput();

        await new DeployKeyGenerateCommand({ tooling: makeTooling(), output }).run({}, {});

        const text = output.chunks.join('');

        assert(!text.includes('rotate'), text);
        assert(!text.includes('provision'), text);
    });

    it('writes nothing to its output under --json, and returns the key and the hash', async () => {
        const output = captureOutput();

        const data = await new DeployKeyGenerateCommand({ tooling: makeTooling(), output, json: true }).run({}, {});

        assertEqual(0, output.chunks.length);
        assertEqual(JSON.stringify({ key: KEY, hash: HASH }), JSON.stringify(data));
    });

    it('puts the key in the envelope alone under --json', async () => {
        const { code, stdout, stderr } = await runInProject([ 'deploy-key', 'generate', '--json' ], makeTooling());

        assertEqual(0, code, stderr);
        assertEqual(
            JSON.stringify({ ok: true, command: 'deploy-key generate', data: { key: KEY, hash: HASH } }),
            stdout.trimEnd(),
        );
        assertEqual('', stderr);
    });

    it('prints the key to stdout alone in text mode, and writes no file', async () => {
        await runInProject([ 'deploy-key', 'generate' ], makeTooling(), async ({ code, stdout, stderr }, directory) => {
            assertEqual(0, code, stderr);
            assertEqual(1, countOccurrences(stdout, KEY));
            assertEqual('', stderr);
            assertEqual('project/kixx/plugin.json', (await listFiles(directory)).join(','));
        });
    });

    it('exits 3 when the project\'s Kixx has no generateDeployKey()', async () => {
        const tooling = {
            async loadDeployKey() {
                throw new UnsupportedProjectVersionError('The project\'s kixx/deploy-key/mod.js does not export generateDeployKey()');
            },
        };

        const { code, stdout } = await runInProject([ 'deploy-key', 'generate', '--json' ], tooling);
        const envelope = JSON.parse(stdout);

        assertEqual(3, code);
        assertEqual('UnsupportedProjectVersion', envelope.error.code);
        assertMatches('generateDeployKey()', envelope.error.message);
    });

    it('treats a result that is not a key and a hash as a defect, and prints none of it', async () => {
        const results = [
            { key: KEY, hash: 'not-a-hash' },
            { key: KEY, hash: HASH.toUpperCase() },
            { key: KEY },
            { key: '', hash: HASH },
            { key: 7, hash: HASH },
            null,
        ];

        for (const result of results) {
            // eslint-disable-next-line no-await-in-loop
            const { code, stdout, stderr } = await runInProject([ 'deploy-key', 'generate' ], makeTooling(async () => result));

            assertEqual(1, code, JSON.stringify(result));
            assertEqual('', stdout);
            assertMatches('generateDeployKey() did not resolve a key and a 64-character lowercase hex hash', stderr);
            assert(!stderr.includes(KEY) && !stderr.toLowerCase().includes(HASH), 'the defect printed what was made');
        }
    });

    it('has help that works outside a project', async () => {
        await withTemporaryDirectory(async (directory) => {
            const stdout = captureOutput();
            const stderr = captureOutput();

            const code = await runCli({
                argv: [ 'deploy-key', 'generate', '--help' ],
                cwd: directory,
                homeDirectory: directory,
                stdout,
                stderr,
                commands,
                groups,
                loadProjectTooling() {
                    throw new Error('the tooling loader was called');
                },
            });

            assertEqual(0, code);
            assertMatches('Usage: kixx-dev deploy-key generate [options] [directory]', stdout.chunks.join(''));
            assert(!stdout.chunks.join('').includes('Not available'), stdout.chunks.join(''));
        });
    });
});
