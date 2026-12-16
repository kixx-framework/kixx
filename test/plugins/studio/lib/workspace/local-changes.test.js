import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';
import {
    EMPTY_TREE_OID,
    createMemoryObjectStore,
    writeTreeWithEdits,
} from '../../../../../plugins/studio/lib/git/index.js';
import { selectExposedUntracked } from '../../../../../plugins/studio/lib/workspace/local-changes.js';


// Builds a tree from `{ 'git/path': content }`.
async function buildTree(objects, files) {
    const edits = Object.entries(files).map(([ filePath, content ]) => ({ path: filePath, content }));
    return edits.length === 0 ? EMPTY_TREE_OID : await writeTreeWithEdits(objects, null, edits);
}

// Selects among the VFS paths `vfsPaths`, with tree(V) and the result tree
// built from file specs.
async function select(vfsPaths, draftFiles, resultFiles) {
    const objects = createMemoryObjectStore();
    const draftTree = await buildTree(objects, draftFiles);
    const resultTree = await buildTree(objects, resultFiles);
    const files = vfsPaths.map((path) => ({ path }));

    return (await selectExposedUntracked(objects, { files, draftTree, resultTree })).join(',');
}


describe('workspace/local-changes selectExposedUntracked', ({ it }) => {
    const DRAFT = { 'a.txt': 'a\n', '.gitignore': '*.log\nsecret.env\n' };

    it('selects nothing when every VFS file is in the draft\'s tree', async () => {
        assertEqual('', await select([ '/.gitignore', '/a.txt' ], DRAFT, {}));
    });

    it('selects an untracked file the result\'s ignore files no longer ignore, and keeps one they still ignore', async () => {
        const result = { 'a.txt': 'a\n', '.gitignore': '*.log\n' };

        assertEqual('/secret.env', await select([ '/.gitignore', '/a.txt', '/keep.log', '/secret.env' ], DRAFT, result));
    });

    it('applies the result\'s nested ignore files and ignored directories', async () => {
        const draft = { 'sub/.gitignore': '*.tmp\n', '.gitignore': 'cache/\n' };
        const result = { 'sub/.gitignore': '*.tmp\n', 'other.txt': 'o\n' };
        const vfs = [ '/sub/.gitignore', '/sub/x.tmp', '/cache/data.bin', '/.gitignore' ];

        assertEqual('/cache/data.bin', await select(vfs, draft, result));
    });

    it('leaves obstacles of the result tree to the apply', async () => {
        const draft = { '.gitignore': '*\n' };
        const result = { 'file.txt': 'f\n', 'dir/inner.txt': 'i\n', 'parent': 'p\n' };
        const vfs = [ '/.gitignore', '/file.txt', '/dir', '/parent/below.txt', '/free.txt' ];

        assertEqual('/free.txt', await select(vfs, draft, result));
    });

    it('sorts the paths by their UTF-8 bytes', async () => {
        const vfs = [ '/\u{1F600}.txt', '/\uFF61.txt', '/b.txt' ];

        assertEqual('/b.txt,/\uFF61.txt,/\u{1F600}.txt', await select(vfs, {}, {}));
    });
});
