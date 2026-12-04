import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../lib/vendor/kixx-assert/mod.js';
import fileSystem from '../../lib/file-system.js';
import { createLockfile, serializeLockfile } from '../../lib/lockfile/lockfile.js';
import { withTemporaryDirectory } from '../helpers/temporary-project.js';


// `kixx-dev new` from source, in a child process, with real git and no
// install (SCAF-1, SCAF-6, SCAF-7, SCAF-8). The suite runs once on Node.js
// and once on Deno; on Deno the child gets exactly the installed
// permissions. Real installs run only in CI.
const ENTRY_POINT = fileURLToPath(new URL('../../kixx-dev.js', import.meta.url));
const DENO_RUN_ARGS = [ 'run', '-RWNE', '--allow-sys=homedir', '--allow-run', '--no-prompt' ];

const CHILD_TIMEOUT = 60000;
const TEST_TIMEOUT = { timeout: 120000 };


describe('kixx-dev new, end to end with real git', ({ it }) => {

    it('writes a committed project that checks and renders, and refuses to write it twice', async () => {
        await withTemporaryDirectory(async (directory) => {
            const env = await isolatedGitEnvironment(directory);
            const projectDirectory = path.join(directory, 'site');

            const created = await runEntryPoint([ 'new', projectDirectory, '--yes', '--no-install', '--json' ], { env, cwd: directory });

            assertEqual(0, created.code, created.stderr);
            assertMatches(/^[^\n]+\n$/, created.stdout);

            const envelope = JSON.parse(created.stdout);

            assertEqual(true, envelope.ok);
            assertEqual('new', envelope.command);
            assertEqual(projectDirectory, envelope.data.directory);
            assertEqual('site', envelope.data.name);
            assertEqual('both', envelope.data.targets);
            assertEqual(false, envelope.data.install.ran);
            assertEqual(null, envelope.data.git.remote);
            assert(envelope.data.files.includes('kixx.lock.json'), 'lists the lockfile');

            // One commit, on main, holding everything.
            assertEqual('main', (await git([ 'branch', '--show-current' ], projectDirectory, env)).trim());
            assertEqual('1', (await git([ 'rev-list', '--count', 'HEAD' ], projectDirectory, env)).trim());
            assertEqual(envelope.data.git.commit, (await git([ 'rev-parse', 'HEAD' ], projectDirectory, env)).trim());
            assertEqual('', await git([ 'status', '--porcelain' ], projectDirectory, env));

            // The lockfile is what a fresh computation over the project gives.
            const lockfile = await createLockfile({ directory: projectDirectory, fileSystem });
            const lockfileText = await fsp.readFile(path.join(projectDirectory, 'kixx.lock.json'), 'utf8');

            assertEqual(serializeLockfile(lockfile), lockfileText);

            // Development secrets go to an empty, ignored file.
            assertEqual('', await fsp.readFile(path.join(projectDirectory, '.env.development.secrets'), 'utf8'));
            assertEqual('.env.development.secrets', (await git([ 'check-ignore', '.env.development.secrets' ], projectDirectory, env)).trim());

            // The settings file is committed, and nothing else in .kixx/
            // can be: not secrets, local instances, or state files (CLI-9).
            assert(envelope.data.files.includes('.kixx/config.json'), 'lists the settings file');
            assertEqual('.kixx/config.json', (await git([ 'ls-files', '.kixx' ], projectDirectory, env)).trim());
            assertEqual(
                '{"app":{"environments":{"production":{"branch":"main"}}}}',
                JSON.stringify(JSON.parse(await fsp.readFile(path.join(projectDirectory, '.kixx', 'config.json'), 'utf8'))),
            );

            for (const ignored of [ '.kixx/secrets.json', '.kixx/instances/a/instance.json', '.kixx/cloudflare-state.production.json' ]) {
                assertEqual(ignored, (await git([ 'check-ignore', ignored ], projectDirectory, env)).trim());
            }

            // A secrets file doesn't show as a change to commit.
            await fsp.writeFile(path.join(projectDirectory, '.kixx', 'secrets.json'), '{}\n');
            assertEqual('', await git([ 'status', '--porcelain' ], projectDirectory, env));
            await fsp.rm(path.join(projectDirectory, '.kixx', 'secrets.json'));

            // production deploys main (GIT-2).
            const environments = await runEntryPoint([ 'env', 'list', projectDirectory, '--json' ], { env, cwd: directory });

            assertEqual(0, environments.code, environments.stderr);
            assertEqual(
                '[{"name":"production","branch":"main","origin":null}]',
                JSON.stringify(JSON.parse(environments.stdout).data.environments),
            );

            // The project checks, and its home page is the theme's.
            const check = await runEntryPoint([ 'check', projectDirectory, '--json' ], { env, cwd: directory });

            assertEqual(0, check.code, check.stderr);
            assertEqual(0, JSON.parse(check.stdout).data.problemCount);

            const render = await runEntryPoint([ 'render', '/', projectDirectory, '--json' ], { env, cwd: directory });

            assertEqual(0, render.code, render.stderr);
            assertMatches('<title>A Kixx App</title>', JSON.parse(render.stdout).data.html);

            // A second run refuses, and writes nothing.
            const entries = (await fsp.readdir(projectDirectory, { recursive: true })).sort().join('\n');
            const again = await runEntryPoint([ 'new', projectDirectory, '--yes', '--no-install', '--json' ], { env, cwd: directory });

            assertEqual(11, again.code, again.stderr);
            assertEqual('DirectoryNotEmpty', JSON.parse(again.stdout).error.code);
            assertEqual(entries, (await fsp.readdir(projectDirectory, { recursive: true })).sort().join('\n'));
            assertEqual('', await git([ 'status', '--porcelain' ], projectDirectory, env));
        });
    }, TEST_TIMEOUT);

    it('commits the settings file of a Node.js-only project too', async () => {
        await withTemporaryDirectory(async (directory) => {
            const env = await isolatedGitEnvironment(directory);
            const projectDirectory = path.join(directory, 'site');

            const created = await runEntryPoint(
                [ 'new', projectDirectory, '--yes', '--targets', 'node', '--no-install', '--json' ],
                { env, cwd: directory },
            );

            assertEqual(0, created.code, created.stderr);
            assertEqual('node', JSON.parse(created.stdout).data.targets);

            assertEqual('.kixx/config.json', (await git([ 'ls-files', '.kixx' ], projectDirectory, env)).trim());
            assertEqual('.kixx/secrets.json', (await git([ 'check-ignore', '.kixx/secrets.json' ], projectDirectory, env)).trim());
            assertEqual('', await git([ 'status', '--porcelain' ], projectDirectory, env));
        });
    }, TEST_TIMEOUT);
});


// A git identity of the test's own, and no system or user config, so the
// result doesn't depend on the machine.
async function isolatedGitEnvironment(directory) {
    const globalConfig = path.join(directory, 'gitconfig');

    await fsp.writeFile(globalConfig, '[user]\n\tname = Kixx Test\n\temail = test@kixx.invalid\n');

    return {
        ...process.env,
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_CONFIG_NOSYSTEM: '1',
    };
}

function git(args, cwd, env) {
    return new Promise((resolve, reject) => {
        execFile('git', args, { cwd, env }, (error, stdout, stderr) => {
            if (error) {
                reject(new Error(`git ${ args.join(' ') } failed: ${ stderr }`, { cause: error }));
            } else {
                resolve(stdout);
            }
        });
    });
}

// Runs the entry point with whichever runtime runs the test suite.
function runEntryPoint(args, options) {
    const runtimeArgs = process.versions.deno ? DENO_RUN_ARGS : [];

    return new Promise((resolve) => {
        execFile(process.execPath, [ ...runtimeArgs, ENTRY_POINT, ...args ], { timeout: CHILD_TIMEOUT, ...options }, (error, stdout, stderr) => {
            resolve({ code: error ? error.code : 0, stdout, stderr });
        });
    });
}
