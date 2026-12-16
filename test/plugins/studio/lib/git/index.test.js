import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import * as git from '../../../../../plugins/studio/lib/git/index.js';
import { startGitServer } from '../../helpers/git-server.js';
import {
    catFile,
    createBareRepo,
    fsckStrict,
    makeScratchDirectory,
    pushOtherWriterCommit,
    revParse,
    runGit,
} from '../../helpers/git-fixtures.js';


const FIXED_DATE = '1700000000 +0000';
const AUTHOR = { name: 'Lean Core', email: 'core@example.com', timestamp: 1700000100, timezone: '+0000' };

const EXPECTED_EXPORTS = [
    'EMPTY_TREE_OID',
    'GitError',
    'MODES',
    'cloneRepo',
    'collectLiveObjects',
    'commitEdits',
    'createMemoryObjectStore',
    'createMemoryRefStore',
    'createSqliteObjectStore',
    'createSqliteRefStore',
    'diffTrees',
    'fetchBranch',
    'fetchCommit',
    'pruneShallowRecord',
    'pruneSqliteObjects',
    'pushBranch',
    'pushInitialCommit',
    'readCommit',
    'readSqliteObjectInfo',
    'readTree',
    'resolveRef',
    'writeCommit',
    'writeTreeWithEdits',
];

function toText(bytes) {
    return Buffer.from(bytes).toString('utf8');
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

// The replay step a future sync layer would own: turn the local changes
// (R0 -> L) into path edits and rebuild them on the new remote tip R.
async function replayOnto(repo, { baseOid, localOid, remoteOid }) {
    const base = await git.readCommit(repo.objects, baseOid);
    const local = await git.readCommit(repo.objects, localOid);
    const remote = await git.readCommit(repo.objects, remoteOid);

    const changes = await git.diffTrees(repo.objects, base.tree, local.tree);
    const edits = [];
    for (const change of changes) {
        if (change.status === 'deleted') {
            edits.push({ path: change.path, isDelete: true });
        } else {
            const { data } = await repo.objects.read(change.newOid);
            edits.push({ path: change.path, content: data });
        }
    }

    const tree = await git.writeTreeWithEdits(repo.objects, remote.tree, edits);
    return await git.writeCommit(repo.objects, {
        tree,
        parents: [ remoteOid ],
        author: local.author,
        committer: AUTHOR,
        message: local.message,
    });
}


describe('git (public entry point)', ({ before, after, it }) => {
    let scratch;
    let server;

    before(async () => {
        scratch = await makeScratchDirectory('git-index-');
        server = await startGitServer({ root: scratch });
    }, { timeout: 10000 });

    after(async () => {
        await server?.close();
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    it('exports exactly the documented API', () => {
        assertEqual(EXPECTED_EXPORTS.join(','), Object.keys(git).sort().join(','));
    });

    it('recovers from a rejected push by fetching and replaying local edits', async () => {
        const { gitDir } = await createBareRepo(scratch, 'recovery', {
            files: { 'a.txt': 'a v1\n', 'b.txt': 'b v1\n', 'dir/c.txt': 'c v1\n' },
            date: FIXED_DATE,
        });
        const url = `${ server.url }/recovery.git`;
        const repo = { objects: git.createMemoryObjectStore(), refs: git.createMemoryRefStore() };

        // 1-2. Clone, then commit local edits.
        const { oid: baseOid } = await git.cloneRepo(repo, { url });
        const { commitOid: localOid } = await git.commitEdits(repo, {
            branch: 'main',
            author: AUTHOR,
            message: 'Local edits\n',
            edits: [
                { path: 'a.txt', content: 'a ours\n' },
                { path: 'new.txt', content: 'new\n' },
                { path: 'dir/c.txt', isDelete: true },
            ],
        });

        // 3-4. Another writer wins the race; our push is rejected.
        const otherTip = await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'b theirs\n' }, date: FIXED_DATE });
        const rejected = await catchAsyncError(() => git.pushBranch(repo, { url, branch: 'main' }));

        assert(rejected, 'expected the push to be rejected');
        assertEqual('GitError', rejected.name);
        assertEqual('PushRejected', rejected.code);
        assertEqual('remote-moved', rejected.data.reason);
        assertEqual(otherTip, rejected.data.actual);

        // 5. Fetch the new remote tip.
        const fetched = await git.fetchBranch(repo, { url, branch: 'main' });
        assertEqual(baseOid, fetched.oldOid);
        assertEqual(otherTip, fetched.newOid);

        // 6. Rebuild our edits on the new tip and move the branch with CAS.
        const replayedOid = await replayOnto(repo, { baseOid, localOid, remoteOid: otherTip });
        assertEqual(true, await repo.refs.update('refs/heads/main', replayedOid, localOid));
        assertEqual(replayedOid, await git.resolveRef(repo.refs, 'HEAD'));

        // 7. The retry lands on top of the other writer's commit.
        const pushed = await git.pushBranch(repo, { url, branch: 'main' });
        assertEqual(otherTip, pushed.oldOid);
        assertEqual(replayedOid, pushed.newOid);
        assertEqual(replayedOid, await revParse(gitDir, 'main'));
        await fsckStrict(gitDir);

        const { stdout } = await runGit([ '--git-dir', gitDir, 'ls-tree', '-r', '--name-only', 'main' ]);
        assertEqual('a.txt\nb.txt\nnew.txt', toText(stdout).trim());
        assertEqual('a ours\n', toText((await catFile(gitDir, 'main:a.txt')).data));
        assertEqual('b theirs\n', toText((await catFile(gitDir, 'main:b.txt')).data));
        assertEqual('new\n', toText((await catFile(gitDir, 'main:new.txt')).data));
        assertEqual(otherTip, await revParse(gitDir, 'main^'));
    }, { timeout: 20000 });
});
