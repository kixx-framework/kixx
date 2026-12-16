import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { cloneRepo } from '../../../../../../plugins/studio/lib/git/commands/clone.js';
import { fetchBranch, fetchCommit } from '../../../../../../plugins/studio/lib/git/commands/fetch.js';
import { pushBranch } from '../../../../../../plugins/studio/lib/git/commands/push.js';
import { commitEdits } from '../../../../../../plugins/studio/lib/git/object/commit-builder.js';
import { EMPTY_TREE_OID } from '../../../../../../plugins/studio/lib/git/object/object.js';
import { readShallowOids } from '../../../../../../plugins/studio/lib/git/refs.js';
import { readCommit, readTree } from '../../../../../../plugins/studio/lib/git/object/read.js';
import { createMemoryObjectStore, createMemoryRefStore } from '../../../../../../plugins/studio/lib/git/stores/memory-stores.js';
import { FLUSH_PKT, encodePktLine } from '../../../../../../plugins/studio/lib/git/protocol/pkt-line.js';
import { inflate } from '../../../../../../plugins/studio/lib/git/bytes/inflate.js';
import { concatBytes, encodeUtf8, toHex } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';
import { startGitServer } from '../../../helpers/git-server.js';
import {
    createEmptyBareRepo,
    fsckStrict,
    makeScratchDirectory,
    runGit,
    pushOtherWriterCommit,
    readAllObjects,
    revParse,
} from '../../../helpers/git-fixtures.js';


const FIXED_DATE = '1700000000 +0000';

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

function createRandom(seed) {
    let state = seed;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state >>> 24;
    };
}

function makeRepo() {
    return { objects: createMemoryObjectStore(), refs: createMemoryRefStore() };
}

// Nested directories, an empty file, a binary file, two similar large text
// files (so even a depth-1 pack has a delta), a 100755 file, and a second
// branch.
async function createFixtureRepo(root, name) {
    const random = createRandom(9);
    const lines = Array.from({ length: 400 }, (_, index) => `line ${ index } ${ random() } ${ random() }`);
    const bigA = `${ lines.join('\n') }\n`;
    lines[200] = 'changed line';
    const bigB = `${ lines.join('\n') }\n`;

    const files = {
        'README.md': '# Fixture\n',
        'src/app/main.js': 'main\n',
        'src/app/lib/util.js': 'util\n',
        'empty.txt': '',
        'bin/data.bin': Buffer.from(Array.from({ length: 512 }, () => random())),
        'docs/big-a.txt': bigA,
        'docs/big-b.txt': bigB,
        'run.sh': '#!/bin/sh\necho run\n',
    };

    const workDir = await makeScratchDirectory('clone-work-');
    const env = { GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE };
    await runGit([ 'init', '-q', '-b', 'main', workDir ]);
    for (const [ filePath, content ] of Object.entries(files)) {
        await fsp.mkdir(path.dirname(path.join(workDir, filePath)), { recursive: true });
        await fsp.writeFile(path.join(workDir, filePath), content);
    }
    await runGit([ 'add', '-A' ], { cwd: workDir });
    await runGit([ 'update-index', '--chmod=+x', 'run.sh' ], { cwd: workDir });
    await runGit([ 'commit', '-q', '-m', 'Initial' ], { cwd: workDir, env });

    await runGit([ 'checkout', '-q', '-b', 'feature' ], { cwd: workDir });
    await fsp.writeFile(path.join(workDir, 'feature.txt'), 'feature\n');
    await runGit([ 'add', '-A' ], { cwd: workDir });
    await runGit([ 'commit', '-q', '-m', 'Feature' ], { cwd: workDir, env });

    const gitDir = path.join(root, `${ name }.git`);
    await runGit([ 'init', '-q', '--bare', '-b', 'main', gitDir ]);
    await runGit([ 'push', '-q', gitDir, 'main', 'feature' ], { cwd: workDir });
    await fsp.rm(workDir, { recursive: true, force: true });

    return gitDir;
}

async function listTreeOids(gitDir, rev) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'ls-tree', '-r', '-t', rev ]);
    return toText(stdout).trim().split('\n').map((line) => {
        const [ meta, entryPath ] = line.split('\t');
        const [ mode, type, oid ] = meta.split(' ');
        return { mode, type, oid, path: entryPath };
    });
}

async function assertTipTreePresent(objects, gitDir, rev) {
    const byOid = new Map((await readAllObjects(gitDir)).map((object) => [ object.oid, object ]));

    for (const { oid, type } of await listTreeOids(gitDir, rev)) {
        const stored = await objects.read(oid);
        assert(stored, `missing ${ type } ${ oid }`);
        assertEqual(type, stored.type);
        assertEqual(toHex(byOid.get(oid).data), toHex(stored.data));
    }
}

// Wraps the real fetch to count requests and keep each POST response body.
function makeRecordingFetch() {
    const requests = [];
    const responses = [];

    async function recordingFetch(url, init) {
        requests.push({ method: init.method, url });
        const response = await globalThis.fetch(url, init);
        if (init.method !== 'POST') {
            return response;
        }

        const bytes = new Uint8Array(await response.arrayBuffer());
        responses.push(bytes);
        return new Response(bytes, { status: response.status, headers: response.headers });
    }

    return { fetch: recordingFetch, requests, responses };
}

// Wraps a fetch to drop ofs-delta from the upload-pack advertisement, like
// Cloudflare Artifacts. Real git then sends REF_DELTA entries only.
function makeFetchWithoutOfsDelta(innerFetch) {
    return async (url, init) => {
        const response = await innerFetch(url, init);
        if (init.method !== 'GET') {
            return response;
        }

        const bytes = new Uint8Array(await response.arrayBuffer());
        const parts = [];
        let offset = 0;
        while (offset < bytes.length) {
            const length = Number.parseInt(toText(bytes.subarray(offset, offset + 4)), 16);
            if (length === 0) {
                parts.push(FLUSH_PKT);
                offset += 4;
                continue;
            }

            const line = toText(bytes.subarray(offset + 4, offset + length));
            parts.push(encodePktLine(line.replace(/ ofs-delta(?=[ \n])/, '')));
            offset += length;
        }

        return new Response(concatBytes(parts), { status: response.status, headers: response.headers });
    };
}

// Test-only: extracts the side-band pack from an upload-pack response and
// counts its entry types (6 = OFS_DELTA, 7 = REF_DELTA).
function countPackEntryTypes(responseBytes) {
    const packParts = [];
    let offset = 0;
    while (offset < responseBytes.length) {
        const length = Number.parseInt(toText(responseBytes.subarray(offset, offset + 4)), 16);
        if (length > 4 && responseBytes[offset + 4] === 1) {
            packParts.push(responseBytes.subarray(offset + 5, offset + length));
        }
        offset += Math.max(length, 4);
    }

    const pack = Buffer.from(concatBytes(packParts));
    const counts = new Map();
    let position = 12;
    for (let index = 0; index < pack.readUInt32BE(8); index += 1) {
        let byte = pack[position];
        position += 1;
        const type = (byte >> 4) & 7;
        while (byte & 0x80) {
            byte = pack[position];
            position += 1;
        }
        if (type === 6) {
            do {
                byte = pack[position];
                position += 1;
            } while (byte & 0x80);
        } else if (type === 7) {
            position += 20;
        }
        position += inflate(new Uint8Array(pack.buffer, pack.byteOffset + position)).bytesRead;
        counts.set(type, (counts.get(type) ?? 0) + 1);
    }

    return { entryCount: pack.readUInt32BE(8), counts };
}


describe('git/commands clone and fetch', ({ before, after, describe }) => {
    let scratch;
    let server;
    let fixtureGitDir;

    before(async () => {
        scratch = await makeScratchDirectory('clone-fetch-');
        fixtureGitDir = await createFixtureRepo(scratch, 'fixture');
        server = await startGitServer({ root: scratch });
    }, { timeout: 20000 });

    after(async () => {
        await server?.close();
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    describe('cloneRepo', ({ it }) => {
        it('clones the default branch at depth 1', async () => {
            const repo = makeRepo();
            const recording = makeRecordingFetch();
            const tip = await revParse(fixtureGitDir, 'main');

            const result = await cloneRepo(repo, { url: `${ server.url }/fixture.git`, fetch: recording.fetch });

            assertEqual('main', result.branch);
            assertEqual(tip, result.oid);
            await assertTipTreePresent(repo.objects, fixtureGitDir, 'main');

            assertEqual('ref: refs/heads/main', await repo.refs.read('HEAD'));
            assertEqual(tip, await repo.refs.read('refs/heads/main'));
            assertEqual(tip, await repo.refs.read('refs/remotes/origin/main'));
            assertEqual(tip, (await readShallowOids(repo.refs)).join(','));

            const treeOids = new Set((await listTreeOids(fixtureGitDir, 'main')).map((entry) => entry.oid));
            const { entryCount, counts } = countPackEntryTypes(recording.responses[0]);
            assertEqual(entryCount, result.objectCount);
            // The commit, the root tree (not listed by ls-tree), and every entry.
            assertEqual(2 + treeOids.size, result.objectCount);
            assert((counts.get(6) ?? 0) > 0, 'expected an OFS_DELTA in the depth-1 pack');
            assertEqual(undefined, counts.get(7));

            const rootTree = await revParse(fixtureGitDir, 'main^{tree}');
            const runEntry = (await readTree(repo.objects, rootTree)).find((entry) => entry.name === 'run.sh');
            assertEqual('100755', runEntry.mode);
        }, { timeout: 10000 });

        it('clones a non-default branch', async () => {
            const repo = makeRepo();
            const result = await cloneRepo(repo, { url: `${ server.url }/fixture.git`, branch: 'feature' });

            assertEqual(await revParse(fixtureGitDir, 'feature'), result.oid);
            assertEqual('ref: refs/heads/feature', await repo.refs.read('HEAD'));
            assertEqual(result.oid, await repo.refs.read('refs/remotes/origin/feature'));
            await assertTipTreePresent(repo.objects, fixtureGitDir, 'feature');
        }, { timeout: 10000 });

        it('refuses to clone into non-empty stores', async () => {
            const repo = makeRepo();
            await repo.refs.update('refs/heads/x', 'a'.repeat(40), null);

            const caught = await catchAsyncError(() => cloneRepo(repo, { url: `${ server.url }/fixture.git` }));
            assertGitError('AlreadyExists', null, caught);
        });

        it('gives NotFound for a missing branch and HttpError 404 for a missing repository', async () => {
            const missingBranch = await catchAsyncError(() => cloneRepo(makeRepo(), { url: `${ server.url }/fixture.git`, branch: 'nope' }));
            assertGitError('NotFound', 'branch-not-found', missingBranch);

            const missingRepo = await catchAsyncError(() => cloneRepo(makeRepo(), { url: `${ server.url }/missing.git` }));
            assertGitError('HttpError', null, missingRepo);
            assertEqual(404, missingRepo.data.status);
        }, { timeout: 10000 });
    });

    describe('fetchBranch', ({ it }) => {
        async function runIncrementalFetch(name, depth) {
            const gitDir = await createFixtureRepo(scratch, name);
            const url = `${ server.url }/${ name }.git`;
            const repo = makeRepo();
            const { oid: cloneOid } = await cloneRepo(repo, { url });
            const counts = [];

            const oneCommitTip = await pushOtherWriterCommit(gitDir, { files: { 'docs/new.txt': 'new\n' }, date: FIXED_DATE });
            const first = await fetchBranch(repo, { url, branch: 'main', depth });

            assertEqual(cloneOid, first.oldOid);
            assertEqual(oneCommitTip, first.newOid);
            assertEqual(false, first.isUpToDate);
            assertEqual(oneCommitTip, await repo.refs.read('refs/remotes/origin/main'));
            assertEqual(cloneOid, await repo.refs.read('refs/heads/main'));
            assertEqual('ref: refs/heads/main', await repo.refs.read('HEAD'));
            await assertTipTreePresent(repo.objects, gitDir, 'main');
            counts.push(first.objectCount);

            for (let index = 0; index < 3; index += 1) {
                await pushOtherWriterCommit(gitDir, { files: { [`more/${ index }.txt`]: `${ index }\n` }, date: FIXED_DATE });
            }
            const threeCommitTip = await revParse(gitDir, 'main');
            const second = await fetchBranch(repo, { url, branch: 'main', depth });

            assertEqual(oneCommitTip, second.oldOid);
            assertEqual(threeCommitTip, await repo.refs.read('refs/remotes/origin/main'));
            assertEqual(cloneOid, await repo.refs.read('refs/heads/main'));
            await assertTipTreePresent(repo.objects, gitDir, 'main');
            counts.push(second.objectCount);

            return { repo, cloneOid, oneCommitTip, threeCommitTip, counts };
        }

        it('fetches new tips with depth 1', async () => {
            const { repo, cloneOid, oneCommitTip, threeCommitTip, counts } = await runIncrementalFetch('depth-one', 1);

            // Each deepened fetch records its tip as a new shallow boundary.
            assertEqual([ cloneOid, oneCommitTip, threeCommitTip ].sort().join(','), (await readShallowOids(repo.refs)).join(','));
            // R7: deepen 1 re-sends the whole tip tree every time.
            assertEqual('16,20', counts.join(','));
        }, { timeout: 20000 });

        it('fetches only new objects without deepen', async () => {
            const { repo, cloneOid, counts } = await runIncrementalFetch('no-deepen', null);

            assertEqual(cloneOid, (await readShallowOids(repo.refs)).join(','));
            // R7: commit, root tree, one subtree and one blob per new commit.
            assertEqual('4,12', counts.join(','));
        }, { timeout: 20000 });

        it('returns isUpToDate with only the discovery request', async () => {
            const repo = makeRepo();
            const url = `${ server.url }/fixture.git`;
            await cloneRepo(repo, { url });
            const recording = makeRecordingFetch();

            const result = await fetchBranch(repo, { url, branch: 'main', fetch: recording.fetch });

            assertEqual(true, result.isUpToDate);
            assertEqual(result.oldOid, result.newOid);
            assertEqual('GET', recording.requests.map((request) => request.method).join(','));
        }, { timeout: 10000 });

        it('gives NotFound without a remote-tracking ref', async () => {
            const caught = await catchAsyncError(() => fetchBranch(makeRepo(), { url: `${ server.url }/fixture.git`, branch: 'main' }));
            assertGitError('NotFound', null, caught);
        });
    });

    describe('fetchCommit', ({ it }) => {
        const FIXED_ENV = { GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE };

        // main: root, c2, c3 (the tip); feature: root, its own tip. The
        // workspace side clones main at depth 1.
        async function setUpHistory(name) {
            const gitDir = await createFixtureRepo(scratch, name);
            const url = `${ server.url }/${ name }.git`;
            const root = await revParse(gitDir, 'main');
            const c2 = await pushOtherWriterCommit(gitDir, { files: { 'docs/c2.txt': 'c2\n', 'README.md': '# C2\n' }, date: FIXED_DATE });
            const c3 = await pushOtherWriterCommit(gitDir, { files: { 'docs/c3.txt': 'c3\n' }, deletes: [ 'docs/c2.txt' ], date: FIXED_DATE });
            const feature = await revParse(gitDir, 'feature');

            const repo = makeRepo();
            await cloneRepo(repo, { url });

            return { gitDir, url, repo, root, c2, c3, feature };
        }

        async function readAllRefs(refs) {
            return JSON.stringify(await refs.list(''));
        }

        it('stores a reachable non-tip commit with its whole tree and moves no ref', async () => {
            const { gitDir, url, repo, c2, c3 } = await setUpHistory('by-oid-non-tip');
            const refsBefore = JSON.stringify(await Promise.all([ 'HEAD', 'refs/heads/main', 'refs/remotes/origin/main' ].map((name) => repo.refs.read(name))));

            const result = await fetchCommit(repo, { url, oid: c2 });

            assertEqual('isFetched,objectCount,oid', Object.keys(result).sort().join(','));
            assertEqual(c2, result.oid);
            assertEqual(true, result.isFetched);
            assert(result.objectCount > 0, 'objects were downloaded');
            await assertTipTreePresent(repo.objects, gitDir, c2);
            assertEqual(refsBefore, JSON.stringify(await Promise.all([ 'HEAD', 'refs/heads/main', 'refs/remotes/origin/main' ].map((name) => repo.refs.read(name)))));
            assertEqual([ c2, c3 ].sort().join(','), (await readShallowOids(repo.refs)).join(','));
        }, { timeout: 20000 });

        it('makes no request for a commit already stored', async () => {
            const { url, repo, c2, c3 } = await setUpHistory('by-oid-stored');
            await fetchCommit(repo, { url, oid: c2 });
            const recording = makeRecordingFetch();

            for (const oid of [ c2, c3 ]) {
                const result = await fetchCommit(repo, { url, oid, fetch: recording.fetch });
                assertEqual(JSON.stringify({ oid, objectCount: 0, isFetched: false }), JSON.stringify(result));
            }
            assertEqual(0, recording.requests.length);
        }, { timeout: 20000 });

        it('fetches a root commit, a commit only another branch reaches, and an empty-tree commit', async () => {
            const { gitDir, url, repo, root, feature } = await setUpHistory('by-oid-kinds');
            const { stdout } = await runGit([ '--git-dir', gitDir, 'commit-tree', EMPTY_TREE_OID, '-m', 'Empty' ], { env: FIXED_ENV });
            const empty = toText(stdout).trim();
            await runGit([ '--git-dir', gitDir, 'update-ref', 'refs/heads/empty', empty ]);

            for (const oid of [ root, feature, empty ]) {
                const result = await fetchCommit(repo, { url, oid });
                assertEqual(true, result.isFetched, oid);
                if (oid === empty) {
                    assertEqual(EMPTY_TREE_OID, (await readCommit(repo.objects, oid)).tree);
                    assertEqual(true, await repo.objects.has(EMPTY_TREE_OID));
                } else {
                    await assertTipTreePresent(repo.objects, gitDir, oid);
                }
                assert((await readShallowOids(repo.refs)).includes(oid), `${ oid } is a shallow boundary`);
            }
        }, { timeout: 20000 });

        it('rejects commit-unavailable for an unknown oid and an unreachable commit, changing nothing', async () => {
            const { gitDir, url, repo, c3 } = await setUpHistory('by-oid-refused');
            const { stdout } = await runGit([ '--git-dir', gitDir, 'commit-tree', `${ c3 }^{tree}`, '-p', c3, '-m', 'Dangling' ], { env: FIXED_ENV });
            const dangling = toText(stdout).trim();
            const shallowBefore = (await readShallowOids(repo.refs)).join(',');
            const refsBefore = await readAllRefs(repo.refs);

            for (const oid of [ 'd'.repeat(40), dangling ]) {
                const caught = await catchAsyncError(() => fetchCommit(repo, { url, oid }));
                assertGitError('NotFound', 'commit-unavailable', caught);
                assertEqual(oid, caught.data.oid);
                assertEqual(url, caught.data.url);
                assert(caught.data.message.includes(oid), `the server's message names ${ oid }: ${ caught.data.message }`);
                assertEqual('ProtocolError', caught.cause?.code);
                assertEqual('remote-error', caught.cause.data.reason);
                assertEqual(false, await repo.objects.has(oid));
                assertEqual(shallowBefore, (await readShallowOids(repo.refs)).join(','));
                assertEqual(refsBefore, await readAllRefs(repo.refs));
            }
        }, { timeout: 20000 });

        it('rejects commit-unavailable after one request for a remote with no refs', async () => {
            await createEmptyBareRepo(scratch, 'by-oid-empty');
            const url = `${ server.url }/by-oid-empty.git`;
            const recording = makeRecordingFetch();
            const oid = 'e'.repeat(40);

            const caught = await catchAsyncError(() => fetchCommit(makeRepo(), { url, oid, fetch: recording.fetch }));

            assertGitError('NotFound', 'commit-unavailable', caught);
            assertEqual(oid, caught.data.oid);
            assertEqual(url, caught.data.url);
            assertEqual('string', typeof caught.data.message);
            assertEqual('GET', recording.requests.map((request) => request.method).join(','));
        }, { timeout: 10000 });

        it('rejects a malformed oid with InvalidArgument and a blob oid with type-mismatch', async () => {
            const { gitDir, url, repo } = await setUpHistory('by-oid-bad');
            const recording = makeRecordingFetch();

            for (const oid of [ undefined, 'abc', 'A'.repeat(40), `${ 'a'.repeat(39) }g` ]) {
                const caught = await catchAsyncError(() => fetchCommit(repo, { url, oid, fetch: recording.fetch }));
                assertGitError('InvalidArgument', null, caught);
                assertEqual(oid, caught.data.oid);
            }

            const blob = await revParse(gitDir, 'main:README.md');
            const caught = await catchAsyncError(() => fetchCommit(repo, { url, oid: blob, fetch: recording.fetch }));
            assertGitError('ParseError', 'type-mismatch', caught);
            assertEqual(0, recording.requests.length);
        }, { timeout: 20000 });

        it('completes a stored commit that is missing one blob', async () => {
            const { gitDir, url, c2 } = await setUpHistory('by-oid-partial');
            const byOid = new Map((await readAllObjects(gitDir)).map((object) => [ object.oid, object ]));
            const missing = await revParse(gitDir, `${ c2 }:docs/c2.txt`);
            const repo = makeRepo();

            await repo.objects.write('commit', byOid.get(c2).data);
            await repo.objects.write('tree', byOid.get(await revParse(gitDir, `${ c2 }^{tree}`)).data);
            for (const { oid, type } of await listTreeOids(gitDir, c2)) {
                if (oid !== missing) {
                    await repo.objects.write(type, byOid.get(oid).data);
                }
            }
            assertEqual(false, await repo.objects.has(missing));

            const result = await fetchCommit(repo, { url, oid: c2 });

            assertEqual(true, result.isFetched);
            await assertTipTreePresent(repo.objects, gitDir, c2);
        }, { timeout: 20000 });

        it('keeps incremental fetches and pushes working after a fetch by oid', async () => {
            const { gitDir, url, repo, c2, c3 } = await setUpHistory('by-oid-then-sync');
            await fetchCommit(repo, { url, oid: c2 });

            const c4 = await pushOtherWriterCommit(gitDir, { files: { 'new.txt': 'new\n' }, date: FIXED_DATE });
            const fetched = await fetchBranch(repo, { url, branch: 'main', depth: null });
            assertEqual(c4, fetched.newOid);
            // The commit, its root tree and one blob.
            assertEqual(3, fetched.objectCount);
            await assertTipTreePresent(repo.objects, gitDir, c4);

            assertEqual(true, await repo.refs.update('refs/heads/main', c4, c3));
            const { commitOid } = await commitEdits(repo, {
                branch: 'main',
                author: { name: 'Lean Core', email: 'core@example.com', timestamp: 1700000100, timezone: '+0000' },
                message: 'Local edit\n',
                edits: [ { path: 'local.txt', content: 'local\n' } ],
            });
            const pushed = await pushBranch(repo, { url, branch: 'main' });

            assertEqual(commitOid, pushed.newOid);
            assertEqual(commitOid, await revParse(gitDir, 'main'));
            await fsckStrict(gitDir);
        }, { timeout: 20000 });
    });

    describe('without ofs-delta advertised', ({ it }) => {
        it('clones and fetches from REF_DELTA packs', async () => {
            const gitDir = await createFixtureRepo(scratch, 'ref-delta');
            const url = `${ server.url }/ref-delta.git`;
            const repo = makeRepo();

            const cloneRecording = makeRecordingFetch();
            const cloned = await cloneRepo(repo, { url, fetch: makeFetchWithoutOfsDelta(cloneRecording.fetch) });

            assertEqual(await revParse(gitDir, 'main'), cloned.oid);
            await assertTipTreePresent(repo.objects, gitDir, 'main');
            const cloneCounts = countPackEntryTypes(cloneRecording.responses[0]).counts;
            assert((cloneCounts.get(7) ?? 0) > 0, 'expected a REF_DELTA in the clone pack');
            assertEqual(undefined, cloneCounts.get(6));

            // Depth 1 re-sends the tip tree, so the two big files delta again.
            const tip = await pushOtherWriterCommit(gitDir, { files: { 'docs/new.txt': 'new\n' }, date: FIXED_DATE });
            const fetchRecording = makeRecordingFetch();
            const fetched = await fetchBranch(repo, { url, branch: 'main', depth: 1, fetch: makeFetchWithoutOfsDelta(fetchRecording.fetch) });

            assertEqual(tip, fetched.newOid);
            assertEqual(tip, await repo.refs.read('refs/remotes/origin/main'));
            await assertTipTreePresent(repo.objects, gitDir, 'main');
            const fetchCounts = countPackEntryTypes(fetchRecording.responses[0]).counts;
            assert((fetchCounts.get(7) ?? 0) > 0, 'expected a REF_DELTA in the fetch pack');
            assertEqual(undefined, fetchCounts.get(6));
        }, { timeout: 20000 });
    });

    describe('with a fake server', ({ it }) => {
        const PACK_HEADER_CAPS = 'side-band-64k ofs-delta shallow no-progress symref=HEAD:refs/heads/main agent=git/fake';

        function buildPack(objects) {
            const header = Buffer.alloc(12);
            header.write('PACK', 0, 'latin1');
            header.writeUInt32BE(2, 4);
            header.writeUInt32BE(objects.length, 8);
            const entries = objects.map(({ typeNumber, data }) => {
                const bytes = [];
                let byte = (typeNumber << 4) | (data.length & 0x0f);
                let rest = Math.floor(data.length / 16);
                while (rest > 0) {
                    bytes.push(byte | 0x80);
                    byte = rest & 0x7f;
                    rest = Math.floor(rest / 128);
                }
                bytes.push(byte);
                return Buffer.concat([ Buffer.from(bytes), zlib.deflateSync(data) ]);
            });
            const body = Buffer.concat([ header, ...entries ]);
            return new Uint8Array(Buffer.concat([ body, createHash('sha1').update(body).digest() ]));
        }

        function sideBand(channel, bytes) {
            return encodePktLine(concatBytes([ new Uint8Array([ channel ]), bytes ]));
        }

        function makeFakeServer(tipOid, postParts) {
            const advertisement = concatBytes([
                encodePktLine('# service=git-upload-pack\n'),
                FLUSH_PKT,
                encodePktLine(`${ tipOid } HEAD\0${ PACK_HEADER_CAPS }\n`),
                encodePktLine(`${ tipOid } refs/heads/main\n`),
                FLUSH_PKT,
            ]);
            const postBody = concatBytes(postParts.map((part) => (typeof part === 'string' ? encodePktLine(part) : part)));

            return async (_url, init) => {
                if (init.method === 'GET') {
                    return new Response(advertisement, { headers: { 'Content-Type': 'application/x-git-upload-pack-advertisement' } });
                }
                return new Response(postBody, { headers: { 'Content-Type': 'application/x-git-upload-pack-result' } });
            };
        }

        // A commit whose tree is not in the pack.
        const commitData = encodeUtf8(`tree ${ 'e'.repeat(40) }\nauthor A <a@x> 1 +0000\ncommitter A <a@x> 1 +0000\n\nm\n`);
        const commitOid = createHash('sha1').update(`commit ${ commitData.length }\0`).update(commitData).digest('hex');
        const validPack = buildPack([ { typeNumber: 1, data: commitData } ]);

        const cases = [
            [ 'an ERR line', [ `shallow ${ commitOid }\n`, FLUSH_PKT, 'ERR upload-pack: boom\n' ], 'ProtocolError', 'remote-error' ],
            [ 'a side-band channel-3 message', [ `shallow ${ commitOid }\n`, FLUSH_PKT, 'NAK\n', sideBand(3, encodeUtf8('fatal: oops\n')) ], 'ProtocolError', 'remote-error' ],
            [ 'an unexpected line before the pack', [ `shallow ${ commitOid }\n`, FLUSH_PKT, 'surprise\n' ], 'ProtocolError', 'unexpected-line' ],
            [ 'a truncated pack', [ `shallow ${ commitOid }\n`, FLUSH_PKT, 'NAK\n', sideBand(1, validPack.subarray(0, validPack.length - 5)), FLUSH_PKT ], 'ParseError', 'truncated' ],
            [ 'a pack missing the tip tree', [ `shallow ${ commitOid }\n`, FLUSH_PKT, 'NAK\n', sideBand(1, validPack), FLUSH_PKT ], 'ProtocolError', 'incomplete-pack' ],
        ];

        for (const [ label, postParts, code, reason ] of cases) {
            it(`surfaces ${ label } and leaves refs unchanged`, async () => {
                const repo = makeRepo();
                const caught = await catchAsyncError(() => cloneRepo(repo, { url: 'https://fake.example/r.git', fetch: makeFakeServer(commitOid, postParts) }));

                assertGitError(code, reason, caught);
                assertEqual(0, (await repo.refs.list('')).length);
            });
        }
    });
});
