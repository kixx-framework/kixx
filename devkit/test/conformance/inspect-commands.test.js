import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../lib/vendor/kixx-assert/mod.js';
import commands, { groups } from '../../commands/index.js';
import runCli from '../../lib/run-cli.js';
import loadProjectTooling from '../../lib/project/load-project-tooling.js';
import captureOutput from '../helpers/capture-output.js';
import { buildProject, removeProject } from './built-project.js';


// Copying the skeleton and core, and importing core, takes longer than the
// 1000ms default on a busy machine.
const TIMEOUT = { timeout: 20000 };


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


// The commands that inspect a project, against a real one: the skeleton with
// this repository's core as its kixx/, and its generated files written by
// `kixx-dev generate`.
describe('the inspection commands against a built project', ({ before, after, it }) => {
    let projectDirectory;

    before(async () => {
        projectDirectory = await buildProject();

        const { code, stderr } = await runKixxDev([ 'generate', projectDirectory ]);

        assertEqual(0, code, stderr);
    }, TIMEOUT);

    after(async () => {
        await removeProject(projectDirectory);
    });

    it('check passes the skeleton\'s content and lists its pages', async () => {
        const text = await runKixxDev([ 'check', projectDirectory ]);
        const json = await runKixxDev([ 'check', projectDirectory, '--json' ]);
        const envelope = JSON.parse(json.stdout);

        assertEqual(0, text.code, text.stderr);
        assertEqual('', text.stderr);
        assertMatches('2 pages:\n  /\n  /about\n', text.stdout);
        assertMatches(/\nNo problems found\.\n$/, text.stdout);

        assertEqual(0, json.code);
        assertEqual(true, envelope.ok);
        assertEqual('check', envelope.command);
        assertEqual(0, envelope.data.problemCount);
        assertEqual('/,/about', envelope.data.pages.map((page) => page.pathname).join(','));
        assertEqual(0, envelope.data.unmatchedFiles.length);
    }, TIMEOUT);

    it('check exits 10 and names the file of a template that does not compile', async () => {
        const templateFile = path.join(projectDirectory, 'pages', 'about', 'page.html');
        const original = await fsp.readFile(templateFile, 'utf8');

        await fsp.writeFile(templateFile, '<h1>{{#if open}}Never closed</h1>\n');

        try {
            const text = await runKixxDev([ 'check', projectDirectory ]);
            const json = await runKixxDev([ 'check', projectDirectory, '--json' ]);
            const envelope = JSON.parse(json.stdout);

            assertEqual(10, text.code);
            assertMatches('\npages/about/page.html\n  template-syntax-error: ', text.stdout);
            assertMatches(/^Content check failed: 1 problem\./, text.stderr);
            assert(!/\n\s+at /.test(text.stderr), 'printed a stack');

            assertEqual(10, json.code);
            assertEqual(false, envelope.ok);
            assertEqual('ContentCheckFailed', envelope.error.code);
            assertEqual(10, envelope.error.exitCode);
            assertEqual(1, envelope.error.problems.length);
            assertEqual('pages/about/page.html', envelope.error.problems[0].filepath);
            assertEqual('/about', envelope.error.problems[0].page);

            // The failure still returns the whole report.
            assertEqual(1, envelope.data.problemCount);
            assertEqual('/,/about', envelope.data.pages.map((page) => page.pathname).join(','));
            assertEqual(0, envelope.data.pages[0].problems.length);
            assertEqual('pages/about/page.html', envelope.data.pages[1].problems[0].filepath);
        } finally {
            await fsp.writeFile(templateFile, original);
        }
    }, TIMEOUT);

    it('check lists a file no content rule matches, and still passes', async () => {
        const strayFile = path.join(projectDirectory, 'templates', 'README.md');

        await fsp.writeFile(strayFile, 'Notes.\n');

        try {
            const { code, stdout } = await runKixxDev([ 'check', projectDirectory, '--json' ]);
            const envelope = JSON.parse(stdout);

            assertEqual(0, code);
            assertEqual('templates/README.md', envelope.data.unmatchedFiles.join(','));
        } finally {
            await fsp.rm(strayFile);
        }
    }, TIMEOUT);

    it('routes lists the skeleton\'s route table without config or secrets', async () => {
        // Nothing to boot with: no dotenv file, and so no secret.
        const dotenvFiles = (await fsp.readdir(projectDirectory)).filter((name) => name.startsWith('.env'));

        assertEqual(0, dotenvFiles.length);

        const text = await runKixxDev([ 'routes', projectDirectory ]);
        const json = await runKixxDev([ 'routes', projectDirectory, '--json' ]);
        const envelope = JSON.parse(json.stdout);

        assertEqual(0, text.code, text.stderr);
        assertEqual('', text.stderr);
        assertMatches(/^kixx-app {2}\(hostname \*\)\n/, text.stdout);
        assertMatches(/\n {2}GET,HEAD {2}\* +catch-all\/serve-content +staticAssetRequestHandler -> hyperviewPageHandler\n$/, text.stdout);

        assertEqual(0, json.code);
        assertMatches(/^[^\n]+\n$/, json.stdout);
        assertEqual(true, envelope.ok);
        assertEqual('routes', envelope.command);
        assertEqual('virtualHosts', Object.keys(envelope.data).join(','));
        assertEqual(1, envelope.data.virtualHosts.length);

        const [ host ] = envelope.data.virtualHosts;
        const names = host.routes.map((route) => route.name);

        assertEqual('kixx-app', host.name);
        assertEqual('*', host.hostname);
        assertEqual(null, host.pattern);

        // The app's own route first, the catch-all last, and core's
        // Publishing API routes between them.
        assertEqual('fingerprinted-assets', names.at(0));
        assertEqual('catch-all', names.at(-1));
        assert(names.slice(1, -1).every((name) => name.startsWith('publishing-api/')), names.join(','));

        const catchAll = host.routes.at(-1);

        assertEqual('*', catchAll.pattern);
        assertEqual(1, catchAll.targets.length);
        assertEqual('serve-content', catchAll.targets[0].name);
        assertEqual('catch-all/serve-content', catchAll.targets[0].qualifiedName);
        assertEqual('GET,HEAD', catchAll.targets[0].methods.join(','));
        assertEqual('staticAssetRequestHandler,hyperviewPageHandler', catchAll.targets[0].requestHandlers.join(','));

        // One text line per target.
        const targetCount = host.routes.reduce((count, route) => count + route.targets.length, 0);

        assertEqual(targetCount + 1, text.stdout.trimEnd().split('\n').length);
    }, TIMEOUT);

    it('routes exits 2 and names virtual-hosts.js when the project has none', async () => {
        const virtualHostsFile = path.join(projectDirectory, 'virtual-hosts.js');
        const movedFile = path.join(projectDirectory, 'virtual-hosts.js.moved');

        await fsp.rename(virtualHostsFile, movedFile);

        try {
            const text = await runKixxDev([ 'routes', projectDirectory ]);
            const json = await runKixxDev([ 'routes', projectDirectory, '--json' ]);
            const envelope = JSON.parse(json.stdout);

            assertEqual(2, text.code);
            assertEqual('', text.stdout);
            assertMatches('virtual-hosts.js', text.stderr);
            assert(!/\n\s+at /.test(text.stderr), 'printed a stack');

            assertEqual(2, json.code);
            assertEqual('UsageError', envelope.error.code);
            assertMatches(virtualHostsFile, envelope.error.message);
        } finally {
            await fsp.rename(movedFile, virtualHostsFile);
        }
    }, TIMEOUT);

    // In a project of its own: a module is imported once per file URL, so a
    // virtual-hosts.js rewritten after it was imported would not be read again.
    it('routes exits 2 with core\'s message for an invalid route', async () => {
        const brokenProject = await buildProject();

        try {
            await fsp.writeFile(
                path.join(brokenProject, 'virtual-hosts.js'),
                'export default [ { hostname: \'*\', routes: [ { name: \'no-pattern\', targets: [] } ] } ];\n',
            );

            const text = await runKixxDev([ 'routes', brokenProject ]);
            const json = await runKixxDev([ 'routes', brokenProject, '--json' ]);
            const envelope = JSON.parse(json.stdout);

            assertEqual(2, text.code);
            assertEqual('', text.stdout);
            assert(!/\n\s+at /.test(text.stderr), 'printed a stack');

            assertEqual(2, json.code);
            assertEqual('ValidationError', envelope.error.code);
            assertMatches('pattern', envelope.error.message);
            assertEqual(envelope.error.message, text.stderr.replace(/\s+/g, ' ').trim());
        } finally {
            await removeProject(brokenProject);
        }
    }, TIMEOUT);
});
