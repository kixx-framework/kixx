import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { createDirectoryPayload } from '../../../lib/payload/directory-payload.js';
import {
    COMMIT_MESSAGE,
    PRESETS,
    PRESET_PLUGINS,
    createProject,
    quoteShellArgument,
} from '../../../lib/scaffold/create-project.js';
import captureOutput from '../../helpers/capture-output.js';
import createFakeRunProcess from '../../helpers/fake-run-process.js';
import createMemoryFileSystem from '../../helpers/memory-file-system.js';


const TARGET = '/work/my-site';
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

const PAYLOAD_FILES = {
    '/payload/kixx/plugin.json': '{ "name": "kixx", "version": "7.1.0" }',
    '/payload/kixx/mod.js': 'export {};\n',
    '/payload/themes/2027/pages/page.json': '{ "title": "A Kixx App" }',
    '/skeleton/README.md': '# kixx-app\n',
    '/skeleton/gitignore': 'node_modules/\n.env.*.secrets\n',
    '/skeleton/package.json': '{}\n',
    '/skeleton/node-server.js': 'export {};\n',
    '/skeleton/node-config.jsonc': '{ "name": "kixx-app" }\n',
    '/skeleton/cloudflare-server.js': 'export {};\n',
    '/skeleton/cloudflare-config.jsonc': [
        '{ "name": "kixx-app", "w": "replace-with-worker-name",',
        '  "kv": "replace-with-key-value-namespace-name", "c": "replace-with-content-namespace-name" }',
        '',
    ].join('\n'),
    '/skeleton/virtual-hosts.js': 'export default [ { name: \'kixx-app\' } ];\n',
};

// Everything a test may replace, with fakes that succeed.
function setUp(overrides) {
    const fileSystem = overrides?.fileSystem ?? createMemoryFileSystem({ ...PAYLOAD_FILES, ...overrides?.files });
    const runProcess = createFakeRunProcess(overrides?.respond ?? respondOk);
    const output = captureOutput();
    const stdout = captureOutput();
    const stderr = captureOutput();
    const located = [];

    const args = {
        directory: TARGET,
        displayDirectory: 'my-site',
        input: { isTTY: false },
        output,
        stdout,
        stderr,
        fileSystem,
        runProcess,
        isDeno: false,
        execPath: '/usr/local/bin/node',
        prompts: {
            promptForChoice() {
                throw new Error('prompted for a choice');
            },
            promptForOptionalValue() {
                throw new Error('prompted for a value');
            },
        },
        async locatePayload() {
            located.push(true);
            return createDirectoryPayload({
                fileSystem,
                roots: { kixx: '/payload/kixx', plugins: '/payload/plugins', themes: '/payload/themes', skeleton: '/skeleton' },
            });
        },
        async loadProjectTooling(directory) {
            return {
                createProjectFileSystem: () => ({}),
                tooling: {
                    async writeProjectFiles() {
                        await fileSystem.writeFile(`${ directory }/node-registry.generated.js`, '// generated\n');
                        return [ 'node-registry.generated.js' ];
                    },
                },
            };
        },
        ...overrides?.args,
    };

    return { args, fileSystem, runProcess, output, stdout, stderr, located };
}

function respondOk({ args }) {
    if (args[0] === 'rev-parse') {
        return { stdoutText: `${ COMMIT }\n` };
    }
    return {};
}

// Fails only the call whose command line starts with `prefix`.
function failOn(prefix, result) {
    return (call) => (`${ call.command } ${ call.args.join(' ') }`.startsWith(prefix) ? result : respondOk(call));
}

function commandLines(runProcess) {
    return runProcess.calls.map(({ command, args }) => `${ command } ${ args.join(' ') }`);
}

function writtenUnder(fileSystem, directory) {
    return [ ...fileSystem.files.keys() ].filter((name) => name.startsWith(`${ directory }/`));
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('createProject: defaults', ({ it }) => {

    it('writes, commits on main, and installs, then returns the success data (SCAF-1, SCAF-6)', async () => {
        const { args, runProcess, fileSystem } = setUp();

        const result = await createProject(args);

        assertEqual(TARGET, result.directory);
        assertEqual('my-site', result.name);
        assertEqual('core', result.preset);
        assertEqual('2027', result.theme);
        assertEqual('both', result.targets);
        assertEqual('7.1.0', result.kixxVersion);
        assertEqual('kixx.lock.json', result.lockfile);
        assertEqual(JSON.stringify({ branch: 'main', commit: COMMIT, remote: null, pushed: false }), JSON.stringify(result.git));
        assertEqual(JSON.stringify({ ran: true, command: 'npm install' }), JSON.stringify(result.install));

        assert(result.files.includes('kixx.lock.json'), 'lists the lockfile');
        assert(result.files.includes('cloudflare-server.js'), 'writes the Cloudflare entry point');
        assertEqual(result.files.join(','), [ ...result.files ].sort().join(','));
        assert(fileSystem.files.has(`${ TARGET }/.env.development.secrets`), 'writes the secrets file');

        assertEqual([
            'git --version',
            'git var GIT_AUTHOR_IDENT',
            'git var GIT_COMMITTER_IDENT',
            'git init --initial-branch=main',
            'git symbolic-ref HEAD refs/heads/main',
            'git add -A',
            `git commit -m ${ COMMIT_MESSAGE }`,
            'git rev-parse HEAD',
            'npm install --no-audit --no-fund',
        ].join('\n'), commandLines(runProcess).join('\n'));

        assert(runProcess.calls.slice(3).every(({ cwd }) => cwd === TARGET), 'git and the install run in the project');
    });

    it('checks git where the project will be, from the nearest directory that exists', async () => {
        const { args, runProcess } = setUp({ files: { '/work/README.md': 'x' } });

        await createProject(args);

        assertEqual('/work', runProcess.calls[0].cwd);
    });

    it('prints one line naming the choices it took, and the next steps', async () => {
        const { args, output } = setUp();

        await createProject(args);

        const text = output.chunks.join('');

        assertMatches('Creating my-site with preset core, theme 2027, targets both, and no repository.', text);
        assertMatches('Next:\n  cd my-site\n  kixx-dev dev\n', text);
    });

    it('quotes a directory with spaces in the next steps', async () => {
        const { args, output } = setUp({ args: { directory: '/work/My Site', displayDirectory: 'My Site' } });

        await createProject(args);

        assertMatches('Next:\n  cd \'My Site\'\n', output.chunks.join(''));
    });

    it('drops git\'s output and passes the installer\'s output to the given streams', async () => {
        const { args, runProcess, stdout, stderr } = setUp();

        await createProject(args);

        const gitCalls = runProcess.calls.filter(({ command, args: gitArgs }) => command === 'git' && gitArgs[0] !== 'var' && gitArgs[0] !== '--version');
        const install = runProcess.calls.at(-1);

        assert(gitCalls.every((call) => call.stdout === undefined && call.stderr === stderr), 'git gets only stderr');
        assert(install.stdout === stdout && install.stderr === stderr, 'the install gets both');
    });
});

describe('quoteShellArgument', ({ it }) => {
    it('leaves safe text as it is, and single-quotes the rest', () => {
        assertEqual('my-site', quoteShellArgument('my-site'));
        assertEqual('../a/b_c.d', quoteShellArgument('../a/b_c.d'));
        assertEqual('git@github.com:me/site.git', quoteShellArgument('git@github.com:me/site.git'));
        assertEqual('\'My Site\'', quoteShellArgument('My Site'));
        assertEqual('\'it\'\\\'\'s\'', quoteShellArgument('it\'s'));
        assertEqual('\'a;b\'', quoteShellArgument('a;b'));
    });
});

describe('createProject: flags', ({ it }) => {

    it('writes no Cloudflare entry point or config for --targets node (OP1)', async () => {
        const { args, fileSystem } = setUp({ args: { targets: 'node' } });

        const result = await createProject(args);

        assertEqual('node', result.targets);
        assert(!result.files.includes('cloudflare-server.js'), 'no cloudflare-server.js');
        assert(!result.files.includes('cloudflare-config.jsonc'), 'no cloudflare-config.jsonc');
        assert(fileSystem.files.has(`${ TARGET }/node-server.js`), 'writes the Node.js entry point');
    });

    it('writes what both writes for --targets cloudflare, and records the choice (OP6)', async () => {
        const { args } = setUp({ args: { targets: 'cloudflare' } });

        const result = await createProject(args);

        assertEqual('cloudflare', result.targets);
        assert(result.files.includes('cloudflare-server.js'), 'writes cloudflare-server.js');
        assert(result.files.includes('node-server.js'), 'writes node-server.js');
    });

    it('skips the install for --no-install, and names the command to run', async () => {
        const { args, runProcess, output } = setUp({ args: { install: false } });

        const result = await createProject(args);

        assertEqual(JSON.stringify({ ran: false, command: 'npm install' }), JSON.stringify(result.install));
        assert(!commandLines(runProcess).some((line) => line.startsWith('npm')), 'ran no install');
        assertMatches('  cd my-site\n  npm install\n  kixx-dev dev\n', output.chunks.join(''));
    });

    it('runs deno install with the Deno binary under Deno (OP4)', async () => {
        const { args, runProcess } = setUp({ args: { isDeno: true, execPath: '/opt/deno' } });

        const result = await createProject(args);

        assertEqual('/opt/deno install', commandLines(runProcess).at(-1));
        assertEqual('deno install', result.install.command);
    });

    it('adds the repository as origin and pushes main, with prompts off', async () => {
        const { args, runProcess } = setUp({ args: { repository: 'git@github.com:me/site.git' } });

        const result = await createProject(args);

        assertEqual(
            'git remote add origin git@github.com:me/site.git\ngit push -u origin main',
            commandLines(runProcess).filter((line) => !line.startsWith('git config')).slice(-2).join('\n'),
        );
        assertEqual('0', runProcess.calls.at(-1).env?.GIT_TERMINAL_PROMPT);
        assertEqual('git@github.com:me/site.git', result.git.remote);
        assertEqual(true, result.git.pushed);
    });

    it('redacts credentials in a repository URL everywhere but the git remote itself (SCAF-8)', async () => {
        const url = 'https://me:hunter2@github.com/me/site.git';
        const { args, runProcess, output } = setUp({ args: { repository: url } });

        const result = await createProject(args);

        assertEqual(url, runProcess.calls.find(({ args: gitArgs }) => gitArgs[0] === 'remote').args[3]);
        assert(!JSON.stringify(result).includes('hunter2'), 'the data holds the password');
        assert(!output.chunks.join('').includes('hunter2'), 'the output holds the password');
        assertMatches('***@github.com', result.git.remote);
    });
});

describe('createProject: prompts (SCAF-2)', ({ it }) => {

    function promptsReturning(targets, repository, asked) {
        return {
            async promptForChoice({ label, choices, defaultValue }) {
                asked.push(`${ label } [${ defaultValue }]: ${ choices.map(({ value }) => value).join('|') }`);
                return targets;
            },
            async promptForOptionalValue({ label }) {
                asked.push(label);
                return repository;
            },
        };
    }

    it('asks for the targets and the repository in a terminal', async () => {
        const asked = [];
        const { args, runProcess, output } = setUp({
            args: { input: { isTTY: true }, prompts: promptsReturning('node', 'https://github.com/me/site.git', asked) },
        });

        const result = await createProject(args);

        // SCAF-3: one preset is selectable, so nothing asks for it.
        assertEqual('Targets [both]: both|cloudflare|node\nGitHub repository URL (optional)', asked.join('\n'));
        assertEqual('node', result.targets);
        assertEqual(true, result.git.pushed);
        assert(commandLines(runProcess).includes('git push -u origin main'), 'pushed');
        assertEqual(undefined, runProcess.calls.at(-1).env, 'a person may be asked for credentials');
        assert(!output.chunks.join('').includes('Creating my-site'), 'no defaults line after prompts');
    });

    it('takes a blank repository answer as none', async () => {
        const { args } = setUp({ args: { input: { isTTY: true }, prompts: promptsReturning('both', null, []) } });

        const result = await createProject(args);

        assertEqual(null, result.git.remote);
        assertEqual(false, result.git.pushed);
    });

    it('asks only for what no flag gave', async () => {
        const asked = [];
        const { args } = setUp({
            args: { input: { isTTY: true }, targets: 'node', prompts: promptsReturning('both', null, asked) },
        });

        const result = await createProject(args);

        assertEqual('GitHub repository URL (optional)', asked.join('\n'));
        assertEqual('node', result.targets);
    });

    it('never asks under --yes, --json, or a stdin that is not a terminal', async () => {
        for (const extra of [ { yes: true, input: { isTTY: true } }, { json: true, input: { isTTY: true } }, { input: { isTTY: false } }, { input: {} } ]) {
            // The default prompts throw if called.
            const { args } = setUp({ args: extra });

            const result = await createProject(args);

            assertEqual('both', result.targets);
        }
    });
});

describe('createProject: refusals before anything is written', ({ it }) => {

    async function assertRefused(overrides, { name = 'UsageError', code, message }) {
        const { args, runProcess, fileSystem, located } = setUp(overrides);

        const error = await catchAsyncError(() => createProject(args));

        assertEqual(name, error?.name, error?.stack);

        if (code) {
            assertEqual(code, error.code);
        }

        assertMatches(message, error.message);
        assertEqual(0, writtenUnder(fileSystem, TARGET).filter((file) => !(overrides?.files ?? {})[file]).length);

        return { runProcess, located };
    }

    it('refuses a directory name that makes no project name', async () => {
        const { runProcess } = await assertRefused({ args: { directory: '/work/2027' } }, { message: 'Choose another directory name' });

        assertEqual(0, runProcess.calls.length);
    });

    it('refuses an unknown preset, naming the presets', async () => {
        await assertRefused({ args: { preset: 'blog' } }, { message: 'There is no preset "blog". Choose one of: core.' });
    });

    it('refuses a later preset as not available in this version (SCAF-3)', async () => {
        await assertRefused({ args: { preset: 'website-studio' } }, { message: 'not available in this version' });
        await assertRefused({ args: { preset: 'application' } }, { message: 'not available in this version' });
    });

    it('defines each preset as its list of plugins, and offers only core (SCAF-3, SCAF-4)', () => {
        assertEqual(JSON.stringify({
            core: [],
            'website-studio': [ 'doc-store', 'object-store', 'admin', 'studio' ],
            application: [ 'doc-store', 'object-store', 'job-queue', 'admin' ],
        }), JSON.stringify(PRESET_PLUGINS));

        assertEqual('core', PRESETS.join(','));
        assert(Object.isFrozen(PRESET_PLUGINS), 'the map is frozen');
        assert(Object.values(PRESET_PLUGINS).every((plugins) => Object.isFrozen(plugins)), 'each list is frozen');
    });

    it('refuses an unknown theme, naming the themes', async () => {
        const { runProcess } = await assertRefused({ args: { theme: 'nope' } }, { message: 'Choose one of: 2027.' });

        // The theme is checked once the payload is found, after git.
        assertEqual(3, runProcess.calls.length);
    });

    it('refuses unknown targets and an empty repository', async () => {
        await assertRefused({ args: { targets: 'aws' } }, { message: 'Choose one of: both, cloudflare, node.' });
        await assertRefused({ args: { repository: ' ' } }, { message: '--repository value is empty' });
    });

    it('refuses a directory that is not empty with exit-11 DirectoryNotEmpty, before git runs', async () => {
        const { runProcess, located } = await assertRefused(
            { files: { [`${ TARGET }/notes.txt`]: 'mine' } },
            { name: 'DirectoryNotEmptyError', code: 'DirectoryNotEmpty', message: 'isn\'t empty' },
        );

        assertEqual(0, runProcess.calls.length);
        assertEqual(0, located.length);
    });

    it('refuses with GitNotReady when git is missing, before the payload is found', async () => {
        const { located } = await assertRefused(
            { respond: () => ({ notFound: true }) },
            { name: 'GitNotReadyError', code: 'GitNotReady', message: 'git 2.28 or later' },
        );

        assertEqual(0, located.length);
    });

    it('refuses with GitNotReady, naming the version, when git is older than 2.28', async () => {
        const { located } = await assertRefused(
            { respond: failOn('git --version', { stdoutText: 'git version 2.25.1\n' }) },
            { name: 'GitNotReadyError', code: 'GitNotReady', message: 'this git is 2.25.1' },
        );

        assertEqual(0, located.length);
    });

    it('refuses with GitNotReady and the git config commands when there is no identity', async () => {
        await assertRefused(
            { respond: failOn('git var', { exitCode: 128 }) },
            { name: 'GitNotReadyError', code: 'GitNotReady', message: 'git config --global user.email' },
        );
    });
});

describe('createProject: failures', ({ it }) => {

    it('removes the directory it made when the commit fails, and refuses with GitFailed', async () => {
        const { args, fileSystem } = setUp({ respond: failOn('git commit', { exitCode: 1 }) });

        const error = await catchAsyncError(() => createProject(args));

        assertEqual('GitFailedError', error?.name);
        assertEqual('GitFailed', error.code);
        assertMatches('git commit -m', error.message);
        assertEqual(0, writtenUnder(fileSystem, TARGET).length);
        assertEqual('ENOENT', (await catchAsyncError(() => fileSystem.stat(TARGET)))?.code);
    });

    it('removes the parent directories it made too', async () => {
        const directory = '/work/a/b/site';
        const { args, fileSystem } = setUp({
            files: { '/work/README.md': 'mine' },
            args: { directory },
            respond: failOn('git commit', { exitCode: 1 }),
        });

        const error = await catchAsyncError(() => createProject(args));

        assertEqual('GitFailed', error?.code);
        assertMatches('Nothing was kept', error.message);
        assertEqual('ENOENT', (await catchAsyncError(() => fileSystem.stat('/work/a')))?.code);
        assert(fileSystem.files.has('/work/README.md'), 'keeps what was there');
    });

    it('keeps the original failure when the cleanup fails, and says what to remove', async () => {
        const memory = createMemoryFileSystem({ ...PAYLOAD_FILES, '/work/README.md': 'mine' });
        const fileSystem = Object.assign(Object.create(memory), {
            files: memory.files,
            async remove() {
                throw new Error('EBUSY');
            },
        });
        const { args, stderr } = setUp({ fileSystem, respond: failOn('git commit', { exitCode: 1 }) });

        const error = await catchAsyncError(() => createProject(args));

        assertEqual('GitFailed', error?.code);
        assertMatches('git commit -m', error.message);
        assertMatches(`remove ${ TARGET } yourself`, error.message);
        assertMatches('EBUSY', stderr.chunks.join(''));
    });

    it('empties, and keeps, a directory that existed empty when git init fails', async () => {
        const fileSystem = createMemoryFileSystem(PAYLOAD_FILES);
        await fileSystem.makeDirectory(TARGET);

        const { args } = setUp({ fileSystem, respond: failOn('git init', { exitCode: 1 }) });

        const error = await catchAsyncError(() => createProject(args));

        assertEqual('GitFailed', error?.code);
        assertEqual(0, (await fileSystem.readDirectory(TARGET)).length);
    });

    it('removes what it wrote and rethrows when the writer fails', async () => {
        const failure = new Error('generator broke');
        const { args, fileSystem, runProcess } = setUp({
            args: {
                async loadProjectTooling() {
                    throw failure;
                },
            },
        });

        const error = await catchAsyncError(() => createProject(args));

        assert(error === failure, 'rethrows the writer\'s error');
        assertEqual(0, writtenUnder(fileSystem, TARGET).length);
        assert(!commandLines(runProcess).includes('git init --initial-branch=main'), 'never ran git init');
    });

    it('keeps the commit and refuses with InstallFailed and the data when the install fails', async () => {
        const { args, fileSystem, runProcess } = setUp({
            respond: failOn('npm install', { exitCode: 1 }),
            args: { repository: 'git@github.com:me/site.git' },
        });

        const error = await catchAsyncError(() => createProject(args));

        assertEqual('InstallFailedError', error?.name);
        assertEqual('InstallFailed', error.code);
        assertMatches('Run npm install in it.', error.message);
        assertMatches('git push -u origin main', error.message);
        assertEqual(COMMIT, error.data.git.commit);
        assertEqual(false, error.data.install.ran);
        assertEqual(false, error.data.git.pushed);
        assert(fileSystem.files.has(`${ TARGET }/kixx.lock.json`), 'the project stays');
        assert(!commandLines(runProcess).some((line) => line.startsWith('git push')), 'did not push');
    });

    it('keeps the project and refuses with PushFailed and the data when the push fails', async () => {
        const { args, fileSystem } = setUp({
            respond: failOn('git push', { exitCode: 128 }),
            args: { repository: 'https://me:hunter2@github.com/me/site.git' },
        });

        const error = await catchAsyncError(() => createProject(args));

        assertEqual('PushFailedError', error?.name);
        assertEqual('PushFailed', error.code);
        assertMatches('git push -u origin main', error.message);
        assert(!error.message.includes('hunter2'), 'the message holds the password');
        assertEqual(true, error.data.install.ran);
        assertEqual(false, error.data.git.pushed);
        assertMatches('***@github.com', error.data.git.remote);
        assert(!JSON.stringify(error.data).includes('hunter2'), 'the data holds the password');
        assert(fileSystem.files.has(`${ TARGET }/kixx.lock.json`), 'the project stays');
    });

    it('says to add the remote too when adding it failed', async () => {
        const { args } = setUp({
            respond: failOn('git remote', { exitCode: 3 }),
            args: { repository: 'git@github.com:me/site.git' },
        });

        const error = await catchAsyncError(() => createProject(args));

        assertEqual('PushFailed', error?.code);
        assertMatches('git remote add origin git@github.com:me/site.git && git push -u origin main', error.message);
        assertEqual(null, error.data.git.remote);
    });
});
