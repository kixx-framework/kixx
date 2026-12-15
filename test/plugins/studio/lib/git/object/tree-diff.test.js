import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';
import { diffTrees, collectNewObjects } from '../../../../../../plugins/studio/lib/git/object/tree-diff.js';
import { EMPTY_TREE_OID } from '../../../../../../plugins/studio/lib/git/object/object.js';
import { createMemoryObjectStore } from '../../../../../../plugins/studio/lib/git/stores/memory-stores.js';
import { makeScratchDirectory, runGit, readAllObjects } from '../../../helpers/git-fixtures.js';


const STATUS_LETTERS = { added: 'A', modified: 'M', deleted: 'D' };

const OLD_FILES = {
    'a.txt': 'a\n',
    'dir/b.txt': 'b\n',
    'dir/sub/c.txt': 'c\n',
    'f': 'f is a file\n',
    'g/x.txt': 'g is a directory\n',
    'mode.sh': 'echo mode\n',
    'gone/deep/y.txt': 'removed\n',
    'keep/k.txt': 'unchanged\n',
};

const NEW_FILES = {
    'a.txt': 'a changed\n',
    'dir/b.txt': 'b\n',
    'dir/sub/c.txt': 'c\n',
    'dir/sub/new.txt': 'new\n',
    'f/inner.txt': 'f is a directory\n',
    'g': 'g is a file\n',
    'mode.sh': 'echo mode\n',
    'added/deep/z.txt': 'z\n',
    'keep/k.txt': 'unchanged\n',
};

function toText(bytes) {
    return Buffer.from(bytes).toString('utf8');
}

// Builds a tree with real git from a file map, in a throwaway work tree and
// index that share one object database.
async function writeGitTree(gitDir, scratch, files, executables) {
    const workDir = await fsp.mkdtemp(path.join(scratch, 'work-'));
    const env = { GIT_INDEX_FILE: `${ workDir }.index` };

    for (const [ filePath, content ] of Object.entries(files)) {
        const fullPath = path.join(workDir, filePath);
        await fsp.mkdir(path.dirname(fullPath), { recursive: true });
        await fsp.writeFile(fullPath, content);
    }

    const gitArgs = [ '--git-dir', gitDir, '--work-tree', workDir ];
    await runGit([ ...gitArgs, 'add', '-A' ], { cwd: workDir, env });
    for (const filePath of executables ?? []) {
        await runGit([ ...gitArgs, 'update-index', '--chmod=+x', filePath ], { cwd: workDir, env });
    }

    const { stdout } = await runGit([ ...gitArgs, 'write-tree' ], { cwd: workDir, env });
    return toText(stdout).trim();
}

async function gitNameStatus(gitDir, oldTree, newTree) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'diff-tree', '-r', '--name-status', oldTree, newTree ]);
    return toText(stdout).trim().split('\n').filter(Boolean);
}

async function gitNewObjects(gitDir, oldTree, newTree) {
    const args = [ '--git-dir', gitDir, 'rev-list', '--objects', newTree ];
    if (oldTree !== EMPTY_TREE_OID) {
        args.push('--not', oldTree);
    }
    const { stdout } = await runGit(args);
    return toText(stdout).trim().split('\n').filter(Boolean).map((line) => line.slice(0, 40)).sort();
}

function formatChanges(changes) {
    return changes.map((change) => `${ STATUS_LETTERS[change.status] }\t${ change.path }`);
}

function makeCountingStore(objects) {
    const readOids = [];
    return {
        readOids,
        has: objects.has,
        write: objects.write,
        read(oid) {
            readOids.push(oid);
            return objects.read(oid);
        },
    };
}


describe('git/object/tree-diff', ({ before, after, it }) => {
    let scratch;
    let gitDir;
    let objects;
    let oldTree;
    let newTree;
    let gitlinkTree;

    before(async () => {
        scratch = await makeScratchDirectory('tree-diff-');
        gitDir = path.join(scratch, 'repo.git');
        await runGit([ 'init', '-q', '--bare', '-b', 'main', gitDir ]);

        oldTree = await writeGitTree(gitDir, scratch, OLD_FILES, []);
        newTree = await writeGitTree(gitDir, scratch, NEW_FILES, [ 'mode.sh' ]);

        // A gitlink whose target is absent: diffing must never read it.
        const workDir = await fsp.mkdtemp(path.join(scratch, 'gitlink-'));
        const env = { GIT_INDEX_FILE: `${ workDir }.index` };
        await runGit([ '--git-dir', gitDir, 'update-index', '--add', '--cacheinfo', `160000,${ 'd'.repeat(40) },sub` ], { cwd: workDir, env });
        await runGit([ '--git-dir', gitDir, 'update-index', '--add', '--cacheinfo', `160000,${ 'e'.repeat(40) },sub2` ], { cwd: workDir, env });
        gitlinkTree = toText((await runGit([ '--git-dir', gitDir, 'write-tree' ], { cwd: workDir, env })).stdout).trim();

        objects = createMemoryObjectStore();
        for (const { type, data } of await readAllObjects(gitDir)) {
            await objects.write(type, data);
        }
    }, { timeout: 20000 });

    after(async () => {
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    it('matches git diff-tree for type changes and a mode-only change', async () => {
        const changes = await diffTrees(objects, oldTree, newTree);

        assertEqual(
            (await gitNameStatus(gitDir, oldTree, newTree)).join('\n'),
            formatChanges(changes).join('\n'),
        );

        const modeChange = changes.find((change) => change.path === 'mode.sh');
        assertEqual('modified', modeChange.status);
        assertEqual('100644', modeChange.oldMode);
        assertEqual('100755', modeChange.newMode);
        assertEqual(modeChange.oldOid, modeChange.newOid);
    }, { timeout: 5000 });

    it('matches git diff-tree in the reverse direction', async () => {
        const changes = await diffTrees(objects, newTree, oldTree);

        assertEqual(
            (await gitNameStatus(gitDir, newTree, oldTree)).join('\n'),
            formatChanges(changes).join('\n'),
        );
    }, { timeout: 5000 });

    it('treats null and the empty tree as no tree', async () => {
        const expected = (await gitNameStatus(gitDir, EMPTY_TREE_OID, newTree)).join('\n');

        assertEqual(expected, formatChanges(await diffTrees(objects, null, newTree)).join('\n'));
        assertEqual(expected, formatChanges(await diffTrees(objects, EMPTY_TREE_OID, newTree)).join('\n'));

        const deletions = await diffTrees(objects, oldTree, null);
        assertEqual(Object.keys(OLD_FILES).length, deletions.length);
        assertEqual(true, deletions.every((change) => change.status === 'deleted' && change.newOid === null));
    }, { timeout: 5000 });

    it('reads nothing for identical trees and skips unchanged subtrees', async () => {
        const counting = makeCountingStore(objects);

        assertEqual(0, (await diffTrees(counting, oldTree, oldTree)).length);
        assertEqual(0, counting.readOids.length);

        const keepTree = toText((await runGit([ '--git-dir', gitDir, 'rev-parse', `${ oldTree }:keep` ])).stdout).trim();
        await diffTrees(counting, oldTree, newTree);

        assertEqual(false, counting.readOids.includes(keepTree));
    });

    it('treats gitlinks as leaves and never reads them', async () => {
        const counting = makeCountingStore(objects);

        const changes = await diffTrees(counting, gitlinkTree, null);

        assertEqual('D\tsub\nD\tsub2', formatChanges(changes).join('\n'));
        assertEqual('160000', changes[0].oldMode);
        assertEqual(JSON.stringify([ gitlinkTree ]), JSON.stringify(counting.readOids));

        const collected = await collectNewObjects(objects, null, gitlinkTree);
        assertEqual(0, collected.blobs.length);
        assertEqual(JSON.stringify([ gitlinkTree ]), JSON.stringify(collected.trees));
    });

    it('collects the same new objects as git rev-list', async () => {
        for (const [ from, to ] of [ [ oldTree, newTree ], [ newTree, oldTree ], [ EMPTY_TREE_OID, newTree ] ]) {
            const { trees, blobs } = await collectNewObjects(objects, from, to);
            const ours = [ ...trees, ...blobs ].sort();

            assertEqual(new Set(ours).size, ours.length, 'deduplicated');
            assertEqual((await gitNewObjects(gitDir, from, to)).join('\n'), ours.join('\n'));

            for (const oid of trees) {
                assertEqual('tree', (await objects.read(oid)).type);
            }
            for (const oid of blobs) {
                assertEqual('blob', (await objects.read(oid)).type);
            }
        }
    }, { timeout: 5000 });

    it('collects nothing for identical trees', async () => {
        const { trees, blobs } = await collectNewObjects(objects, newTree, newTree);

        assertEqual(0, trees.length + blobs.length);
    });
});
