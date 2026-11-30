import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import { sha256HexBytes } from '../../devkit/lib/canonical-hash.js';
import { createDirectoryPayload } from '../../devkit/lib/payload/directory-payload.js';
import { locatePayload } from '../../devkit/lib/payload/locate-payload.js';
import { serializePayloadIndex } from '../../devkit/lib/payload/payload-index.js';
import { stageDevkitPayload } from '../../tools/lib/stage-devkit-payload.js';


// A small monorepo: core, one plugin, one theme, and the skeleton, with
// dotfiles a maintainer's machine leaves behind.
const SOURCE_FILES = {
    'kixx/plugin.json': '{ "name": "kixx", "version": "7.1.0" }',
    'kixx/mod.js': 'export {};\n',
    'kixx/.DS_Store': 'x',
    'plugins/README.md': '# Plugins\n',
    'plugins/blog/plugin.json': '{ "name": "blog", "version": "7.1.0" }',
    'plugins/blog/.env': 'SECRET=1\n',
    'themes/2027/README.md': '# 2027\n',
    'themes/2027/public/favicon.ico': Uint8Array.from([ 0, 1, 254, 255 ]),
    'devkit/templates/project/package.json': '{}',
    'devkit/templates/project/gitignore': 'node_modules/\n',
};

async function writeTree(directory, files) {
    for (const [ name, contents ] of Object.entries(files)) {
        const filepath = path.join(directory, ...name.split('/'));
        await fsp.mkdir(path.dirname(filepath), { recursive: true });
        await fsp.writeFile(filepath, contents);
    }
}

function listFiles(directory) {
    return fs.readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
        .sort();
}

describe('stageDevkitPayload (CLI-4)', ({ after, before, describe, it }) => {
    let directory;

    before(async () => {
        directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-stage-payload-'));
    });

    after(async () => {
        await fsp.rm(directory, { recursive: true, force: true });
    });

    describe('from a small monorepo', ({ before, it }) => {
        let sourceDirectory;
        let devkitDirectory;
        let payload;
        let result;

        before(async () => {
            sourceDirectory = path.join(directory, 'small', 'repo');
            devkitDirectory = path.join(directory, 'small', 'package');

            await writeTree(sourceDirectory, SOURCE_FILES);

            // The package ships the skeleton, and an earlier stage left a
            // file the source no longer has.
            await writeTree(devkitDirectory, {
                'templates/project/package.json': SOURCE_FILES['devkit/templates/project/package.json'],
                'templates/project/gitignore': SOURCE_FILES['devkit/templates/project/gitignore'],
                'payload/kixx/removed.js': 'export {};\n',
            });

            payload = await createDirectoryPayload({
                roots: {
                    kixx: path.join(sourceDirectory, 'kixx'),
                    plugins: path.join(sourceDirectory, 'plugins'),
                    themes: path.join(sourceDirectory, 'themes'),
                    skeleton: path.join(sourceDirectory, 'devkit', 'templates', 'project'),
                },
            });

            result = await stageDevkitPayload({ payload, devkitDirectory });
        });

        it('writes core, plugins, and themes under payload/, and the index, replacing the earlier stage', () => {
            const expected = [
                'payload/index.json',
                'payload/kixx/mod.js',
                'payload/kixx/plugin.json',
                'payload/plugins/blog/plugin.json',
                'payload/themes/2027/README.md',
                'payload/themes/2027/public/favicon.ico',
            ];

            assertEqual(JSON.stringify(expected), JSON.stringify(listFiles(devkitDirectory).filter((name) => name.startsWith('payload/'))));
            assertEqual(JSON.stringify(expected), JSON.stringify(result.stagedFiles));
        });

        it('copies bytes exactly', async () => {
            const bytes = await fsp.readFile(path.join(devkitDirectory, 'payload', 'themes', '2027', 'public', 'favicon.ico'));

            assertEqual('0,1,254,255', new Uint8Array(bytes).join(','));
        });

        it('writes an index listing every logical path, the skeleton included, with its SHA-256', async () => {
            const indexText = await fsp.readFile(path.join(devkitDirectory, 'payload', 'index.json'), 'utf8');
            const digests = {};

            for (const logicalPath of await payload.listFiles()) {
                digests[logicalPath] = sha256HexBytes(await payload.readFile(logicalPath));
            }

            assertEqual(7, Object.keys(digests).length);
            assertEqual(7, result.indexedFiles);
            assertEqual(serializePayloadIndex({ kixxVersion: '7.1.0', files: digests }), indexText);
            assert(indexText.includes('"skeleton/gitignore"'), 'the index names the skeleton');
        });

        it('stages what the packed-on-disk reader reads back', async () => {
            const packed = await locatePayload({
                moduleUrl: new URL('lib/payload/locate-payload.js', pathToFileURL(`${ devkitDirectory }/`)),
            });

            assertEqual('7.1.0', packed.version);
            assertEqual(JSON.stringify(await payload.listFiles()), JSON.stringify(await packed.listFiles()));
        });
    });

    it('stages every file the source payload lists', async () => {
        const devkitDirectory = path.join(directory, 'source', 'package');
        const payload = await locatePayload();
        const result = await stageDevkitPayload({ payload, devkitDirectory });

        const expected = (await payload.listFiles())
            .filter((logicalPath) => !logicalPath.startsWith('skeleton/'))
            .map((logicalPath) => `payload/${ logicalPath }`)
            .concat('payload/index.json')
            .sort();

        assertEqual(JSON.stringify(expected), JSON.stringify(listFiles(devkitDirectory)));
        assertEqual(JSON.stringify(expected), JSON.stringify(result.stagedFiles));
        assertEqual((await payload.listFiles()).length, result.indexedFiles);
    }, { timeout: 10000 });
});
