import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { collectLiveObjects, extendLiveObjects, pruneShallowRecord } from '../../../../../../plugins/studio/lib/git/commands/prune.js';
import { cloneRepo } from '../../../../../../plugins/studio/lib/git/commands/clone.js';
import { fetchBranch } from '../../../../../../plugins/studio/lib/git/commands/fetch.js';
import { writeCommit, writeTreeWithEdits } from '../../../../../../plugins/studio/lib/git/object/commit-builder.js';
import { readCommit, readTree } from '../../../../../../plugins/studio/lib/git/object/read.js';
import { readShallowOids } from '../../../../../../plugins/studio/lib/git/refs.js';
import { createMemoryObjectStore } from '../../../../../../plugins/studio/lib/git/stores/memory-stores.js';
import { createSqliteObjectStore, createSqliteRefStore } from '../../../../../../plugins/studio/lib/git/stores/sqlite-stores.js';
import { startGitServer } from '../../../helpers/git-server.js';
import { createFakeDurableObjectStorage } from '../../../../../fakes/durable-object-storage.js';
import {
    createBareRepo,
    makeScratchDirectory,
    pushOtherWriterCommit,
    revParse,
    runGit,
} from '../../../helpers/git-fixtures.js';


const FIXED_DATE = '1700000000 +0000';

const FILES = {
    'README.md': '# Prune\n',
    'src/a.js': 'a\n',
    'src/lib/b.js': 'b\n',
    'src/lib/c.js': 'b\n',
    'empty.txt': '',
};

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function makeRepo() {
    const storage = createFakeDurableObjectStorage();
    return { storage, objects: createSqliteObjectStore(storage), refs: createSqliteRefStore(storage) };
}

const AUTHOR = { name: 'Test', email: 'test@example.com', timestamp: 1700000000 };

// Writes a commit with the given files on a fresh tree; parents are not
// needed by the live-set walk.
async function writeFilesCommit(objects, files, message) {
    const edits = Object.entries(files).map(([ path, content ]) => ({ path, content }));
    const tree = await writeTreeWithEdits(objects, null, edits);
    return await writeCommit(objects, { tree, author: AUTHOR, message });
}

function deleteStoredObject(storage, oid) {
    storage.sql.exec('DELETE FROM git_objects WHERE oid = ?', oid);
    storage.sql.exec('DELETE FROM git_object_chunks WHERE oid = ?', oid);
}

// Wraps a store so tests can count reads per oid.
function countReads(objects) {
    const reads = [];
    const counted = {
        has: (oid) => objects.has(oid),
        read: (oid) => {
            reads.push(oid);
            return objects.read(oid);
        },
    };
    return { objects: counted, reads };
}

async function listReachableObjects(gitDir, rev) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'rev-list', '--objects', '--no-walk', rev ]);
    const lines = Buffer.from(stdout).toString('utf8').trim().split('\n');
    return lines.map((line) => line.split(' ')[0]);
}


describe('git/commands/prune', ({ before, after, describe }) => {
    let scratch;
    let server;

    before(async () => {
        scratch = await makeScratchDirectory('git-prune-');
        server = await startGitServer({ root: scratch });
    }, { timeout: 10000 });

    after(async () => {
        await server?.close();
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    describe('collectLiveObjects', ({ it }) => {
        it('collects the commit and its whole tree, as git rev-list --objects --no-walk does', async () => {
            const { gitDir } = await createBareRepo(scratch, 'live', { files: FILES, date: FIXED_DATE });
            const repo = makeRepo();
            const { oid } = await cloneRepo(repo, { url: `${ server.url }/live.git` });

            const live = await collectLiveObjects(repo.objects, [ oid ]);
            const expected = await listReachableObjects(gitDir, oid);

            assertEqual(expected.slice().sort().join(','), [ ...live ].sort().join(','));
        }, { timeout: 10000 });

        it('unions several commits without following parents', async () => {
            const { gitDir, headOid } = await createBareRepo(scratch, 'live-two', { files: FILES, date: FIXED_DATE });
            const url = `${ server.url }/live-two.git`;
            const repo = makeRepo();
            await cloneRepo(repo, { url });

            const tip = await pushOtherWriterCommit(gitDir, { files: { 'src/a.js': 'a2\n' }, date: FIXED_DATE });
            const tipTwo = await pushOtherWriterCommit(gitDir, { files: { 'new.txt': 'new\n' }, date: FIXED_DATE });
            await fetchBranch(repo, { url, branch: 'main', depth: null });

            const live = await collectLiveObjects(repo.objects, [ headOid, tipTwo ]);
            const expected = new Set([
                ...await listReachableObjects(gitDir, headOid),
                ...await listReachableObjects(gitDir, tipTwo),
            ]);

            assertEqual([ ...expected ].sort().join(','), [ ...live ].sort().join(','));
            assertEqual(false, live.has(tip));
        }, { timeout: 10000 });

        it('throws NotFound naming a missing blob', async () => {
            const { gitDir } = await createBareRepo(scratch, 'live-missing', { files: FILES, date: FIXED_DATE });
            const repo = makeRepo();
            const { oid } = await cloneRepo(repo, { url: `${ server.url }/live-missing.git` });
            const blobOid = await revParse(gitDir, 'main:src/lib/b.js');

            repo.storage.sql.exec('DELETE FROM git_objects WHERE oid = ?', blobOid);
            const caught = await catchAsyncError(() => collectLiveObjects(repo.objects, [ oid ]));

            assert(caught, 'expected a NotFound error');
            assertEqual('GitError', caught.name);
            assertEqual('NotFound', caught.code);
            assertEqual(blobOid, caught.data.oid);
        }, { timeout: 10000 });

        it('throws NotFound for a missing commit', async () => {
            const repo = makeRepo();
            const missing = 'ab'.repeat(20);

            const caught = await catchAsyncError(() => collectLiveObjects(repo.objects, [ missing ]));

            assert(caught, 'expected a NotFound error');
            assertEqual('NotFound', caught.code);
            assertEqual(missing, caught.data.oid);
        });
    });

    describe('extendLiveObjects', ({ it }) => {
        it('adds a complete commit and its whole tree, as git rev-list --objects --no-walk does', async () => {
            const { gitDir, headOid } = await createBareRepo(scratch, 'extend', { files: FILES, date: FIXED_DATE });
            const url = `${ server.url }/extend.git`;
            const repo = makeRepo();
            await cloneRepo(repo, { url });

            await pushOtherWriterCommit(gitDir, { files: { 'src/a.js': 'a2\n' }, date: FIXED_DATE });
            const tip = await pushOtherWriterCommit(gitDir, { files: { 'new.txt': 'new\n' }, date: FIXED_DATE });
            await fetchBranch(repo, { url, branch: 'main', depth: null });

            const live = await collectLiveObjects(repo.objects, [ tip ]);
            const result = await extendLiveObjects(repo.objects, live, [ headOid ]);
            const expected = new Set([
                ...await listReachableObjects(gitDir, tip),
                ...await listReachableObjects(gitDir, headOid),
            ]);

            assertEqual(headOid, result.kept.join(','));
            assertEqual(0, result.skipped.length);
            assertEqual([ ...expected ].sort().join(','), [ ...live ].sort().join(','));
        }, { timeout: 10000 });

        it('skips missing oids, non-commits and partially stored trees, leaving live unchanged', async () => {
            const repo = makeRepo();
            const root = await writeFilesCommit(repo.objects, { 'README.md': 'root\n', 'src/a.js': 'a\n' }, 'Root');
            const missingBlob = await writeFilesCommit(repo.objects, { 'README.md': 'root\n', 'blob.txt': 'only here\n' }, 'Blob');
            const missingTree = await writeFilesCommit(repo.objects, { 'README.md': 'root\n', 'deep/dir/x.txt': 'x\n' }, 'Tree');

            const rootCommit = await readCommit(repo.objects, root);
            const blobOid = (await readTree(repo.objects, rootCommit.tree)).find((entry) => entry.name === 'README.md').oid;
            const uniqueBlob = (await readTree(repo.objects, (await readCommit(repo.objects, missingBlob)).tree))
                .find((entry) => entry.name === 'blob.txt').oid;
            const deepTree = (await readTree(repo.objects, (await readCommit(repo.objects, missingTree)).tree))
                .find((entry) => entry.name === 'deep').oid;
            const dirTree = (await readTree(repo.objects, deepTree)).find((entry) => entry.name === 'dir').oid;

            deleteStoredObject(repo.storage, uniqueBlob);
            deleteStoredObject(repo.storage, dirTree);

            const live = await collectLiveObjects(repo.objects, [ root ]);
            const before = [ ...live ].sort().join(',');
            const neverStored = 'ab'.repeat(20);
            const candidates = [ neverStored, blobOid, rootCommit.tree, missingBlob, missingTree ];

            const result = await extendLiveObjects(repo.objects, live, candidates);

            assertEqual(0, result.kept.length);
            assertEqual(candidates.join(','), result.skipped.join(','));
            assertEqual(before, [ ...live ].sort().join(','));
        });

        it('lists each oid once, in first-seen order', async () => {
            const repo = makeRepo();
            const first = await writeFilesCommit(repo.objects, { 'a.txt': 'first\n' }, 'First');
            const second = await writeFilesCommit(repo.objects, { 'a.txt': 'second\n' }, 'Second');
            const missingOne = '11'.repeat(20);
            const missingTwo = '22'.repeat(20);
            const live = new Set();

            const result = await extendLiveObjects(repo.objects, live, [
                second, missingTwo, first, second, missingOne, missingTwo, first,
            ]);

            assertEqual([ second, first ].join(','), result.kept.join(','));
            assertEqual([ missingTwo, missingOne ].join(','), result.skipped.join(','));
            assert(live.has(first) && live.has(second));
        });

        it('keeps a commit already in live without reading its tree', async () => {
            const repo = makeRepo();
            const commitOid = await writeFilesCommit(repo.objects, { 'src/a.js': 'a\n', 'b.txt': 'b\n' }, 'Root');
            const live = await collectLiveObjects(repo.objects, [ commitOid ]);
            const before = [ ...live ].sort().join(',');
            const { objects, reads } = countReads(repo.objects);

            const result = await extendLiveObjects(objects, live, [ commitOid ]);

            assertEqual(commitOid, result.kept.join(','));
            assertEqual(commitOid, reads.join(','));
            assertEqual(before, [ ...live ].sort().join(','));
        });

        it('reads each distinct tree once across commits that share subtrees', async () => {
            const repo = makeRepo();
            const shared = { 'lib/x/one.js': '1\n', 'lib/x/two.js': '2\n', 'lib/y/three.js': '3\n' };
            const commits = [];
            for (const version of [ 'v1', 'v2', 'v3' ]) {
                commits.push(await writeFilesCommit(repo.objects, { ...shared, 'README.md': `${ version }\n` }, version));
            }
            const { objects, reads } = countReads(repo.objects);

            const result = await extendLiveObjects(objects, new Set(), commits);

            const treeReads = [];
            for (const oid of reads) {
                if ((await repo.objects.read(oid)).type === 'tree') {
                    treeReads.push(oid);
                }
            }

            // Three root trees, plus lib, lib/x and lib/y once each.
            assertEqual(commits.join(','), result.kept.join(','));
            assertEqual(6, treeReads.length);
            assertEqual(6, new Set(treeReads).size);
        });

        it('reads each distinct tree once when commits share complete and partially stored subtrees', async () => {
            const repo = makeRepo();
            const shared = { 'lib/x/one.js': '1\n', 'lib/x/two.js': '2\n' };
            const broken = { 'zz-broken/gone.txt': 'gone\n', 'zz-broken/ok.txt': 'ok\n' };

            // lib sorts before zz-broken, so the first walk proves lib
            // complete before it finds the missing blob.
            const skippedCommits = [];
            for (const version of [ 'v1', 'v2', 'v3' ]) {
                skippedCommits.push(await writeFilesCommit(repo.objects, { ...shared, ...broken, 'README.md': `${ version }\n` }, version));
            }
            const keptCommit = await writeFilesCommit(repo.objects, { ...shared, 'README.md': 'v4\n' }, 'v4');

            const firstTree = (await readCommit(repo.objects, skippedCommits[0])).tree;
            const brokenTree = (await readTree(repo.objects, firstTree)).find((entry) => entry.name === 'zz-broken').oid;
            const goneBlob = (await readTree(repo.objects, brokenTree)).find((entry) => entry.name === 'gone.txt').oid;
            deleteStoredObject(repo.storage, goneBlob);

            const live = new Set();
            const { objects, reads } = countReads(repo.objects);

            const result = await extendLiveObjects(objects, live, [ ...skippedCommits, keptCommit ]);

            const treeReads = [];
            for (const oid of reads) {
                if ((await repo.objects.read(oid))?.type === 'tree') {
                    treeReads.push(oid);
                }
            }

            // Four root trees, plus lib, lib/x and zz-broken once each.
            assertEqual(keptCommit, result.kept.join(','));
            assertEqual(skippedCommits.join(','), result.skipped.join(','));
            assertEqual(7, treeReads.length);
            assertEqual(7, new Set(treeReads).size);

            const expected = await collectLiveObjects(repo.objects, [ keptCommit ]);
            assertEqual([ ...expected ].sort().join(','), [ ...live ].sort().join(','));
        });

        it('returns the parents of kept commits only', async () => {
            const repo = makeRepo();
            const first = await writeFilesCommit(repo.objects, { 'a.txt': 'first\n' }, 'First');
            const tree = (await readCommit(repo.objects, first)).tree;
            const second = await writeCommit(repo.objects, { tree, parents: [ first ], author: AUTHOR, message: 'Second' });
            const missing = '33'.repeat(20);

            const result = await extendLiveObjects(repo.objects, new Set(), [ second, missing, first ]);

            assertEqual([ second, first ].join(','), [ ...result.parents.keys() ].join(','));
            assertEqual(first, result.parents.get(second).join(','));
            assertEqual(0, result.parents.get(first).length);
        });

        it('propagates ParseError invalid-tree for a malformed tree on the walk', async () => {
            const objects = createMemoryObjectStore();
            const tree = await objects.write('tree', new TextEncoder().encode('not a tree'));
            const commitOid = await writeCommit(objects, { tree, author: AUTHOR, message: 'Broken' });

            const caught = await catchAsyncError(() => extendLiveObjects(objects, new Set(), [ commitOid ]));

            assert(caught, 'expected a ParseError');
            assertEqual('GitError', caught.name);
            assertEqual('ParseError', caught.code);
            assertEqual('invalid-tree', caught.data.reason);
        });
    });

    describe('pruneShallowRecord', ({ it }) => {
        it('leaves exactly the tip after a clone and two depth-null fetches, and fetches stay incremental', async () => {
            const { gitDir, headOid } = await createBareRepo(scratch, 'shallow', { files: FILES, date: FIXED_DATE });
            const url = `${ server.url }/shallow.git`;
            const repo = makeRepo();
            await cloneRepo(repo, { url });

            await pushOtherWriterCommit(gitDir, { files: { 'src/a.js': 'a2\n' }, date: FIXED_DATE });
            await fetchBranch(repo, { url, branch: 'main', depth: null });
            const tip = await pushOtherWriterCommit(gitDir, { files: { 'src/a.js': 'a3\n' }, date: FIXED_DATE });
            await fetchBranch(repo, { url, branch: 'main', depth: null });

            assertEqual(headOid, (await readShallowOids(repo.refs)).join(','));

            const result = await pruneShallowRecord(repo, [ tip ]);

            assertEqual(tip, result.added.join(','));
            assertEqual(headOid, result.removed.join(','));
            assertEqual(tip, (await readShallowOids(repo.refs)).join(','));

            // Still incremental with only the tip recorded: the commit, the
            // root tree, the src tree and the new src/a.js blob.
            const next = await pushOtherWriterCommit(gitDir, { files: { 'src/a.js': 'a4\n' }, date: FIXED_DATE });
            const fetched = await fetchBranch(repo, { url, branch: 'main', depth: null });

            assertEqual(next, fetched.newOid);
            assertEqual(4, fetched.objectCount);
        }, { timeout: 15000 });

        it('uses options.parents instead of reading those commits', async () => {
            const repo = makeRepo();
            const first = await writeFilesCommit(repo.objects, { 'a.txt': 'first\n' }, 'First');
            const second = await writeFilesCommit(repo.objects, { 'a.txt': 'second\n' }, 'Second');
            const { objects, reads } = countReads(repo.objects);

            // The map says second has a parent that is not kept, which its
            // stored commit does not; only the map can make it a boundary.
            const parents = new Map([ [ second, [ 'cd'.repeat(20) ] ] ]);
            const result = await pruneShallowRecord({ objects, refs: repo.refs }, [ second, first ], { parents });

            assertEqual(first, reads.join(','));
            assertEqual(second, result.added.join(','));
        });

        it('throws TypeError when options.parents is not a Map', async () => {
            const repo = makeRepo();

            const caught = await catchAsyncError(() => pruneShallowRecord(repo, [], { parents: {} }));

            assert(caught, 'expected a TypeError');
            assertEqual('TypeError', caught.name);
        });

        it('keeps only the oldest commit of a kept chain as a boundary, and is idempotent', async () => {
            const { gitDir } = await createBareRepo(scratch, 'shallow-chain', { files: FILES, date: FIXED_DATE });
            const url = `${ server.url }/shallow-chain.git`;
            const repo = makeRepo();
            await cloneRepo(repo, { url });

            const middle = await pushOtherWriterCommit(gitDir, { files: { 'x.txt': 'x\n' }, date: FIXED_DATE });
            const tip = await pushOtherWriterCommit(gitDir, { files: { 'y.txt': 'y\n' }, date: FIXED_DATE });
            await fetchBranch(repo, { url, branch: 'main', depth: null });

            await pruneShallowRecord(repo, [ tip, middle ]);
            assertEqual(middle, (await readShallowOids(repo.refs)).join(','));

            const again = await pruneShallowRecord(repo, [ tip, middle ]);
            assertEqual(0, again.added.length);
            assertEqual(0, again.removed.length);
        }, { timeout: 15000 });
    });
});
