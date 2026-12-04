import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import EnvListCommand from '../../../commands/env/list.js';
import commands, { groups } from '../../../commands/index.js';
import runCli from '../../../lib/run-cli.js';
import captureOutput from '../../helpers/capture-output.js';
import { withTemporaryDirectory, writeProjectMarker } from '../../helpers/temporary-project.js';


const DEPLOY_KEY = 'kdk_0123456789abcdef0123456789abcdef0123456789abcdef';

// Runs the real command line in a temporary project with the given settings
// files. The tooling loader fails the test if it is called.
async function runInProject(argv, files) {
    return await withTemporaryDirectory(async (directory) => {
        const project = await writeProjectMarker(path.join(directory, 'project'));
        const home = path.join(directory, 'home');

        await fsp.mkdir(path.join(project, '.kixx'), { recursive: true });
        await fsp.mkdir(path.join(home, '.kixx'), { recursive: true });

        for (const [ pathname, data ] of Object.entries(files ?? {})) {
            const filepath = pathname.startsWith('~/') ? path.join(home, pathname.slice(2)) : path.join(project, pathname);

            // eslint-disable-next-line no-await-in-loop
            await fsp.writeFile(filepath, JSON.stringify(data));
        }

        const stdout = captureOutput();
        const stderr = captureOutput();

        const code = await runCli({
            argv,
            cwd: project,
            homeDirectory: home,
            stdout,
            stderr,
            commands,
            groups,
            version: '7.0.0',
            loadProjectTooling() {
                throw new Error('the tooling loader was called');
            },
        });

        return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };
    });
}


describe('env list', ({ it }) => {

    it('is registered, needs a project, and takes no options and no tooling', () => {
        assertEqual(EnvListCommand, commands['env list']);
        assertEqual(true, EnvListCommand.requiresProject);
        assertEqual(undefined, EnvListCommand.requiresTooling);
        assertEqual(undefined, EnvListCommand.options);
        assertEqual(undefined, EnvListCommand.positionals);
    });

    it('prints one line for each environment and returns them as data', async () => {
        const output = captureOutput();
        const config = {
            app: {
                environments: {
                    staging: { branch: 'staging' },
                    production: { branch: 'main', origin: 'https://www.example.com' },
                    preview: { origin: 'https://preview.example.com' },
                },
            },
        };

        const data = await new EnvListCommand({ config, output }).run({}, {});

        assertEqual(
            [
                'NAME        BRANCH              SITE ORIGIN',
                'production  main                https://www.example.com',
                'preview     no branch recorded  https://preview.example.com',
                'staging     staging             no site origin recorded',
                '',
            ].join('\n'),
            output.chunks.join(''),
        );
        assertEqual(
            JSON.stringify({
                environments: [
                    { name: 'production', branch: 'main', origin: 'https://www.example.com' },
                    { name: 'preview', branch: null, origin: 'https://preview.example.com' },
                    { name: 'staging', branch: 'staging', origin: null },
                ],
            }),
            JSON.stringify(data),
        );
    });

    it('lists production on main in a project with no settings', async () => {
        const { code, stdout, stderr } = await runInProject([ 'env', 'list' ]);

        assertEqual(0, code, stderr);
        assertEqual('NAME        BRANCH  SITE ORIGIN\nproduction  main    no site origin recorded\n', stdout);
        assertEqual('', stderr);
    });

    it('lists the merged settings of both layers under --json, with the text on stderr', async () => {
        const { code, stdout, stderr } = await runInProject([ 'env', 'list', '--json' ], {
            '~/.kixx/config.json': { app: { environments: { staging: { branch: 'home-branch', origin: 'https://staging.example.com' } } } },
            '.kixx/config.json': { app: { environments: { production: { origin: 'https://www.example.com' }, staging: { branch: 'staging' } } } },
        });

        assertEqual(0, code, stderr);
        assertEqual(
            JSON.stringify({
                ok: true,
                command: 'env list',
                data: {
                    environments: [
                        { name: 'production', branch: 'main', origin: 'https://www.example.com' },
                        { name: 'staging', branch: 'staging', origin: 'https://staging.example.com' },
                    ],
                },
            }),
            stdout.trimEnd(),
        );
        assertMatches(/^NAME {8}BRANCH {3}SITE ORIGIN\n/, stderr);
    });

    it('never lists development, and never prints a secret', async () => {
        const { code, stdout, stderr } = await runInProject([ 'env', 'list' ], {
            '.kixx/config.json': { app: { environments: { development: { branch: 'main', origin: 'http://localhost:3000' } } } },
            '.kixx/secrets.json': { app: { environments: { production: { deployKey: DEPLOY_KEY } } } },
        });

        assertEqual(0, code, stderr);
        assert(!stdout.includes('development') && !stdout.includes('localhost'), stdout);
        assert(!stdout.includes(DEPLOY_KEY) && !stderr.includes(DEPLOY_KEY), 'prints no deploy key');
    });

    it('shows a bad recorded branch or origin as it is, and exits 0', async () => {
        const { code, stdout, stderr } = await runInProject([ 'env', 'list', '--json' ], {
            '.kixx/config.json': { app: { environments: { production: { branch: '--upload-pack=x', origin: 'not a url' } } } },
        });

        const [ production ] = JSON.parse(stdout).data.environments;

        assertEqual(0, code, stderr);
        assertEqual('--upload-pack=x', production.branch);
        assertEqual('not a url', production.origin);
    });

    it('has help as text and as data', async () => {
        const text = await runInProject([ 'env', 'list', '--help' ]);
        const json = await runInProject([ 'env', 'list', '--help', '--json' ]);

        assertEqual(0, text.code);
        assertMatches('Usage: kixx-dev env list [options] [directory]', text.stdout);
        assert(!text.stdout.includes('Not available'), text.stdout);

        const { data } = JSON.parse(json.stdout);

        assertEqual(0, json.code);
        assertEqual('env list', data.name);
        assertEqual(true, data.available);
        assertEqual(true, data.requiresProject);
        assertEqual(0, data.options.length);
        assertEqual('directory', data.positionals.map(({ name }) => name).join(','));
    });
});
