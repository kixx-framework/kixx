import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import { checkVersions, listVersionFiles, parseVersion, setVersion } from '../../tools/lib/version-files.js';


const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../../', import.meta.url));

const OLD = '7.0.0-alpha.0';
const NEW = '7.1.0-beta.2';

function readRepositoryFile(filePath) {
    return fs.readFileSync(path.join(REPOSITORY_DIRECTORY, ...filePath.split('/')), 'utf8');
}

// A mini repository with the real file shapes. The real kixx/plugin.json
// has inline arrays a JSON.stringify would reformat.
function miniRepositoryFiles() {
    return {
        'kixx/plugin.json': readRepositoryFile('kixx/plugin.json'),
        'devkit/package.json': readRepositoryFile('devkit/package.json'),
        'devkit/deno.json': readRepositoryFile('devkit/deno.json'),
        'create-kixx/package.json': readRepositoryFile('create-kixx/package.json'),
        'test-app/integration-probe/plugin.json': readRepositoryFile('test-app/integration-probe/plugin.json'),
        'plugins/README.md': '# Plugins\n',
        'plugins/blog/plugin.json': `{\n    "name": "blog",\n    "version": "${ OLD }",\n    "core": "7.0.0",\n    "tags": [ "a", "b" ]\n}\n`,
        'plugins/notes/README.md': 'not a plugin\n',
        'devkit/README.md': [
            `deno run -A jsr:@kixx/dev@${ OLD } new my-site`,
            'deno install -g -n kixx-dev jsr:@kixx/dev',
            'deno run -A jsr:@kixx/dev@<version> new my-site',
            `Or jsr:@kixx/dev@${ OLD }.`,
            '',
        ].join('\n'),
    };
}

async function writeTree(directory, files) {
    for (const [ name, contents ] of Object.entries(files)) {
        const filepath = path.join(directory, ...name.split('/'));
        await fsp.mkdir(path.dirname(filepath), { recursive: true });
        await fsp.writeFile(filepath, contents);
    }
}

function readTree(directory, files) {
    const result = {};
    for (const name of Object.keys(files)) {
        result[name] = fs.readFileSync(path.join(directory, ...name.split('/')), 'utf8');
    }
    return result;
}


describe('parseVersion (VER-1)', ({ it }) => {

    it('parses a stable version and a prerelease', () => {
        assertEqual(JSON.stringify({ major: 7, minor: 0, patch: 0, prerelease: [] }), JSON.stringify(parseVersion('7.0.0')));
        assertEqual(
            JSON.stringify({ major: 7, minor: 1, patch: 12, prerelease: [ 'alpha', '0' ] }),
            JSON.stringify(parseVersion('7.1.12-alpha.0')),
        );
        assertEqual(JSON.stringify([ 'rc-1' ]), JSON.stringify(parseVersion('7.0.0-rc-1').prerelease));
    });

    it('refuses build metadata, a v prefix, an empty string, and a non-string', () => {
        for (const text of [ '7.0.0+build', '7.0.0-alpha.0+sha', 'v7.0.0', '', '7.0', '7.0.0-', '7.0.0-alpha..0', undefined ]) {
            let error;
            try {
                parseVersion(text);
            } catch (caught) {
                error = caught;
            }
            assert(error, `refuses ${ JSON.stringify(text) }`);
            assert(error.message.includes(JSON.stringify(text)), 'the message names the input');
        }
    });
});


describe('version copies in a mini repository (VER-1)', ({ before, after, it }) => {
    let directory;
    let count = 0;

    async function makeRepository(overrides = {}) {
        count += 1;
        const repositoryDirectory = path.join(directory, `repository-${ count }`);
        const files = { ...miniRepositoryFiles(), ...overrides };
        await writeTree(repositoryDirectory, files);
        return { repositoryDirectory, files };
    }

    before(async () => {
        directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-set-version-'));
    });

    after(async () => {
        await fsp.rm(directory, { recursive: true, force: true });
    });

    it('lists plugin directories that hold plugin.json, and only existing docs', async () => {
        const { repositoryDirectory } = await makeRepository();
        const paths = listVersionFiles(repositoryDirectory).map((entry) => entry.path);

        assert(paths.includes('plugins/blog/plugin.json'), 'includes the plugin');
        assert(!paths.some((filePath) => filePath.startsWith('plugins/notes')), 'skips a directory with no plugin.json');
        assert(!paths.includes('plugins/README.md'), 'skips a plain file');
        assert(paths.includes('devkit/README.md'), 'includes an existing doc');
        assert(!paths.includes('PUBLISHING.md'), 'skips a missing doc');
    });

    it('reports no mismatch when every copy agrees', async () => {
        const { repositoryDirectory } = await makeRepository();
        const { version, mismatches } = checkVersions(repositoryDirectory);

        assertEqual(OLD, version);
        assertEqual(0, mismatches.length);
    });

    it('reports each mismatch with its path and field', async () => {
        const createManifest = readRepositoryFile('create-kixx/package.json')
            .replace(`"kixx-dev": "${ OLD }"`, '"kixx-dev": "7.0.0-alpha.9"');
        const { repositoryDirectory } = await makeRepository({
            'create-kixx/package.json': createManifest,
            'usage-docs/README.md': 'deno run -A jsr:@kixx/dev@6.0.0 new my-site\n',
        });
        const { mismatches } = checkVersions(repositoryDirectory);

        assertEqual(2, mismatches.length);
        assertEqual(JSON.stringify({ path: 'create-kixx/package.json', field: 'dependencies.kixx-dev', found: '7.0.0-alpha.9' }), JSON.stringify(mismatches[0]));
        assertEqual(JSON.stringify({ path: 'usage-docs/README.md', field: 'jsr:@kixx/dev@', found: '6.0.0' }), JSON.stringify(mismatches[1]));
    });

    it('rewrites every copy and changes no other byte', async () => {
        const { repositoryDirectory, files } = await makeRepository();
        const changed = setVersion(repositoryDirectory, NEW);
        const result = readTree(repositoryDirectory, files);

        assertEqual(
            JSON.stringify([
                'kixx/plugin.json',
                'devkit/package.json',
                'devkit/deno.json',
                'create-kixx/package.json',
                'plugins/blog/plugin.json',
                'test-app/integration-probe/plugin.json',
                'devkit/README.md',
            ]),
            JSON.stringify(changed),
        );

        for (const name of Object.keys(files)) {
            // Putting the old version back must give the original bytes, so
            // only version substrings differ.
            const restored = result[name]
                .split(`"version": "${ NEW }"`).join(`"version": "${ OLD }"`)
                .split(`"kixx-dev": "${ NEW }"`).join(`"kixx-dev": "${ OLD }"`)
                .split(`jsr:@kixx/dev@${ NEW }`).join(`jsr:@kixx/dev@${ OLD }`);
            assertEqual(files[name], restored, name);
        }

        assertEqual(NEW, JSON.parse(result['create-kixx/package.json']).dependencies['kixx-dev']);
        assertEqual(0, checkVersions(repositoryDirectory).mismatches.length);
    });

    it('leaves placeholders and the bare specifier alone', async () => {
        const { repositoryDirectory } = await makeRepository();
        setVersion(repositoryDirectory, NEW);
        const text = fs.readFileSync(path.join(repositoryDirectory, 'devkit', 'README.md'), 'utf8');

        assert(text.includes(`jsr:@kixx/dev@${ NEW } new my-site`), 'rewrites the exact specifier');
        assert(text.includes(`Or jsr:@kixx/dev@${ NEW }.`), 'keeps the sentence period');
        assert(text.includes('jsr:@kixx/dev\n'), 'keeps the bare specifier');
        assert(text.includes('jsr:@kixx/dev@<version>'), 'keeps the placeholder');
    });

    it('writes nothing when every copy already holds the version', async () => {
        const { repositoryDirectory, files } = await makeRepository();
        const changed = setVersion(repositoryDirectory, OLD);

        assertEqual(0, changed.length);
        assertEqual(JSON.stringify(files), JSON.stringify(readTree(repositoryDirectory, files)));
    });

    it('refuses a duplicated version key and writes nothing', async () => {
        const probe = readRepositoryFile('test-app/integration-probe/plugin.json')
            .replace(`"version": "${ OLD }",`, `"version": "${ OLD }",\n    "nested": { "version": "${ OLD }" },`);
        const { repositoryDirectory, files } = await makeRepository({ 'test-app/integration-probe/plugin.json': probe });

        let error;
        try {
            setVersion(repositoryDirectory, NEW);
        } catch (caught) {
            error = caught;
        }

        assert(error, 'refuses');
        assert(error.message.includes('test-app/integration-probe/plugin.json'), 'names the file');
        assertEqual(JSON.stringify(files), JSON.stringify(readTree(repositoryDirectory, files)));
    });

    it('refuses a bad version and writes nothing', async () => {
        const { repositoryDirectory, files } = await makeRepository();

        let error;
        try {
            setVersion(repositoryDirectory, '7.1.0+build');
        } catch (caught) {
            error = caught;
        }

        assert(error, 'refuses');
        assertEqual(JSON.stringify(files), JSON.stringify(readTree(repositoryDirectory, files)));
    });

    it('throws for a missing JSON copy', async () => {
        const { repositoryDirectory } = await makeRepository();
        await fsp.rm(path.join(repositoryDirectory, 'devkit', 'deno.json'));

        let error;
        try {
            checkVersions(repositoryDirectory);
        } catch (caught) {
            error = caught;
        }

        assert(error, 'throws');
    });
});
