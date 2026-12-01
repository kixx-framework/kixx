import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import { extractSpecifiers } from '../../tools/lib/import-graph.js';


const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../../', import.meta.url));
const PACKAGE_DIRECTORY = path.join(REPOSITORY_DIRECTORY, 'create-kixx');
const BIN_FILE = path.join(PACKAGE_DIRECTORY, 'create-kixx.js');

// Each spawn case starts a runtime, which can exceed the 1000ms default on a
// busy machine.
const TIMEOUT = 10000;

function readJson(...segments) {
    return JSON.parse(fs.readFileSync(path.join(REPOSITORY_DIRECTORY, ...segments), 'utf8'));
}


describe('create-kixx package manifest (CLI-1)', ({ it }) => {
    const manifest = readJson('create-kixx', 'package.json');

    it('is named create-kixx with one bin', () => {
        assertEqual('create-kixx', manifest.name);
        assertEqual('module', manifest.type);
        assertEqual(JSON.stringify({ 'create-kixx': './create-kixx.js' }), JSON.stringify(manifest.bin));
    });

    it('publishes exactly the bin, README, and LICENSE', () => {
        assertEqual(JSON.stringify([ 'create-kixx.js', 'README.md', 'LICENSE' ]), JSON.stringify(manifest.files));
    });

    it('depends on exactly kixx-dev at its own version, with no range', () => {
        assertEqual(JSON.stringify([ 'kixx-dev' ]), JSON.stringify(Object.keys(manifest.dependencies)));
        assertEqual(manifest.version, manifest.dependencies['kixx-dev']);
        assert(/^[0-9A-Za-z.-]+$/.test(manifest.dependencies['kixx-dev']), 'the kixx-dev dependency is an exact version');
    });

    it('has the version of kixx/plugin.json', () => {
        assertEqual(readJson('kixx', 'plugin.json').version, manifest.version);
    });

    it('names the same repository as kixx-dev, in its own directory', () => {
        // npm trusted publishing matches repository.url exactly.
        assertEqual(readJson('devkit', 'package.json').repository.url, manifest.repository.url);
        assertEqual('create-kixx', manifest.repository.directory);
    });

    it('runs on Node.js 24 and later, with no exports, scripts, or devDependencies', () => {
        assertEqual('>=24', manifest.engines.node);
        assertEqual(undefined, manifest.exports);
        assertEqual(undefined, manifest.scripts);
        assertEqual(undefined, manifest.devDependencies);
    });

    it('ships a LICENSE identical to the repository LICENSE', () => {
        const expected = fs.readFileSync(path.join(REPOSITORY_DIRECTORY, 'LICENSE'));
        const actual = fs.readFileSync(path.join(PACKAGE_DIRECTORY, 'LICENSE'));
        assert(expected.equals(actual), 'create-kixx/LICENSE matches LICENSE byte for byte');
    });
});


describe('create-kixx bin (CLI-1, SCAF-1)', ({ it }) => {
    const source = fs.readFileSync(BIN_FILE, 'utf8');

    it('statically imports only node:process', () => {
        assertEqual(JSON.stringify([ 'node:process' ]), JSON.stringify(extractSpecifiers(source)));
    });

    it('dynamically imports only the kixx-dev entry point', () => {
        // extractSpecifiers() doesn't match a dynamic import(), so match it here.
        const dynamic = Array.from(source.matchAll(/\bimport\((['"])([^'"]+)\1\)/g), (match) => match[2]);
        assertEqual(JSON.stringify([ 'kixx-dev/kixx-dev.js' ]), JSON.stringify(dynamic));
    });

    it('relies on kixx-dev publishing kixx-dev.js with no exports field', () => {
        const devkitManifest = readJson('devkit', 'package.json');
        assert(devkitManifest.files.includes('kixx-dev.js'), 'kixx-dev publishes kixx-dev.js');
        // With an exports field, a subpath is importable only if it is
        // exported. create-kixx imports kixx-dev/kixx-dev.js, so an exports
        // field must export "./kixx-dev.js".
        assertEqual(undefined, devkitManifest.exports, 'kixx-dev has no exports field; if you add one, export "./kixx-dev.js" for create-kixx');
    });
});


// create-kixx is npm-only, and `npm create` always runs Node.js, so a Deno
// spawn would test nothing a user runs. These cases register only on Node.js.
if (typeof globalThis.Deno === 'undefined') {
    describe('create-kixx bin run as an installed package (CLI-1, SCAF-1)', ({ before, after, it }) => {
        let directory;
        let installedBin;

        before(async () => {
            directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-create-kixx-'));
            const packageDirectory = path.join(directory, 'node_modules', 'create-kixx');
            await fsp.mkdir(packageDirectory, { recursive: true });
            // Copies, not a symlink: Node.js resolves a symlinked module from
            // its real path, where there is no node_modules/kixx-dev.
            await fsp.copyFile(path.join(PACKAGE_DIRECTORY, 'package.json'), path.join(packageDirectory, 'package.json'));
            await fsp.copyFile(BIN_FILE, path.join(packageDirectory, 'create-kixx.js'));
            await fsp.symlink(path.join(REPOSITORY_DIRECTORY, 'devkit'), path.join(directory, 'node_modules', 'kixx-dev'), 'dir');
            installedBin = path.join(packageDirectory, 'create-kixx.js');
        });

        after(async () => {
            await fsp.rm(directory, { recursive: true, force: true });
        });

        it('prints the help of kixx-dev new for --help', async () => {
            const { code, stdout } = await run(installedBin, [ '--help' ], directory);

            assertEqual(0, code);
            assertMatches(/^Usage: kixx-dev new/, stdout);
        }, { timeout: TIMEOUT });

        it('passes through a --json refusal and its exit code', async () => {
            const target = path.join(directory, 'not-empty');
            await fsp.mkdir(target);
            await fsp.writeFile(path.join(target, 'file.txt'), 'x');

            const { code, stdout } = await run(installedBin, [ target, '--json' ], directory);

            assertEqual(11, code);
            const lines = stdout.split('\n').filter(Boolean);
            assertEqual(1, lines.length);
            const envelope = JSON.parse(lines[0]);
            assertEqual(false, envelope.ok);
            assertEqual('new', envelope.command);
            assertEqual(11, envelope.error.exitCode);
        }, { timeout: TIMEOUT });
    });
}

function run(bin, args, cwd) {
    return new Promise((resolve) => {
        execFile(process.execPath, [ bin, ...args ], { cwd, timeout: TIMEOUT }, (error, stdout, stderr) => {
            resolve({ code: error ? error.code : 0, stdout, stderr });
        });
    });
}
