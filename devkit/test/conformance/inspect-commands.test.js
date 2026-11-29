import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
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


// A second page, written into the built project: a new project has only
// the theme's home page, and these tests break and render another one.
const ABOUT_PAGE_FILES = Object.freeze({
    'page.json': '{\n    "template": "page.html",\n    "page": { "title": "About" }\n}\n',
    'page.html': '<h1>{{ page.title }}</h1>\n',
});


// The commands that inspect a project, against a real one: the skeleton with
// this repository's core as its kixx/, the 2027 Theme's content, an /about
// page, and its generated files written by `kixx-dev generate`.
describe('the inspection commands against a built project', ({ before, after, it }) => {
    let projectDirectory;

    before(async () => {
        projectDirectory = await buildProject();

        const aboutDirectory = path.join(projectDirectory, 'pages', 'about');

        await fsp.mkdir(aboutDirectory);

        for (const [ name, text ] of Object.entries(ABOUT_PAGE_FILES)) {
            await fsp.writeFile(path.join(aboutDirectory, name), text);
        }

        const { code, stderr } = await runKixxDev([ 'generate', projectDirectory ]);

        assertEqual(0, code, stderr);
    }, TIMEOUT);

    after(async () => {
        await removeProject(projectDirectory);
    });

    it('check passes the theme\'s content and lists its pages', async () => {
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

    it('render prints the theme\'s home page inside its base template, and leaves nothing behind', async () => {
        const listeners = () => `${ process.listenerCount('SIGINT') },${ process.listenerCount('SIGTERM') }`;
        const listenersBefore = listeners();

        const text = await runKixxDev([ 'render', '/', projectDirectory ]);
        const json = await runKixxDev([ 'render', '/', projectDirectory, '--json' ]);
        const envelope = JSON.parse(json.stdout);

        assertEqual(0, json.code, json.stdout);
        assertMatches(/^[^\n]+\n$/, json.stdout);
        assertEqual(true, envelope.ok);
        assertEqual('render', envelope.command);
        assertEqual('pathname,baseTemplate,html', Object.keys(envelope.data).join(','));
        assertEqual('/', envelope.data.pathname);
        assertEqual('default.html', envelope.data.baseTemplate);

        // The base template's document around the page's own markup.
        assertMatches(/^<!doctype html>/, envelope.data.html);
        assertMatches('<title>A Kixx App</title>', envelope.data.html);
        assertMatches('<h1>CSS Zen Garden</h1>', envelope.data.html);
        assertMatches(/<\/html>\s*$/, envelope.data.html);

        // Text mode writes the HTML and nothing else: the app's log lines
        // were captured, not printed.
        assertEqual(0, text.code, text.stderr);
        assertEqual(envelope.data.html, text.stdout);
        assertEqual('', text.stderr);

        // Under --json the HTML is the human text, so it is all of stderr.
        assertEqual(envelope.data.html, json.stderr);

        // Nothing was started: no signal handler, and no data store opened.
        assertEqual(listenersBefore, listeners());
        assert(!(await fsp.readdir(projectDirectory)).includes('data'), 'created data/');
    }, TIMEOUT);

    it('render takes a query string and another page', async () => {
        const { code, stdout } = await runKixxDev([ 'render', '/about?preview=1', projectDirectory, '--json' ]);
        const envelope = JSON.parse(stdout);

        assertEqual(0, code, stdout);
        assertEqual('/about', envelope.data.pathname);
        assertMatches(/^<!doctype html>/, envelope.data.html);
    }, TIMEOUT);

    it('render exits 2 with the problems of a page whose template does not compile', async () => {
        const templateFile = path.join(projectDirectory, 'pages', 'about', 'page.html');
        const original = await fsp.readFile(templateFile, 'utf8');

        // Content is read from disk on every boot, so the edit is seen.
        await fsp.writeFile(templateFile, '<h1>{{#if open}}Never closed</h1>\n');

        try {
            const text = await runKixxDev([ 'render', '/about', projectDirectory ]);
            const json = await runKixxDev([ 'render', '/about', projectDirectory, '--json' ]);
            const envelope = JSON.parse(json.stdout);

            assertEqual(2, text.code);
            assertEqual('', text.stdout);
            assertMatches('\npages/about/page.html\n  template-syntax-error: ', text.stderr);
            assert(!/\n\s+at /.test(text.stderr), 'printed a stack');

            assertEqual(2, json.code);
            assertMatches(/^[^\n]+\n$/, json.stdout);
            assertEqual(false, envelope.ok);
            assertEqual('ContentProblems', envelope.error.code);
            assertEqual(2, envelope.error.exitCode);
            assertEqual('/about', envelope.error.pathname);
            assertEqual(1, envelope.error.problems.length);
            assertEqual('pages/about/page.html', envelope.error.problems[0].filepath);
            assertEqual('template-syntax-error', envelope.error.problems[0].code);

            // A page with no problem of its own still renders.
            const home = await runKixxDev([ 'render', '/', projectDirectory, '--json' ]);

            assertEqual(0, home.code);
        } finally {
            await fsp.writeFile(templateFile, original);
        }
    }, TIMEOUT);

    it('render exits 2 for a page that does not exist, and for a base template that does not', async () => {
        const page = await runKixxDev([ 'render', '/no-such-page', projectDirectory, '--json' ]);
        const baseTemplate = await runKixxDev([ 'render', '/', projectDirectory, '--base-template', 'nope.html', '--json' ]);
        const invalid = await runKixxDev([ 'render', '/', projectDirectory, '--base-template', 'Default.html', '--json' ]);

        assertEqual(2, page.code);
        assertEqual('PageNotFoundError', JSON.parse(page.stdout).error.code);
        assertMatches('"/no-such-page"', JSON.parse(page.stdout).error.message);

        // Core's two assertions, as core words them today.
        assertEqual(2, baseTemplate.code, baseTemplate.stderr);
        assertEqual('UsageError', JSON.parse(baseTemplate.stdout).error.code);
        assertMatches('"nope.html" does not exist', JSON.parse(baseTemplate.stdout).error.message);

        assertEqual(2, invalid.code, invalid.stderr);
        assertMatches('--base-template value "Default.html"', JSON.parse(invalid.stdout).error.message);
    }, TIMEOUT);

    it('render exits 2 outside development: for the missing secret, then for the working tree', async () => {
        // The skeleton has a production config section, and core requires
        // DEPLOY_KEY_HASH outside development. That check comes first.
        const withoutSecret = await runKixxDev([ 'render', '/', projectDirectory, '--environment', 'production', '--json' ]);
        const missingSecret = JSON.parse(withoutSecret.stdout);

        assertEqual(2, withoutSecret.code);
        assertEqual('OperationalError', missingSecret.error.code);
        assertMatches('DEPLOY_KEY_HASH', missingSecret.error.message);

        // With the secret in a dotenv file the app boots, and serves no
        // working tree.
        const dotenvFile = path.join(projectDirectory, 'render-test.env');
        const secretsFile = `${ dotenvFile }.secrets`;
        const secret = '0'.repeat(64);

        await fsp.writeFile(dotenvFile, '');
        await fsp.writeFile(secretsFile, `DEPLOY_KEY_HASH=${ secret }\n`);

        try {
            const result = await runKixxDev([
                'render', '/', projectDirectory, '-e', 'production', '--dotenv', dotenvFile, '--json',
            ]);

            const envelope = JSON.parse(result.stdout);

            assertEqual(2, result.code, result.stdout);
            assertEqual('UsageError', envelope.error.code);
            assertMatches('working tree', envelope.error.message);
            assertMatches('"production" environment', envelope.error.message);
            assert(!result.stdout.includes(secret), 'the secret is in the envelope');
            assert(!result.stderr.includes(secret), 'the secret was printed');
            assert(!(await fsp.readdir(projectDirectory)).includes('data'), 'created data/');
        } finally {
            await fsp.rm(dotenvFile);
            await fsp.rm(secretsFile);
        }
    }, TIMEOUT);
});
