import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';
import { cloneRepo } from '../../../../../../plugins/studio/lib/git/commands/clone.js';
import { fetchBranch } from '../../../../../../plugins/studio/lib/git/commands/fetch.js';
import { pushBranch, pushInitialCommit } from '../../../../../../plugins/studio/lib/git/commands/push.js';
import { commitEdits, writeCommit, writeTreeWithEdits } from '../../../../../../plugins/studio/lib/git/object/commit-builder.js';
import { EMPTY_TREE_OID } from '../../../../../../plugins/studio/lib/git/object/object.js';
import { concatBytes } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';
import { FLUSH_PKT, encodePktLine } from '../../../../../../plugins/studio/lib/git/protocol/pkt-line.js';
import { readCommit } from '../../../../../../plugins/studio/lib/git/object/read.js';
import { createMemoryObjectStore, createMemoryRefStore } from '../../../../../../plugins/studio/lib/git/stores/memory-stores.js';
import { startGitServer } from '../../../helpers/git-server.js';
import {
    catFile,
    createBareRepo,
    createEmptyBareRepo,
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

// Builds a parentless commit from `edits` and points refs/heads/main at it.
async function commitRoot(repo, edits) {
    const tree = await writeTreeWithEdits(repo.objects, null, edits);
    const oid = await writeCommit(repo.objects, { tree, parents: [], author: AUTHOR, message: 'Initial commit' });
    await repo.refs.update('refs/heads/main', oid, null);
    return { oid, tree };
}

// A receive-pack response: report-status lines in side-band channel 1.
function receivePackResponse(statusLines) {
    const report = concatBytes([ ...statusLines.map((line) => encodePktLine(`${ line }\n`)), FLUSH_PKT ]);
    const band = encodePktLine(concatBytes([ new Uint8Array([ 1 ]), report ]));

    return new Response(concatBytes([ band, FLUSH_PKT ]), {
        status: 200,
        headers: { 'Content-Type': 'application/x-git-receive-pack-result' },
    });
}

// Wraps the real fetch to record each request's method and body; `onPost`
// may answer a POST instead of forwarding it.
function makeBodyRecordingFetch(onPost) {
    const requests = [];

    async function recordingFetch(url, init) {
        requests.push({ method: init.method, body: init.body ?? null });
        if (init.method === 'POST' && onPost) {
            return onPost();
        }
        return await globalThis.fetch(url, init);
    }

    return { fetch: recordingFetch, requests };
}

async function git(gitDir, args) {
    const { stdout } = await runGit([ '--git-dir', gitDir, ...args ]);
    return toText(stdout).trim();
}


describe('git/commands/push', ({ before, after, it }) => {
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

});


describe('git/commands/push pushInitialCommit', ({ before, after, it }) => {
    let scratch;
    let server;
    let repoCount = 0;

    async function setUpEmpty() {
        repoCount += 1;
        const name = `initial-${ repoCount }`;
        const { gitDir } = await createEmptyBareRepo(scratch, name);
        return { gitDir, url: `${ server.url }/${ name }.git`, repo: makeRepo() };
    }

    before(async () => {
        scratch = await makeScratchDirectory('push-initial-');
        server = await startGitServer({ root: scratch });
    }, { timeout: 10000 });

    after(async () => {
        await server?.close();
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    it('creates the branch on an empty remote from a root commit', async () => {
        const { gitDir, url, repo } = await setUpEmpty();
        const { oid } = await commitRoot(repo, [
            { path: 'readme.md', content: '# Hello\n' },
            { path: 'bin/run.sh', content: '#!/bin/sh\n', mode: '100755' },
            { path: 'src/nested/deep.txt', content: 'deep\n' },
        ]);
        const recording = makeBodyRecordingFetch();

        const result = await pushInitialCommit(repo, { url, branch: 'main', fetch: recording.fetch });

        assertEqual('refs/heads/main', result.ref);
        assertEqual(oid, result.newOid);
        // Commit, root, bin, src, src/nested, and three blobs.
        assertEqual(8, result.objectCount);
        assertEqual(oid, await revParse(gitDir, 'main'));
        assertEqual('1', await git(gitDir, [ 'rev-list', '--count', 'main' ]));
        assertEqual(oid, await repo.refs.read('refs/remotes/origin/main'));
        await fsckStrict(gitDir);

        assertEqual('100755', (await git(gitDir, [ 'ls-tree', 'main', 'bin/run.sh' ])).split(' ')[0]);
        assertEqual('deep\n', toText((await catFile(gitDir, `${ oid }:src/nested/deep.txt`)).data));

        // The first command line creates the ref: a 40-zero old oid.
        assertEqual('GET,POST', recording.requests.map(({ method }) => method).join(','));
        const command = toText(recording.requests[1].body.subarray(4, 4 + 40 + 1 + 40 + 1 + 15));
        assertEqual(`${ '0'.repeat(40) } ${ oid } refs/heads/main`, command);
    }, { timeout: 10000 });

    it('creates the branch from a commit whose tree is the empty tree', async () => {
        const { gitDir, url, repo } = await setUpEmpty();
        const { oid, tree } = await commitRoot(repo, []);
        assertEqual(EMPTY_TREE_OID, tree);

        const result = await pushInitialCommit(repo, { url, branch: 'main' });

        assertEqual(2, result.objectCount);
        assertEqual(oid, await revParse(gitDir, 'main'));
        assertEqual(EMPTY_TREE_OID, await revParse(gitDir, 'main^{tree}'));
        await fsckStrict(gitDir);
    }, { timeout: 10000 });

    it('lets pushBranch push a child commit afterward', async () => {
        const { gitDir, url, repo } = await setUpEmpty();
        const root = await commitRoot(repo, [ { path: 'a.txt', content: 'a\n' } ]);
        await pushInitialCommit(repo, { url, branch: 'main' });
        const child = await commitEdits(repo, { branch: 'main', author: AUTHOR, message: 'Two', edits: [ { path: 'b.txt', content: 'b\n' } ] });

        await pushBranch(repo, { url, branch: 'main' });

        assertEqual([ child.commitOid, root.oid ].join('\n'), await git(gitDir, [ 'log', '--format=%H', 'main' ]));
        await fsckStrict(gitDir);
    }, { timeout: 10000 });

    it('throws remote-not-empty without uploading when another branch exists', async () => {
        repoCount += 1;
        const name = `initial-${ repoCount }`;
        const { gitDir, headOid } = await createBareRepo(scratch, name, { branch: 'other', files: { 'x.txt': 'x\n' }, date: FIXED_DATE });
        const url = `${ server.url }/${ name }.git`;
        const repo = makeRepo();
        await commitRoot(repo, [ { path: 'a.txt', content: 'a\n' } ]);
        const recording = makeBodyRecordingFetch();

        const caught = await catchAsyncError(() => pushInitialCommit(repo, { url, branch: 'main', fetch: recording.fetch }));

        assertGitError('PushRejected', 'remote-not-empty', caught);
        assertEqual(url, caught.data.url);
        assertEqual('refs/heads/main', caught.data.ref);
        assertEqual(null, caught.data.actual);
        assertEqual('GET', recording.requests.map(({ method }) => method).join(','));
        assertEqual(null, await repo.refs.read('refs/remotes/origin/main'));
        assertEqual(headOid, await revParse(gitDir, 'other'));
    }, { timeout: 10000 });

    it('throws remote-not-empty with the tip when our branch exists', async () => {
        repoCount += 1;
        const name = `initial-${ repoCount }`;
        const { headOid } = await createBareRepo(scratch, name, { files: { 'x.txt': 'x\n' }, date: FIXED_DATE });
        const repo = makeRepo();
        await commitRoot(repo, [ { path: 'a.txt', content: 'a\n' } ]);

        const caught = await catchAsyncError(() => pushInitialCommit(repo, { url: `${ server.url }/${ name }.git`, branch: 'main' }));

        assertGitError('PushRejected', 'remote-not-empty', caught);
        assertEqual(headOid, caught.data.actual);
        assertEqual(null, await repo.refs.read('refs/remotes/origin/main'));
    }, { timeout: 10000 });

    it('throws invalid-parents for a commit with a parent, sending nothing', async () => {
        const { url, repo } = await setUpEmpty();
        const root = await commitRoot(repo, [ { path: 'a.txt', content: 'a\n' } ]);
        const child = await writeCommit(repo.objects, { tree: root.tree, parents: [ root.oid ], author: AUTHOR, message: 'Child' });
        await repo.refs.update('refs/heads/main', child, root.oid);
        const recording = makeBodyRecordingFetch();

        const caught = await catchAsyncError(() => pushInitialCommit(repo, { url, branch: 'main', fetch: recording.fetch }));

        assertGitError('InvalidArgument', 'invalid-parents', caught);
        assertEqual(child, caught.data.oid);
        assertEqual(0, recording.requests.length);
    });

    it('throws NotFound without a local branch', async () => {
        const { url, repo } = await setUpEmpty();

        const caught = await catchAsyncError(() => pushInitialCommit(repo, { url, branch: 'main' }));

        assertGitError('NotFound', null, caught);
        assertEqual('refs/heads/main', caught.data.ref);
    });

    it('throws rejected when the server refuses the update', async () => {
        const { gitDir, url, repo } = await setUpEmpty();
        await commitRoot(repo, [ { path: 'a.txt', content: 'a\n' } ]);
        const recording = makeBodyRecordingFetch(() => receivePackResponse([ 'unpack ok', 'ng refs/heads/main failed to update ref' ]));

        const caught = await catchAsyncError(() => pushInitialCommit(repo, { url, branch: 'main', fetch: recording.fetch }));

        assertGitError('PushRejected', 'rejected', caught);
        assertEqual('failed to update ref', caught.data.message);
        assertEqual(null, await repo.refs.read('refs/remotes/origin/main'));
        assertEqual('', await git(gitDir, [ 'for-each-ref' ]));
    }, { timeout: 10000 });

});
