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
});
