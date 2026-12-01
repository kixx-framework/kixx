import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import { checkReleaseTag, distTagFor } from '../../tools/lib/release-version.js';


const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../../', import.meta.url));

// check-release locates the repository from its own location, so the script
// tests run a copy of it inside a temporary monorepo.
const TOOL_FILES = [
    'tools/package.json',
    'tools/check-release.js',
    'tools/lib/release-version.js',
    'tools/lib/semantic-version.js',
    'tools/lib/version-manifests.js',
];

function manifestsAt(version) {
    return {
        'kixx/plugin.json': `{ "name": "kixx", "version": "${ version }" }\n`,
        'devkit/package.json': `{ "name": "kixx-dev", "version": "${ version }" }\n`,
        'devkit/deno.json': `{ "name": "@kixx/dev", "version": "${ version }" }\n`,
        'create-kixx/package.json': `{ "name": "create-kixx", "version": "${ version }", "dependencies": { "kixx-dev": "${ version }" } }\n`,
        'plugins/blog/plugin.json': `{ "name": "blog", "version": "${ version }" }\n`,
    };
}

async function makeMonorepo(parent, files) {
    const directory = await fsp.mkdtemp(path.join(parent, 'repo-'));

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

    return directory;
}

// Deno runs the test, but check-release is a Node.js script either way; node
// is on PATH wherever the root suite runs.
function runScript(directory, args) {
    const executable = process.versions.deno ? 'node' : process.execPath;
    const result = spawnSync(executable, [ path.join(directory, 'tools', 'check-release.js'), ...args ], {
        encoding: 'utf8',
        timeout: 30000,
    });

    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('check-release (OP3)', ({ after, before, describe, it }) => {
    let parent;

    before(async () => {
        parent = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-check-release-'));
    });

    after(async () => {
        await fsp.rm(parent, { recursive: true, force: true });
    });

    describe('distTagFor()', ({ it }) => {

        it('is latest for a release and the first identifier for a prerelease', () => {
            assertEqual('latest', distTagFor('7.0.0'));
            assertEqual('alpha', distTagFor('7.0.0-alpha.1'));
            assertEqual('rc', distTagFor('7.0.0-rc.2'));
            assertEqual('beta', distTagFor('7.1.0-beta'));
        });

        it('refuses a prerelease that names no dist-tag, and an invalid version', () => {
            for (const value of [ '7.0.0-1', '7.0.0-alpha1', '7.0.0-Alpha.1', 'v7.0.0' ]) {
                const error = catchError(() => distTagFor(value));

                assert(error, `refuses ${ value }`);
                assertMatches(value, error.message);
            }
        });

        it('refuses latest and x, so a prerelease never moves latest or names a range', () => {
            for (const value of [ '7.0.0-latest.1', '7.0.0-x.1', '7.0.0-X.1' ]) {
                const error = catchError(() => distTagFor(value));

                assert(error, `refuses ${ value }`);
                assertMatches(value, error.message);
            }
        });
    });

    describe('checkReleaseTag()', ({ it }) => {

        it('names every mismatched field', () => {
            const { problems } = checkReleaseTag({
                tag: 'v7.0.0-alpha.1',
                manifests: [
                    { path: 'kixx/plugin.json', field: 'version', value: '7.0.0-alpha.1' },
                    { path: 'create-kixx/package.json', field: 'dependencies.kixx-dev', value: '7.0.0-alpha.0' },
                    { path: 'devkit/deno.json', field: 'version', value: undefined },
                ],
            });

            assertEqual(2, problems.length);
            assertMatches('create-kixx/package.json dependencies.kixx-dev is "7.0.0-alpha.0"', problems[0]);
            assertMatches('devkit/deno.json version is undefined', problems[1]);
        });

        it('refuses a prerelease that names no dist-tag', () => {
            const { problems } = checkReleaseTag({ tag: 'v7.0.0-alpha1', manifests: [] });

            assertEqual(1, problems.length);
            assertMatches('names no dist-tag', problems[0]);
        });
    });

    describe('the script on a temporary monorepo', ({ before, it }) => {
        let directory;

        before(async () => {
            directory = await makeMonorepo(parent, manifestsAt('7.0.0-alpha.1'));
        });

        it('prints version and dist_tag for a matching tag', () => {
            const result = runScript(directory, [ 'v7.0.0-alpha.1' ]);

            assertEqual(0, result.code, result.stderr);
            assertEqual('version=7.0.0-alpha.1\ndist_tag=alpha\n', result.stdout);
        });

        it('refuses a tag without v, and v6-final', () => {
            for (const tag of [ '7.0.0-alpha.1', 'v6-final' ]) {
                const result = runScript(directory, [ tag ]);

                assertEqual(1, result.code, tag);
                assertMatches('is not a release tag', result.stderr);
                assertEqual('', result.stdout);
            }
        });

        it('prints usage without exactly one argument', () => {
            const result = runScript(directory, []);

            assertEqual(1, result.code);
            assertMatches('Usage: node tools/check-release.js <tag>', result.stderr);
        });
    });

    it('refuses a mismatch in each manifest field, naming file and field', async () => {
        const fields = [
            [ 'kixx/plugin.json', 'version' ],
            [ 'devkit/package.json', 'version' ],
            [ 'devkit/deno.json', 'version' ],
            [ 'create-kixx/package.json', 'version' ],
            [ 'create-kixx/package.json', 'dependencies.kixx-dev' ],
            [ 'plugins/blog/plugin.json', 'version' ],
        ];

        for (const [ file, field ] of fields) {
            const files = manifestsAt('7.0.0-alpha.1');
            const document = JSON.parse(files[file]);

            if (field === 'version') {
                document.version = '7.0.0-alpha.0';
            } else {
                document.dependencies['kixx-dev'] = '7.0.0-alpha.0';
            }
            files[file] = JSON.stringify(document);

            const result = runScript(await makeMonorepo(parent, files), [ 'v7.0.0-alpha.1' ]);

            assertEqual(1, result.code, `${ file } ${ field }`);
            assertMatches(`${ file } ${ field } is "7.0.0-alpha.0", not 7.0.0-alpha.1`, result.stderr);
            assertEqual('', result.stdout);
        }
    });

    it('releases this repository\'s own version on its dist-tag', async () => {
        const core = JSON.parse(await fsp.readFile(path.join(REPOSITORY_DIRECTORY, 'kixx', 'plugin.json'), 'utf8'));
        const executable = process.versions.deno ? 'node' : process.execPath;
        const result = spawnSync(executable, [ path.join(REPOSITORY_DIRECTORY, 'tools', 'check-release.js'), `v${ core.version }` ], {
            encoding: 'utf8',
            timeout: 30000,
        });

        assertEqual(0, result.status, result.stderr);
        assertEqual(`version=${ core.version }\ndist_tag=${ distTagFor(core.version) }\n`, result.stdout);
    });
});
