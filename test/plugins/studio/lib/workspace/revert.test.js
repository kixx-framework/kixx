import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';
import {
    EMPTY_TREE_OID,
    createMemoryObjectStore,
    diffTrees,
    writeTreeWithEdits,
} from '../../../../../plugins/studio/lib/git/index.js';
import { fromTreeChange } from '../../../../../plugins/studio/lib/workspace/local-changes.js';
import { planRevert } from '../../../../../plugins/studio/lib/workspace/revert.js';


// Builds a tree from `{ 'git/path': content }`; `{ content, mode }` sets a
// mode. `null` content is skipped, so specs can be spread and overridden.
async function buildTree(objects, files) {
    const edits = Object.entries(files)
        .filter(([ , value ]) => value !== null)
        .map(([ filePath, value ]) => (typeof value === 'string'
            ? { path: filePath, content: value }
            : { path: filePath, content: value.content, mode: value.mode }));

    return edits.length === 0 ? EMPTY_TREE_OID : await writeTreeWithEdits(objects, null, edits);
}

// Plans reverting C (commitFiles) to B (baseFiles) on S (currentFiles).
async function plan(commitFiles, baseFiles, currentFiles) {
    const objects = createMemoryObjectStore();
    const commitTree = await buildTree(objects, commitFiles);
    const baseTree = await buildTree(objects, baseFiles);
    const currentTree = await buildTree(objects, currentFiles);
    const reversal = (await diffTrees(objects, commitTree, baseTree)).map(fromTreeChange);

    return await planRevert(objects, { reversal, commitTree, baseTree, currentTree });
}

function describeChanges(changes) {
    return changes.map((change) => `${ change.path } ${ change.status }`).join('\n');
}

function describeConflicts(conflicts) {
    return conflicts.map((conflict) => conflict.path).join(',');
}


describe('workspace/revert planRevert', ({ it }) => {
    const KEEP = { 'keep.txt': 'keep\n' };

    it('reverses each kind of change when the current version is the commit\'s', async () => {
        const base = { ...KEEP, 'modified.txt': 'old\n', 'deleted.txt': 'gone\n', 'mode.sh': 'run\n' };
        const commit = { ...KEEP, 'modified.txt': 'new\n', 'added.txt': 'added\n', 'mode.sh': { content: 'run\n', mode: '100755' } };

        const result = await plan(commit, base, commit);

        assertEqual(
            '/added.txt deleted\n/deleted.txt added\n/mode.sh modified\n/modified.txt modified',
            describeChanges(result.changes),
        );
        assertEqual('', describeConflicts(result.conflicts));

        const modeOnly = result.changes.find((change) => change.path === '/mode.sh');
        assertEqual(modeOnly.oldOid, modeOnly.newOid);
        assertEqual('100755', modeOnly.oldMode);
        assertEqual('100644', modeOnly.newMode);

        const added = result.changes.find((change) => change.path === '/deleted.txt');
        assertEqual(null, added.oldOid);
        assertEqual(null, added.oldMode);
        assertEqual('100644', added.newMode);
    });

    it('does nothing for each kind of change already at the base\'s version', async () => {
        const base = { ...KEEP, 'modified.txt': 'old\n', 'deleted.txt': 'gone\n', 'mode.sh': 'run\n' };
        const commit = { ...KEEP, 'modified.txt': 'new\n', 'added.txt': 'added\n', 'mode.sh': { content: 'run\n', mode: '100755' } };

        const result = await plan(commit, base, base);

        assertEqual('', describeChanges(result.changes));
        assertEqual('', describeConflicts(result.conflicts));
    });

    it('conflicts for each kind of change when the current version is neither', async () => {
        const base = { ...KEEP, 'modified.txt': 'old\n', 'deleted.txt': 'gone\n', 'mode.sh': 'run\n' };
        const commit = { ...KEEP, 'modified.txt': 'new\n', 'added.txt': 'added\n', 'mode.sh': { content: 'run\n', mode: '100755' } };
        const current = {
            ...KEEP,
            'modified.txt': 'later\n',
            'added.txt': 'later\n',
            'deleted.txt': 'later\n',
            'mode.sh': 'run later\n',
        };

        const result = await plan(commit, base, current);

        assertEqual('', describeChanges(result.changes));
        assertEqual('/added.txt,/deleted.txt,/mode.sh,/modified.txt', describeConflicts(result.conflicts));

        const conflict = result.conflicts.find((entry) => entry.path === '/added.txt');
        assertEqual(
            'baseMode,baseOid,commitMode,commitOid,currentMode,currentOid,path',
            Object.keys(conflict).sort().join(','),
        );
        assertEqual(null, conflict.baseOid);
        assertEqual(null, conflict.baseMode);
        assertEqual('100644', conflict.commitMode);
        assertEqual('100644', conflict.currentMode);

        const deletedLater = await plan(commit, base, { ...commit, 'modified.txt': null });
        assertEqual('/modified.txt', describeConflicts(deletedLater.conflicts));
        assertEqual(null, deletedLater.conflicts[0].currentOid);
        assertEqual(null, deletedLater.conflicts[0].currentMode);
    });

    it('conflicts on a mode-only difference from both versions', async () => {
        const result = await plan({ 'a.txt': 'new\n' }, { 'a.txt': 'old\n' }, { 'a.txt': { content: 'new\n', mode: '100755' } });

        assertEqual('/a.txt', describeConflicts(result.conflicts));
        assertEqual('100755', result.conflicts[0].currentMode);
    });

    it('conflicts where a path to write is a directory holding a file the reversal keeps', async () => {
        // C replaced the file a by a directory; a later commit added a/later.txt.
        const base = { ...KEEP, a: 'file\n' };
        const commit = { ...KEEP, 'a/x.txt': 'x\n' };

        const clean = await plan(commit, base, commit);
        assertEqual('/a added\n/a/x.txt deleted', describeChanges(clean.changes));
        assertEqual('', describeConflicts(clean.conflicts));

        const result = await plan(commit, base, { ...commit, 'a/later.txt': 'later\n' });
        assertEqual('/a', describeConflicts(result.conflicts));
        assertEqual(null, result.conflicts[0].currentOid);
        assertEqual(null, result.conflicts[0].currentMode);
        assertEqual(null, result.conflicts[0].commitOid);
        assertEqual('100644', result.conflicts[0].baseMode);
    });

    it('conflicts where a path to write is below a file the reversal keeps', async () => {
        // C deleted a/x.txt; a later commit added the file a.
        const base = { ...KEEP, 'a/x.txt': 'x\n' };
        const commit = { ...KEEP };

        const result = await plan(commit, base, { ...commit, a: 'later\n' });

        assertEqual('/a', describeConflicts(result.conflicts));
        assertEqual(null, result.conflicts[0].commitOid);
        assertEqual(null, result.conflicts[0].baseOid);
        assertEqual('100644', result.conflicts[0].currentMode);
    });

    it('writes a file under a directory the reversal turns back from a file', async () => {
        // C replaced the directory a by a file; reversing deletes a and writes a/x.txt.
        const base = { ...KEEP, 'a/x.txt': 'x\n' };
        const commit = { ...KEEP, a: 'file\n' };

        const result = await plan(commit, base, commit);

        assertEqual('/a deleted\n/a/x.txt added', describeChanges(result.changes));
        assertEqual('', describeConflicts(result.conflicts));
    });

    it('sorts changes and conflicts by the UTF-8 bytes of the path', async () => {
        const first = 'order/｡.txt';
        const second = 'order/\u{1F600}.txt';
        const commit = { [first]: 'one\n', [second]: 'two\n', 'z.txt': 'z\n' };

        const reversed = await plan(commit, {}, commit);
        assertEqual(`/${ first },/${ second },/z.txt`, reversed.changes.map((change) => change.path).join(','));

        const conflicting = await plan(commit, {}, { [first]: 'x\n', [second]: 'y\n', 'z.txt': 'zz\n' });
        assertEqual(`/${ first },/${ second },/z.txt`, describeConflicts(conflicting.conflicts));
    });

    it('plans nothing for an empty reversal', async () => {
        const result = await plan(KEEP, KEEP, { 'other.txt': 'other\n' });

        assertEqual('[]', JSON.stringify(result.changes));
        assertEqual('[]', JSON.stringify(result.conflicts));
    });

    it('reverses a root commit against the empty tree', async () => {
        const commit = { 'a.txt': 'a\n', 'dir/b.txt': 'b\n' };

        const result = await plan(commit, {}, { ...commit, 'later.txt': 'later\n' });

        assertEqual('/a.txt deleted\n/dir/b.txt deleted', describeChanges(result.changes));
        assertEqual('', describeConflicts(result.conflicts));
    });
});
