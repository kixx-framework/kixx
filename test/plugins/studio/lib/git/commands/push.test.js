import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';
import { cloneRepo } from '../../../../../../plugins/studio/lib/git/commands/clone.js';
import { fetchBranch } from '../../../../../../plugins/studio/lib/git/commands/fetch.js';
import { createRemoteBranch, pushBranch } from '../../../../../../plugins/studio/lib/git/commands/push.js';
import { commitEdits, writeCommit, writeTreeWithEdits } from '../../../../../../plugins/studio/lib/git/object/commit-builder.js';
import { readCommit } from '../../../../../../plugins/studio/lib/git/object/read.js';
import { createMemoryObjectStore, createMemoryRefStore } from '../../../../../../plugins/studio/lib/git/stores/memory-stores.js';
import { startGitServer } from '../../../helpers/git-server.js';
import {
    catFile,
    createBareRepo,
    fsckStrict,
    makeScratchDirectory,
    pushOtherWriterCommit,
    revParse,
    runGit,
} from '../../../helpers/git-fixtures.js';


const FIXED_DATE = '1700000000 +0000';
const AUTHOR = { name: 'Lean Core', email: 'core@example.com', timestamp: 1700000100, timezone: '+0000' };

const FIXTURE_FILES = {
    'a.txt': 'alpha\n',
    'b.txt': 'bravo\n',
    'old.txt': 'old\n',
    'src/nested/deep.txt': 'deep v1\n',
    'src/nested/other.txt': 'other\n',
    'docs/readme.md': '# Docs\n',
};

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

function assertGitError(code, reason, caught) {
    assert(caught, `expected a ${ code } error`);
    assertEqual('GitError', caught.name);
    assertEqual(code, caught.code);
    if (reason) {
        assertEqual(reason, caught.data.reason);
    }
}

function makeRepo() {
    return { objects: createMemoryObjectStore(), refs: createMemoryRefStore() };
}

// Wraps the real fetch to record request methods; `beforePost` runs just
// before each POST is sent (used to simulate a race after discovery).
function makeRecordingFetch(beforePost) {
    const methods = [];

    async function recordingFetch(url, init) {
        methods.push(init.method);
        if (init.method === 'POST' && beforePost) {
            await beforePost();
        }
        return await globalThis.fetch(url, init);
    }

    return { fetch: recordingFetch, methods };
}

async function git(gitDir, args) {
    const { stdout } = await runGit([ '--git-dir', gitDir, ...args ]);
    return toText(stdout).trim();
}


describe('git/commands/push', ({ before, after, it, describe }) => {
    let scratch;
    let server;
    let repoCount = 0;

    // Each test gets its own bare repository and a fresh depth-1 clone of it.
    async function setUp() {
        repoCount += 1;
        const name = `push-${ repoCount }`;
        const { gitDir, headOid } = await createBareRepo(scratch, name, { files: FIXTURE_FILES, date: FIXED_DATE });
        const url = `${ server.url }/${ name }.git`;
        const repo = makeRepo();
        await cloneRepo(repo, { url });
        return { gitDir, url, repo, cloneOid: headOid };
    }

    before(async () => {
        scratch = await makeScratchDirectory('push-');
        server = await startGitServer({ root: scratch });
    }, { timeout: 10000 });

    after(async () => {
        await server?.close();
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    it('pushes a local commit selected by tree diff', async () => {
        const { gitDir, url, repo, cloneOid } = await setUp();
        const { commitOid } = await commitEdits(repo, {
            branch: 'main',
            author: AUTHOR,
            message: 'Local edits',
            edits: [
                { path: 'added.txt', content: 'added\n' },
                { path: 'src/nested/deep.txt', content: 'deep v2\n' },
                { path: 'old.txt', isDelete: true },
                { path: 'newdir/sub/file.txt', content: 'new dir\n' },
            ],
        });

        const result = await pushBranch(repo, { url, branch: 'main' });

        assertEqual('refs/heads/main', result.ref);
        assertEqual(cloneOid, result.oldOid);
        assertEqual(commitOid, result.newOid);
        assertEqual(false, result.isUpToDate);

        assertEqual(commitOid, await revParse(gitDir, 'main'));
        assertEqual(commitOid, await repo.refs.read('refs/remotes/origin/main'));
        await fsckStrict(gitDir);

        const nameStatus = await git(gitDir, [ 'diff', '--name-status', cloneOid, commitOid ]);
        assertEqual('A\tadded.txt\nA\tnewdir/sub/file.txt\nD\told.txt\nM\tsrc/nested/deep.txt', nameStatus);
        assertEqual('deep v2\n', toText((await catFile(gitDir, `${ commitOid }:src/nested/deep.txt`)).data));
        assertEqual('new dir\n', toText((await catFile(gitDir, `${ commitOid }:newdir/sub/file.txt`)).data));

        // Only what the commit introduced: no full-tree resend.
        const introduced = (await git(gitDir, [ 'rev-list', '--objects', commitOid, '--not', cloneOid ])).split('\n');
        assertEqual(introduced.length, result.objectCount);
        // Commit, root, src, src/nested, newdir, newdir/sub, and three blobs.
        assertEqual(9, result.objectCount);
    }, { timeout: 10000 });

    it('pushes two local commits together with correct history', async () => {
        const { gitDir, url, repo, cloneOid } = await setUp();
        const first = await commitEdits(repo, { branch: 'main', author: AUTHOR, message: 'One', edits: [ { path: 'one.txt', content: '1\n' } ] });
        const second = await commitEdits(repo, { branch: 'main', author: AUTHOR, message: 'Two', edits: [ { path: 'src/two.txt', content: '2\n' } ] });

        const result = await pushBranch(repo, { url, branch: 'main' });

        assertEqual(second.commitOid, result.newOid);
        assertEqual([ second.commitOid, first.commitOid, cloneOid ].join('\n'), await git(gitDir, [ 'log', '--format=%H', '-3', 'main' ]));
        await fsckStrict(gitDir);
    }, { timeout: 10000 });

    it('returns isUpToDate without a POST when nothing is new', async () => {
        const { url, repo, cloneOid } = await setUp();
        const recording = makeRecordingFetch();

        const result = await pushBranch(repo, { url, branch: 'main', fetch: recording.fetch });

        assertEqual(true, result.isUpToDate);
        assertEqual(cloneOid, result.newOid);
        assertEqual(0, result.objectCount);
        assertEqual('GET', recording.methods.join(','));
    }, { timeout: 10000 });

    it('throws remote-moved without uploading when another writer pushed', async () => {
        const { gitDir, url, repo, cloneOid } = await setUp();
        await commitEdits(repo, { branch: 'main', author: AUTHOR, message: 'Ours', edits: [ { path: 'a.txt', content: 'ours\n' } ] });
        const otherTip = await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'theirs\n' }, date: FIXED_DATE });
        const recording = makeRecordingFetch();

        const caught = await catchAsyncError(() => pushBranch(repo, { url, branch: 'main', fetch: recording.fetch }));

        assertGitError('PushRejected', 'remote-moved', caught);
        assertEqual(cloneOid, caught.data.expected);
        assertEqual(otherTip, caught.data.actual);
        assertEqual('GET', recording.methods.join(','));
        assertEqual(otherTip, await revParse(gitDir, 'main'));
        assertEqual(cloneOid, await repo.refs.read('refs/remotes/origin/main'));
    }, { timeout: 10000 });

    it('throws rejected when the remote moves after discovery', async () => {
        const { gitDir, url, repo, cloneOid } = await setUp();
        await commitEdits(repo, { branch: 'main', author: AUTHOR, message: 'Ours', edits: [ { path: 'a.txt', content: 'ours\n' } ] });
        let otherTip = null;
        const recording = makeRecordingFetch(async () => {
            otherTip = await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'theirs\n' }, date: FIXED_DATE });
        });

        const caught = await catchAsyncError(() => pushBranch(repo, { url, branch: 'main', fetch: recording.fetch }));

        assertGitError('PushRejected', 'rejected', caught);
        // R8: receive-pack's wording for a stale old oid: git 2.54, then 2.43.
        assertMatches(/^(incorrect old value provided|failed to update ref)$/, caught.data.message);
        assertEqual(otherTip, await revParse(gitDir, 'main'));
        assertEqual(cloneOid, await repo.refs.read('refs/remotes/origin/main'));
    }, { timeout: 10000 });

    it('throws rejected with the hook message when pre-receive declines', async () => {
        const { gitDir, url, repo, cloneOid } = await setUp();
        const hookPath = path.join(gitDir, 'hooks', 'pre-receive');
        await fsp.mkdir(path.dirname(hookPath), { recursive: true });
        await fsp.writeFile(hookPath, '#!/bin/sh\necho "policy: pushes are frozen" >&2\nexit 1\n', { mode: 0o755 });
        await commitEdits(repo, { branch: 'main', author: AUTHOR, message: 'Ours', edits: [ { path: 'a.txt', content: 'ours\n' } ] });

        const caught = await catchAsyncError(() => pushBranch(repo, { url, branch: 'main' }));

        assertGitError('PushRejected', 'rejected', caught);
        assertEqual('pre-receive hook declined', caught.data.message);
        assertMatches('policy: pushes are frozen', caught.data.remoteMessage);
        assertMatches('policy: pushes are frozen', caught.message);
        assertEqual(cloneOid, await revParse(gitDir, 'main'));
        assertEqual(cloneOid, await repo.refs.read('refs/remotes/origin/main'));
    }, { timeout: 10000 });

    it('throws non-fast-forward when the chain reaches a shallow boundary first', async () => {
        const { gitDir, url, repo } = await setUp();
        await commitEdits(repo, { branch: 'main', author: AUTHOR, message: 'Ours', edits: [ { path: 'a.txt', content: 'ours\n' } ] });
        await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'theirs\n' }, date: FIXED_DATE });
        await fetchBranch(repo, { url, branch: 'main' });

        const caught = await catchAsyncError(() => pushBranch(repo, { url, branch: 'main' }));

        assertGitError('PushRejected', 'non-fast-forward', caught);
    }, { timeout: 10000 });

    it('throws Unsupported for a merge commit in the chain', async () => {
        const { url, repo, cloneOid } = await setUp();
        const side = await commitEdits(repo, { branch: 'main', author: AUTHOR, message: 'Side', edits: [ { path: 'side.txt', content: 's\n' } ] });
        const { tree } = await readCommit(repo.objects, side.commitOid);
        const merge = await writeCommit(repo.objects, { tree, parents: [ side.commitOid, cloneOid ], author: AUTHOR, message: 'Merge' });
        await repo.refs.update('refs/heads/main', merge, side.commitOid);

        const caught = await catchAsyncError(() => pushBranch(repo, { url, branch: 'main' }));

        assertGitError('Unsupported', 'non-linear-push', caught);
    }, { timeout: 10000 });

    it('throws NotFound without a remote-tracking ref', async () => {
        const repo = makeRepo();
        await repo.refs.update('refs/heads/main', 'a'.repeat(40), null);

        const caught = await catchAsyncError(() => pushBranch(repo, { url: `${ server.url }/none.git`, branch: 'main' }));

        assertGitError('NotFound', null, caught);
    });

    describe('createRemoteBranch', ({ it }) => {
        const CONFLICT_PREFIX = 'conflicts/w1/20260101T000000000Z-';

        // A local commit on the clone tip that no local branch points at, as
        // the sync layer's conflict commit is.
        async function writeLocalCommit(repo, cloneOid) {
            const parent = await readCommit(repo.objects, cloneOid);
            const tree = await writeTreeWithEdits(repo.objects, parent.tree, [
                { path: 'a.txt', content: 'alpha ours\n' },
                { path: 'bin/run.sh', content: '#!/bin/sh\n', mode: '100755' },
                { path: 'old.txt', isDelete: true },
            ]);
            return await writeCommit(repo.objects, { tree, parents: [ cloneOid ], author: AUTHOR, message: 'Local work\n' });
        }

        it('creates a new remote branch at a local commit without changing local refs', async () => {
            const { gitDir, url, repo, cloneOid } = await setUp();
            const localOid = await writeLocalCommit(repo, cloneOid);
            const refsBefore = JSON.stringify(await repo.refs.list(''));
            const branch = `${ CONFLICT_PREFIX }${ localOid.slice(0, 8) }`;

            const result = await createRemoteBranch(repo, { url, branch, oid: localOid, baseOid: cloneOid });

            assertEqual(`refs/heads/${ branch }`, result.ref);
            assertEqual(localOid, result.oid);
            assertEqual(localOid, await revParse(gitDir, `refs/heads/${ branch }`));
            assertEqual(cloneOid, await revParse(gitDir, `refs/heads/${ branch }^`));
            assertEqual(cloneOid, await revParse(gitDir, 'main'));
            await fsckStrict(gitDir);

            const introduced = (await git(gitDir, [ 'rev-list', '--objects', localOid, '--not', cloneOid ])).split('\n');
            assertEqual(introduced.length, result.objectCount);
            assertMatches(/^100755 blob [0-9a-f]{40}\tbin\/run\.sh$/m, await git(gitDir, [ 'ls-tree', '-r', localOid ]));

            assertEqual(refsBefore, JSON.stringify(await repo.refs.list('')));
        }, { timeout: 10000 });

        it('throws remote-moved with expected null, from discovery alone, when the branch exists', async () => {
            const { gitDir, url, repo, cloneOid } = await setUp();
            const localOid = await writeLocalCommit(repo, cloneOid);
            const branch = `${ CONFLICT_PREFIX }${ localOid.slice(0, 8) }`;
            await runGit([ '--git-dir', gitDir, 'update-ref', `refs/heads/${ branch }`, cloneOid ]);
            const recording = makeRecordingFetch();

            const caught = await catchAsyncError(() => createRemoteBranch(repo, {
                url,
                branch,
                oid: localOid,
                baseOid: cloneOid,
                fetch: recording.fetch,
            }));

            assertGitError('PushRejected', 'remote-moved', caught);
            assertEqual(null, caught.data.expected);
            assertEqual(cloneOid, caught.data.actual);
            assertEqual('GET', recording.methods.join(','));
            assertEqual(cloneOid, await revParse(gitDir, `refs/heads/${ branch }`));
        }, { timeout: 10000 });

        it('throws rejected when another writer creates the branch after discovery', async () => {
            const { gitDir, url, repo, cloneOid } = await setUp();
            const localOid = await writeLocalCommit(repo, cloneOid);
            const branch = `${ CONFLICT_PREFIX }${ localOid.slice(0, 8) }`;
            const recording = makeRecordingFetch(async () => {
                await runGit([ '--git-dir', gitDir, 'update-ref', `refs/heads/${ branch }`, cloneOid ]);
            });

            const caught = await catchAsyncError(() => createRemoteBranch(repo, {
                url,
                branch,
                oid: localOid,
                baseOid: cloneOid,
                fetch: recording.fetch,
            }));

            assertGitError('PushRejected', 'rejected', caught);
            assertEqual(cloneOid, await revParse(gitDir, `refs/heads/${ branch }`));
        }, { timeout: 10000 });

        it('throws InvalidArgument for a malformed oid or branch', async () => {
            const { url, repo, cloneOid } = await setUp();

            const badOid = await catchAsyncError(() => createRemoteBranch(repo, { url, branch: 'x', oid: 'nope', baseOid: cloneOid }));
            assertGitError('InvalidArgument', 'invalid-oid', badOid);

            const badBranch = await catchAsyncError(() => createRemoteBranch(repo, { url, branch: 'a..b', oid: cloneOid, baseOid: cloneOid }));
            assertGitError('InvalidArgument', null, badBranch);
        }, { timeout: 10000 });
    });
});
