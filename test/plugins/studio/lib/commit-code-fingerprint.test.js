import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { computeCommitCodeFingerprint } from '../../../../plugins/studio/lib/commit-code-fingerprint.js';
import { createMemoryObjectStore } from '../../../../plugins/studio/lib/git/index.js';
import { makeScratchDirectory, readAllObjects, runGit } from '../helpers/git-fixtures.js';
import {
    CONTENT_ROOTS,
    EMPTY_FINGERPRINT,
    GOLDEN_BLOBS,
    GOLDEN_TREE,
    SHA1_FINGERPRINT,
    SHA1_OIDS,
} from '../../../kixx/code-fingerprint/code-fingerprint-goldens.js';


// Runs git on a bare repository and returns its trimmed output.
async function git(gitDir, args, options) {
    const { stdout } = await runGit([ '--git-dir', gitDir, ...args ], options);
    return Buffer.from(stdout).toString('utf8').trim();
}

// The golden tree is built from blobs and index entries alone, as in
// test/kixx/code-fingerprint/git-tree.test.js, then committed. The
// gitlink's oid names no object, which is what a submodule entry is.
describe('computeCommitCodeFingerprint', ({ before, after, it }) => {
    let directory;
    let objects;
    let goldenCommit;
    let emptyCommit;

    before(async () => {
        directory = await makeScratchDirectory('studio-code-fingerprint-');
        const gitDir = path.join(directory, 'repository.git');

        await runGit([ 'init', '-q', '--bare', '--object-format=sha1', gitDir ]);

        for (const content of Object.values(GOLDEN_BLOBS)) {
            await git(gitDir, [ 'hash-object', '-w', '--no-filters', '--stdin' ], { input: content });
        }

        // An empty index writes the empty tree.
        const env = { GIT_INDEX_FILE: path.join(directory, 'index') };
        const emptyTree = await git(gitDir, [ 'write-tree' ], { env });
        emptyCommit = await git(gitDir, [ 'commit-tree', emptyTree, '-m', 'Empty' ]);

        const cacheinfo = [];
        for (const [ mode, blob, entryPath ] of GOLDEN_TREE) {
            cacheinfo.push('--cacheinfo', `${ mode },${ SHA1_OIDS[blob] },${ entryPath }`);
        }
        await git(gitDir, [ 'update-index', '--add', ...cacheinfo ], { env });
        const goldenTree = await git(gitDir, [ 'write-tree' ], { env });
        goldenCommit = await git(gitDir, [ 'commit-tree', goldenTree, '-p', emptyCommit, '-m', 'Golden' ]);

        objects = createMemoryObjectStore();
        for (const object of await readAllObjects(gitDir)) {
            await objects.write(object.type, object.data);
        }
    }, { timeout: 10000 });

    after(async () => {
        if (directory) {
            await fsp.rm(directory, { recursive: true, force: true });
        }
    });

    it('gives the golden fingerprint for the golden tree', async () => {
        const fingerprint = await computeCommitCodeFingerprint({ objects, commitOid: goldenCommit, contentRoots: CONTENT_ROOTS });
        assertEqual(SHA1_FINGERPRINT, fingerprint);
    });

    it('gives the empty fingerprint for an empty tree', async () => {
        const fingerprint = await computeCommitCodeFingerprint({ objects, commitOid: emptyCommit, contentRoots: CONTENT_ROOTS });
        assertEqual(EMPTY_FINGERPRINT, fingerprint);
    });
});
