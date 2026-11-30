import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../lib/vendor/kixx-assert/mod.js';
import NewCommand from '../../commands/new.js';
import runCli from '../../lib/run-cli.js';
import { acceptsDirectory, requiresProject } from '../../lib/command-positionals.js';
import { describeCommand } from '../../lib/render-help.js';
import { createDirectoryPayload } from '../../lib/payload/directory-payload.js';
import captureOutput from '../helpers/capture-output.js';
import createFakeRunProcess from '../helpers/fake-run-process.js';
import createMemoryFileSystem from '../helpers/memory-file-system.js';


const CWD = '/work';
const COMMIT = 'fedcba9876543210fedcba9876543210fedcba98';

const PAYLOAD_FILES = {
    '/payload/kixx/plugin.json': '{ "name": "kixx", "version": "7.1.0" }',
    '/payload/themes/2027/pages/page.json': '{}',
    '/skeleton/README.md': '# kixx-app\n',
    '/skeleton/node-config.jsonc': '{ "name": "kixx-app" }\n',
    '/skeleton/virtual-hosts.js': 'export default [ { name: \'kixx-app\' } ];\n',
    '/skeleton/cloudflare-config.jsonc': [
        '{ "name": "kixx-app", "w": "replace-with-worker-name",',
        '  "kv": "replace-with-key-value-namespace-name", "c": "replace-with-content-namespace-name" }',
        '',
    ].join('\n'),
};

function respondOk({ args }) {
    return args[0] === 'rev-parse' ? { stdoutText: `${ COMMIT }\n` } : {};
}

// The command as the runner constructs it, with fakes for what it reaches.
function makeCommandClass({ files, respond = respondOk, prompted } = {}) {
    const fileSystem = createMemoryFileSystem({ ...PAYLOAD_FILES, ...files });
    const runProcess = createFakeRunProcess(respond);

    class TestNewCommand extends NewCommand {
        constructor(args) {
            super({
                ...args,
                fileSystem,
                runProcess,
                isDeno: false,
                prompts: {
                    async promptForChoice() {
                        prompted.push('targets');
                        return 'node';
                    },
                    async promptForOptionalValue() {
                        prompted.push('repository');
                        return null;
                    },
                },
                locatePayload: () => createDirectoryPayload({
                    fileSystem,
                    roots: { kixx: '/payload/kixx', themes: '/payload/themes', skeleton: '/skeleton' },
                }),
                loadProjectTooling: async () => ({
                    createProjectFileSystem: () => ({}),
                    tooling: { writeProjectFiles: async () => [] },
                }),
            });
        }
    }

    return { TestNewCommand, fileSystem, runProcess };
}

async function run(argv, { Command, stdin = { isTTY: false } }) {
    const stdout = captureOutput();
    const stderr = captureOutput();

    const code = await runCli({
        argv,
        cwd: CWD,
        homeDirectory: '/home/nobody',
        stdout,
        stderr,
        stdin,
        commands: { new: Command },
    });

    return { code, stdout: stdout.chunks.join(''), stderr: stderr.chunks.join('') };
}


describe('new command: declaration', ({ it }) => {

    it('runs anywhere, and takes <dir> and no directory positional (CLI-2)', () => {
        const help = describeCommand('new', NewCommand);

        assertEqual(false, requiresProject(NewCommand));
        assertEqual(false, acceptsDirectory(NewCommand));
        assertEqual('kixx-dev new [options] <dir>', help.usage);
        assertEqual('dir', help.positionals.map(({ name }) => name).join(','));
        assertEqual(false, help.requiresProject);
    });

    it('declares every flag, with --install on by default so --no-install works', () => {
        const help = describeCommand('new', NewCommand);
        const byName = Object.fromEntries(help.options.map((option) => [ option.name, option ]));

        assertEqual('preset,theme,targets,repository,yes,install', help.options.map(({ name }) => name).join(','));
        assertEqual('y', byName.yes.short);
        assertEqual(true, byName.install.default);
    });
});

describe('new command: through the runner', ({ it }) => {

    it('writes the project at <dir> resolved against cwd, and returns the data', async () => {
        const { TestNewCommand, fileSystem } = makeCommandClass();

        const { code, stdout } = await run([ 'new', 'my-site', '--yes', '--no-install', '--json' ], { Command: TestNewCommand });
        const envelope = JSON.parse(stdout);

        assertEqual(0, code);
        assertEqual(true, envelope.ok);
        assertEqual('new', envelope.command);
        assertEqual(path.resolve(CWD, 'my-site'), envelope.data.directory);
        assertEqual('my-site', envelope.data.name);
        assertEqual(COMMIT, envelope.data.git.commit);
        assertEqual(false, envelope.data.install.ran);
        assert(fileSystem.files.has(path.resolve(CWD, 'my-site', 'kixx.lock.json')), 'wrote the lockfile');
    });

    it('never prompts under --json, even in a terminal', async () => {
        const prompted = [];
        const { TestNewCommand } = makeCommandClass({ prompted });

        const { code, stdout } = await run([ 'new', 'my-site', '--json' ], { Command: TestNewCommand, stdin: { isTTY: true } });

        assertEqual(0, code);
        assertEqual(0, prompted.length);
        assertEqual('both', JSON.parse(stdout).data.targets);
    });

    it('prompts in a terminal without --yes or --json', async () => {
        const prompted = [];
        const { TestNewCommand } = makeCommandClass({ prompted });

        const { code, stdout } = await run([ 'new', 'my-site' ], { Command: TestNewCommand, stdin: { isTTY: true } });

        assertEqual(0, code);
        assertEqual('targets,repository', prompted.join(','));
        assertMatches('cd my-site', stdout);
    });

    it('passes --preset, --theme, --targets, and --repository', async () => {
        const { TestNewCommand, runProcess } = makeCommandClass();

        const { code, stdout } = await run([
            'new', 'my-site', '--preset', 'core', '--theme', '2027', '--targets', 'node',
            '--repository', 'git@github.com:me/site.git', '--json',
        ], { Command: TestNewCommand });
        const { data } = JSON.parse(stdout);

        assertEqual(0, code);
        assertEqual('node', data.targets);
        assertEqual('git@github.com:me/site.git', data.git.remote);
        assertEqual(true, data.git.pushed);
        assert(runProcess.calls.some(({ args }) => args.join(' ') === 'push -u origin main'), 'pushed');
    });

    it('exits 2 for a refused preset', async () => {
        const { TestNewCommand } = makeCommandClass();

        const { code, stderr } = await run([ 'new', 'my-site', '--preset', 'application' ], { Command: TestNewCommand });

        assertEqual(2, code);
        assertMatches('not available in this version', stderr);
    });

    it('exits 11 for a directory that is not empty', async () => {
        const { TestNewCommand } = makeCommandClass({ files: { '/work/my-site/x.txt': 'x' } });

        const { code, stdout } = await run([ 'new', 'my-site', '--json' ], { Command: TestNewCommand });

        assertEqual(11, code);
        assertEqual('DirectoryNotEmpty', JSON.parse(stdout).error.code);
    });

    it('exits 12 when git has no identity', async () => {
        const { TestNewCommand } = makeCommandClass({
            respond: (call) => (call.args[0] === 'var' ? { exitCode: 128 } : respondOk(call)),
        });

        const { code, stdout } = await run([ 'new', 'my-site', '--json' ], { Command: TestNewCommand });

        assertEqual(12, code);
        assertEqual('GitNotReady', JSON.parse(stdout).error.code);
    });

    it('exits 13 with the data when the install fails', async () => {
        const { TestNewCommand } = makeCommandClass({
            respond: (call) => (call.command === 'npm' ? { exitCode: 1 } : respondOk(call)),
        });

        const { code, stdout } = await run([ 'new', 'my-site', '--json' ], { Command: TestNewCommand });
        const envelope = JSON.parse(stdout);

        assertEqual(13, code);
        assertEqual('InstallFailed', envelope.error.code);
        assertEqual(COMMIT, envelope.data.git.commit);
        assertEqual('npm install', envelope.data.install.command);
    });

    it('exits 14 with the data when the push fails', async () => {
        const { TestNewCommand } = makeCommandClass({
            respond: (call) => (call.args[0] === 'push' ? { exitCode: 128 } : respondOk(call)),
        });

        const { code, stdout } = await run([
            'new', 'my-site', '--repository', 'git@github.com:me/site.git', '--json',
        ], { Command: TestNewCommand });
        const envelope = JSON.parse(stdout);

        assertEqual(14, code);
        assertEqual('PushFailed', envelope.error.code);
        assertEqual(false, envelope.data.git.pushed);
        assertEqual(true, envelope.data.install.ran);
    });
});
