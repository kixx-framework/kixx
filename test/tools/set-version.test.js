import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import { isSemanticVersion } from '../../tools/lib/semantic-version.js';
import { setVersion } from '../../tools/lib/set-version.js';
import { listVersionManifests } from '../../tools/lib/version-manifests.js';


const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../../', import.meta.url));

// set-version locates the repository from its own location, so the script
// tests run a copy of it inside each temporary monorepo.
const TOOL_FILES = [
    'tools/package.json',
    'tools/set-version.js',
    'tools/lib/set-version.js',
    'tools/lib/semantic-version.js',
    'tools/lib/version-manifests.js',
];

// Hand-formatted manifests, as in the repository: an inline array, a nested
// "version" that isn't the Kixx version, and keys in no particular order.
const MANIFESTS = {
    'kixx/plugin.json': '{\n    "name": "kixx",\n    "version": "7.0.0-alpha.0",\n    "services": [ "A", "B" ],\n    "nested": { "version": "1.2.3" }\n}\n',
    'devkit/package.json': '{\n    "name": "kixx-dev",\n    "version": "7.0.0-alpha.0",\n    "files": [ "kixx-dev.js" ],\n    "devDependencies": {\n        "kixx-test": "3.0.0"\n    }\n}\n',
    'devkit/deno.json': '{\n    "name": "@kixx/dev",\n    "version": "7.0.0-alpha.0",\n    "exports": { ".": "./kixx-dev.js" }\n}\n',
    'create-kixx/package.json': '{\n    "name": "create-kixx",\n    "version": "7.0.0-alpha.0",\n    "dependencies": {\n        "kixx-dev": "7.0.0-alpha.0"\n    }\n}\n',
    'plugins/README.md': '# Plugins, version "7.0.0-alpha.0"\n',
    'plugins/blog/plugin.json': '{ "name": "blog", "version": "7.0.0-alpha.0", "services": [] }\n',
    'plugins/notes/README.md': '# Not a plugin yet\n',
};

async function makeMonorepo(parent, overrides = {}) {
    const directory = await fsp.mkdtemp(path.join(parent, 'repo-'));
    const files = { ...MANIFESTS, ...overrides };

    for (const [ name, contents ] of Object.entries(files)) {
        const filepath = path.join(directory, ...name.split('/'));
        await fsp.mkdir(path.dirname(filepath), { recursive: true });
        await fsp.writeFile(filepath, contents);
    }

    for (const name of TOOL_FILES) {
        const filepath = path.join(directory, ...name.split('/'));
        await fsp.mkdir(path.dirname(filepath), { recursive: true });
        await fsp.copyFile(path.join(REPOSITORY_DIRECTORY, ...name.split('/')), filepath);
    }

    return { directory, files };
}

async function readAll(directory, files) {
    const contents = {};

    for (const name of Object.keys(files)) {
        contents[name] = await fsp.readFile(path.join(directory, ...name.split('/')), 'utf8');
    }

    return contents;
}

// Deno runs the test, but set-version is a Node.js script either way; node is
// on PATH wherever the root suite runs.
function runScript(directory, args) {
    const executable = process.versions.deno ? 'node' : process.execPath;
    const result = spawnSync(executable, [ path.join(directory, 'tools', 'set-version.js'), ...args ], {
        encoding: 'utf8',
        timeout: 30000,
    });

    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('set-version (OP1)', ({ after, before, describe, it }) => {
    let parent;

    before(async () => {
        parent = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-set-version-'));
    });

    after(async () => {
        await fsp.rm(parent, { recursive: true, force: true });
    });

    describe('listVersionManifests()', ({ it }) => {

        it('lists the fixed manifests, then each plugin directory holding a plugin.json', async () => {
            const { directory } = await makeMonorepo(parent);
            const manifests = await listVersionManifests(directory);

            assertEqual(JSON.stringify([
                { path: 'kixx/plugin.json', fields: [ 'version' ] },
                { path: 'devkit/package.json', fields: [ 'version' ] },
                { path: 'devkit/deno.json', fields: [ 'version' ] },
                { path: 'create-kixx/package.json', fields: [ 'version', 'dependencies.kixx-dev' ] },
                { path: 'plugins/blog/plugin.json', fields: [ 'version' ] },
            ]), JSON.stringify(manifests));
        });

        it('finds the four fixed manifests and the real plugins in this repository', async () => {
            const manifests = await listVersionManifests(REPOSITORY_DIRECTORY);
            const entries = await fsp.readdir(path.join(REPOSITORY_DIRECTORY, 'plugins'), { withFileTypes: true });
            const plugins = [];

            for (const entry of entries.filter((item) => item.isDirectory())) {
                try {
                    await fsp.access(path.join(REPOSITORY_DIRECTORY, 'plugins', entry.name, 'plugin.json'));
                    plugins.push(`plugins/${ entry.name }/plugin.json`);
                } catch {
                    // Not a plugin.
                }
            }

            assertEqual(JSON.stringify([
                'kixx/plugin.json',
                'devkit/package.json',
                'devkit/deno.json',
                'create-kixx/package.json',
                ...plugins.sort(),
            ]), JSON.stringify(manifests.map((manifest) => manifest.path)));
        });
    });

    describe('isSemanticVersion()', ({ it }) => {

        it('accepts releases and prereleases', () => {
            for (const value of [ '7.0.0', '7.0.0-alpha.1', '10.20.30-rc.0', '1.0.0-0a.x-y' ]) {
                assert(isSemanticVersion(value), value);
            }
        });

        it('refuses everything else', () => {
            for (const value of [ 'v7.0.0', '7.0', '7.0.0-', '07.0.0', '7.0.0-alpha..1', '7.0.0+build', ' 7.0.0', '7.0.0-01', '', null ]) {
                assert(!isSemanticVersion(value), String(value));
            }
        });
    });

    describe('setting a new version', ({ before, it }) => {
        let directory;
        let files;
        let result;

        before(async () => {
            ({ directory, files } = await makeMonorepo(parent));
            result = runScript(directory, [ '7.0.0-alpha.1' ]);
        });

        it('exits 0 and names each field it changed', () => {
            assertEqual(0, result.code, result.stderr);
            assertMatches('kixx/plugin.json version: 7.0.0-alpha.0 -> 7.0.0-alpha.1', result.stdout);
            assertMatches('create-kixx/package.json dependencies.kixx-dev: 7.0.0-alpha.0 -> 7.0.0-alpha.1', result.stdout);
            assertMatches('plugins/blog/plugin.json version', result.stdout);
        });

        it('changes only the version strings, byte for byte', async () => {
            const contents = await readAll(directory, files);

            for (const name of [ 'kixx/plugin.json', 'devkit/package.json', 'devkit/deno.json', 'create-kixx/package.json', 'plugins/blog/plugin.json' ]) {
                assertEqual(files[name].replaceAll('"7.0.0-alpha.0"', '"7.0.0-alpha.1"'), contents[name], name);
            }
        });

        it('leaves a plain file under plugins/ and a nested version alone', async () => {
            const contents = await readAll(directory, files);

            assertEqual(files['plugins/README.md'], contents['plugins/README.md']);
            assertEqual(files['plugins/notes/README.md'], contents['plugins/notes/README.md']);
            assertMatches('"nested": { "version": "1.2.3" }', contents['kixx/plugin.json']);
            assertMatches('"kixx-test": "3.0.0"', contents['devkit/package.json']);
        });

        it('prints no OLDEST_SUPPORTED_PROJECT_VERSION note for a prerelease of the same version', () => {
            assert(!result.stdout.includes('OLDEST_SUPPORTED_PROJECT_VERSION'));
        });
    });

    it('notes OLDEST_SUPPORTED_PROJECT_VERSION when MAJOR.MINOR.PATCH changes', async () => {
        const { directory } = await makeMonorepo(parent);
        const result = runScript(directory, [ '7.1.0' ]);

        assertEqual(0, result.code, result.stderr);
        assertMatches('OLDEST_SUPPORTED_PROJECT_VERSION', result.stdout);
    });

    it('changes nothing and says so when the version is already set', async () => {
        const { directory, files } = await makeMonorepo(parent);
        const result = runScript(directory, [ '7.0.0-alpha.0' ]);

        assertEqual(0, result.code, result.stderr);
        assertMatches('nothing changed', result.stdout);
        assertEqual(JSON.stringify(files), JSON.stringify(await readAll(directory, files)));
    });

    it('refuses invalid versions with exit 1, writing nothing', async () => {
        const { directory, files } = await makeMonorepo(parent);

        for (const value of [ 'v7.0.0', '7.0', '7.0.0-', '07.0.0', '7.0.0-alpha..1', '7.0.0+build' ]) {
            const result = runScript(directory, [ value ]);

            assertEqual(1, result.code, value);
            assertMatches(JSON.stringify(value), result.stderr);
            assertMatches('7.0.0-alpha.1', result.stderr);
        }

        assertEqual(JSON.stringify(files), JSON.stringify(await readAll(directory, files)));
    });

    it('prints usage and exits 1 without exactly one argument', async () => {
        const { directory } = await makeMonorepo(parent);

        for (const args of [ [], [ '7.0.0', '7.0.1' ] ]) {
            const result = runScript(directory, args);

            assertEqual(1, result.code);
            assertMatches('Usage: node tools/set-version.js <version>', result.stderr);
        }
    });

    it('refuses a manifest missing a field, writing nothing', async () => {
        const { directory, files } = await makeMonorepo(parent, {
            'create-kixx/package.json': '{\n    "name": "create-kixx",\n    "version": "7.0.0-alpha.0"\n}\n',
        });
        const result = runScript(directory, [ '7.0.0-alpha.1' ]);

        assertEqual(1, result.code);
        assertMatches('create-kixx/package.json has no string "dependencies.kixx-dev"', result.stderr);
        assertEqual(JSON.stringify(files), JSON.stringify(await readAll(directory, files)));
    });

    it('refuses a field that appears twice', async () => {
        const { directory, files } = await makeMonorepo(parent, {
            'devkit/deno.json': '{ "version": "7.0.0-alpha.0", "version": "7.0.0-alpha.0" }\n',
        });
        const error = await catchAsyncError(() => setVersion({ repositoryDirectory: directory, version: '7.0.0-alpha.1' }));

        assert(error, 'refused');
        assertMatches('more than one "version"', error.message);
        assertEqual(JSON.stringify(files), JSON.stringify(await readAll(directory, files)));
    });

    // A read-only file can't stop root, so the case can't run as root.
    it('names the manifests it already rewrote when a write fails', async () => {
        if (process.getuid?.() === 0) {
            return;
        }

        const { directory } = await makeMonorepo(parent);
        await fsp.chmod(path.join(directory, 'devkit', 'deno.json'), 0o444);

        const result = runScript(directory, [ '7.0.0-alpha.1' ]);

        assertEqual(1, result.code);
        assertMatches("can't write devkit/deno.json", result.stderr);
        assertMatches('already rewritten: kixx/plugin.json, devkit/package.json.', result.stderr);
        assert(!result.stderr.includes('no file was changed'), result.stderr);
    });
});
