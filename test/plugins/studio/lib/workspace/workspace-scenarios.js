/**
 * Shared workspace scenarios. Each host (today `workspace.slow.test.js`,
 * over the fake Durable Object storage) runs this suite from inside its own
 * top-level `describe`, against a local git server this suite starts. Every
 * case runs the workspace invariant checker on each subject afterwards.
 * @module test/plugins/studio/lib/workspace/workspace-scenarios
 */

import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { assert, assertEqual } from 'kixx-assert';
import { EMPTY_TREE_OID, MODES, readCommit, readTree } from '../../../../../plugins/studio/lib/git/index.js';
import { compareUtf8 } from '../../../../../plugins/studio/lib/workspace/paths.js';
import { startGitServer } from '../../helpers/git-server.js';
import {
    createBareRepo,
    createEmptyBareRepo,
    fsckStrict,
    makeScratchDirectory,
    pushOtherWriterCommit,
    readAllObjects,
    revParse,
    runGit,
} from '../../helpers/git-fixtures.js';


/**
 * Fixed date for real-git fixture commits.
 * @type {string}
 */
export const FIXED_DATE = '1700000000 +0000';

/**
 * The workspace identity every scenario uses.
 * @type {{name: string, email: string}}
 */
export const IDENTITY = { name: 'Workspace Agent', email: 'agent@example.com' };

/**
 * The keys of `error.data` when `sync()` rejects with
 * `Conflict` (`'diverged'`), sorted. `docs.test.js` checks that
 * `plugins/studio/lib/workspace/README.md` names each.
 * @type {string[]}
 */
export const DIVERGED_DATA_FIELDS = [ 'baseCommit', 'conflicts', 'localCommit', 'reason', 'remoteCommit' ];

/**
 * The keys of each `error.data.conflicts` entry of a `'diverged'` rejection,
 * sorted.
 * @type {string[]}
 */
export const DIVERGED_CONFLICT_FIELDS = [ 'baseMode', 'baseOid', 'localMode', 'localOid', 'path', 'remoteMode', 'remoteOid' ];

/**
 * The keys of `error.data` when `sync({ onto })` rejects with
 * `InvalidArgument` (`'stale-onto'`), sorted. `docs.test.js` checks that
 * `plugins/studio/lib/workspace/README.md` names each.
 * @type {string[]}
 */
export const STALE_ONTO_DATA_FIELDS = [ 'actual', 'expected', 'reason' ];

/**
 * The sorted `data` keys of a `'revert-conflict'` rejection.
 * @type {string[]}
 */
export const REVERT_CONFLICT_DATA_FIELDS = [ 'base', 'changes', 'commit', 'conflicts', 'currentCommit', 'reason' ];

/**
 * The sorted keys of each entry of a `'revert-conflict'` rejection's
 * `conflicts`.
 * @type {string[]}
 */
export const REVERT_CONFLICT_FIELDS = [ 'baseMode', 'baseOid', 'commitMode', 'commitOid', 'currentMode', 'currentOid', 'path' ];

const BRANCH = 'main';

// The keys of a sync result and of status(): stop is the only conflict
// behavior, so neither reports conflicts.
const SYNC_RESULT_KEYS = 'attempts,commit,committed,deferred,isCloned,isPushed,previousCommit,pruned,pulled,replacedUntracked';
const STATUS_KEYS = 'branch,changes,commit,deferred,rev';

// A fixture with nested directories, an executable file and (after the
// .gitignore commit) a committed-but-ignored file.
const BASE_FILES = {
    'README.md': '# Fixture\n',
    'src/main.js': 'console.log(1);\nconsole.log(2);\nconsole.log(3);\n',
    'src/lib/util.js': 'export const util = 1;\n',
    'bin/run.sh': { content: '#!/bin/sh\necho run\n', isExecutable: true },
    'debug.log': 'tracked log\n',
    'docs/guide/intro.md': 'Intro\n',
};
const GITIGNORE = '*.log\nbuild/\n';
const ZERO_OID = '0'.repeat(40);

// UTF-16 code units sort these the other way round (U+1F600 is a surrogate
// pair starting at 0xD83D, below U+FF61), so they tell the orders apart.
const UTF8_FIRST = '/order/\uFF61.txt';
const UTF8_SECOND = '/order/\u{1F600}.txt';

// How long a read may wait while a sync holds the lock before the scenario
// calls it a deadlock.
const READ_DEADLINE_MS = 10000;

const PROPERTY_SEED = 384727;
const PROPERTY_ROUNDS = 15;
const PROPERTY_EVENTS = [
    'local-write',
    'local-overwrite',
    'local-rm',
    'local-rename-file',
    'local-rename-dir',
    'local-mkdir',
    'local-rm-dir',
    'local-file-to-dir',
    'other-writer',
    'remote-add',
    'remote-modify',
    'remote-delete',
    'remote-mode',
    'remote-type-change',
    'concurrent-write',
    'race',
    'no-race',
    'pushed',
    'pulled',
    'replay',
    'deferred',
    'conflict',
    'deferred-conflict',
    'file-directory-conflict',
    'identical-change',
];


async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function assertGitError(code, reason, error) {
    assert(error, `expected GitError ${ code }`);
    assertEqual('GitError', error.name, error.message);
    assertEqual(code, error.code, error.message);
    assertEqual(reason, error.data?.reason, error.message);
}

/**
 * Lists a commit's leaves as `git ls-tree -r` reports them.
 * @param {string} gitDir
 * @param {string} rev
 * @returns {Promise<Map<string, {mode: string, oid: string}>>} Keyed by VFS
 *   path
 */
export async function listRemoteTree(gitDir, rev) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'ls-tree', '-r', '-z', rev ]);
    const entries = new Map();

    for (const record of Buffer.from(stdout).toString('utf8').split('\0')) {
        if (record === '') {
            continue;
        }
        const tab = record.indexOf('\t');
        const [ mode, , oid ] = record.slice(0, tab).split(' ');
        entries.set(`/${ record.slice(tab + 1) }`, { mode, oid });
    }

    return entries;
}

/**
 * Lists every file in a workspace's VFS.
 * @param {Object} vfs
 * @returns {Promise<Map<string, {mode: string, oid: string}>>}
 */
export async function listVfsFiles(vfs) {
    const files = new Map();

    async function walk(directory) {
        const prefix = directory === '/' ? '' : directory;
        for (const entry of await vfs.readdir(directory, { withFileTypes: true })) {
            const entryPath = `${ prefix }/${ entry.name }`;
            if (entry.type === 'directory') {
                await walk(entryPath);
            } else {
                const stat = await vfs.stat(entryPath);
                files.set(entryPath, { mode: stat.isExecutable ? '100755' : '100644', oid: stat.oid });
            }
        }
    }

    await walk('/');
    return files;
}

/**
 * Reads fields of a commit with `git log -1 --format`.
 * @param {string} gitDir
 * @param {string} rev
 * @param {string} format - A `git log` format string
 * @returns {Promise<string>} The output without its trailing newlines
 */
export async function readCommitField(gitDir, rev, format) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'log', '-1', `--format=${ format }`, rev ]);
    return Buffer.from(stdout).toString('utf8').replace(/\n+$/, '');
}

/**
 * Reads a file of a commit as text.
 * @param {string} gitDir
 * @param {string} rev
 * @param {string} filePath - A VFS path
 * @returns {Promise<string>}
 */
export async function readRemoteText(gitDir, rev, filePath) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'show', `${ rev }:${ filePath.slice(1) }` ]);
    return Buffer.from(stdout).toString('utf8');
}

/**
 * Asserts that a repository holds no ref but `refs/heads/<BRANCH>`: the
 * workspace never pushes another.
 * @param {string} gitDir
 * @param {string} [label]
 * @returns {Promise<void>}
 */
export async function assertOnlyBranchRef(gitDir, label = 'remote refs') {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'for-each-ref', '--format=%(refname)' ]);
    const refs = Buffer.from(stdout).toString('utf8').split('\n').filter((line) => line !== '');
    assertEqual(`refs/heads/${ BRANCH }`, refs.join(','), label);
}

function describeChanges(changes) {
    return changes.map((change) => `${ change.path } ${ change.status }`).sort().join('\n');
}

async function isStored(subject, oid) {
    return (await subject.readObject(oid)) !== null;
}

// Walks a commit's tree in a subject's object store, reading every tree and
// blob, so any missing object fails the walk.
async function listStoredTree(subject, commitOid) {
    const objects = { read: (oid) => subject.readObject(oid) };
    const entries = new Map();

    async function walk(treeOid, prefix) {
        for (const entry of await readTree(objects, treeOid)) {
            const entryPath = `${ prefix }/${ entry.name }`;
            if (entry.mode === MODES.TREE) {
                await walk(entry.oid, entryPath);
            } else {
                assert(await objects.read(entry.oid), `blob ${ entry.oid } of ${ entryPath } is stored`);
                entries.set(entryPath, { mode: entry.mode, oid: entry.oid });
            }
        }
    }

    await walk((await readCommit(objects, commitOid)).tree, '');
    return entries;
}

// Writes (string) or deletes (null) VFS files, then syncs.
async function syncEdits(subject, edits) {
    for (const [ filePath, content ] of Object.entries(edits)) {
        if (content === null) {
            await subject.fs.rm(filePath);
        } else {
            await subject.fs.writeFile(filePath, content);
        }
    }
    return await subject.sync();
}

function withoutPaths(entries, paths) {
    const copy = new Map(entries);
    paths.forEach((entryPath) => copy.delete(entryPath));
    return copy;
}

async function readText(vfs, filePath) {
    return await vfs.readFile(filePath, { encoding: 'utf8' });
}

async function exists(vfs, filePath) {
    try {
        await vfs.stat(filePath);
        return true;
    } catch (error) {
        if (error.code === 'ENOENT') {
            return false;
        }
        throw error;
    }
}

function describeEntries(entries) {
    return Array.from(entries, ([ entryPath, { mode, oid } ]) => `${ mode } ${ oid } ${ entryPath }`).sort().join('\n');
}

// What a stopped sync must leave alone: the VFS (oids and modes, hence the
// bytes) and the workspace status.
async function captureWorkspaceState(subject) {
    return {
        entries: describeEntries(await listVfsFiles(subject.fs)),
        status: await subject.status(),
    };
}

async function assertWorkspaceStateUnchanged(before, subject) {
    const after = await captureWorkspaceState(subject);

    assertEqual(before.entries, after.entries, 'VFS entries');
    assertEqual(before.status.commit, after.status.commit, 'status commit');
    assertEqual(before.status.rev, after.status.rev, 'status rev');
    assertEqual(describeChanges(before.status.changes), describeChanges(after.status.changes), 'status changes');
    assertEqual(JSON.stringify(before.status.deferred), JSON.stringify(after.status.deferred), 'status deferred');
}

// The expected 'diverged' entry for a path, from the base and remote trees
// (listRemoteTree) and the local files (listVfsFiles).
function expectConflict(conflictPath, baseTree, localFiles, remoteTree) {
    const base = baseTree.get(conflictPath);
    const local = localFiles.get(conflictPath);
    const remote = remoteTree.get(conflictPath);

    return {
        path: conflictPath,
        baseOid: base?.oid ?? null,
        baseMode: base?.mode ?? null,
        localOid: local?.oid ?? null,
        localMode: local?.mode ?? null,
        remoteOid: remote?.oid ?? null,
        remoteMode: remote?.mode ?? null,
    };
}

function assertDiverged(error, expected) {
    assertGitError('Conflict', 'diverged', error);

    const { data } = error;
    assertEqual(DIVERGED_DATA_FIELDS.join(','), Object.keys(data).sort().join(','), 'data fields');
    assertEqual(expected.baseCommit, data.baseCommit, 'baseCommit');
    assertEqual(expected.remoteCommit, data.remoteCommit, 'remoteCommit');
    if (expected.localCommit !== undefined) {
        assertEqual(expected.localCommit, data.localCommit, 'localCommit');
    }

    assert(Array.isArray(data.conflicts), 'conflicts is an array');
    assertEqual(expected.conflicts.map((entry) => entry.path).join(','), data.conflicts.map((entry) => entry.path).join(','), 'conflict paths');

    data.conflicts.forEach((entry, index) => {
        assertEqual(DIVERGED_CONFLICT_FIELDS.join(','), Object.keys(entry).sort().join(','), `fields of ${ entry.path }`);
        assert(entry.localOid !== null || entry.remoteOid !== null, `${ entry.path } has a local or remote side`);

        const want = expected.conflicts[index];
        for (const field of DIVERGED_CONFLICT_FIELDS) {
            assertEqual(want[field], entry[field], `${ entry.path } ${ field }`);
        }
    });
}

// Runs a stopping sync that must reject with 'diverged'; returns its data.
async function stopAndCatch(subject) {
    const error = await catchAsyncError(() => subject.sync());
    assertGitError('Conflict', 'diverged', error);
    return error.data;
}

function assertStaleOnto(error, expected, actual) {
    assertGitError('InvalidArgument', 'stale-onto', error);
    assertEqual(STALE_ONTO_DATA_FIELDS.join(','), Object.keys(error.data).sort().join(','), 'stale-onto data fields');
    assertEqual(expected, error.data.expected, 'stale-onto expected');
    assertEqual(actual, error.data.actual, 'stale-onto actual');
}

// One array of oids per commit, the commit first, then its parents.
async function listParents(gitDir, rev) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'rev-list', '--parents', rev ]);
    return Buffer.from(stdout).toString('utf8').split('\n').filter((line) => line !== '').map((line) => line.split(' '));
}

function assertLinearHistory(lines) {
    lines.forEach((line) => assert(line.length <= 2, `${ line[0] } has at most one parent`));
}

// Every update of the branch, newest first, from the bare repository's
// reflog (needs core.logAllRefUpdates=always).
async function listReflog(gitDir) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'reflog', 'show', '--format=%H', `refs/heads/${ BRANCH }` ]);
    return Buffer.from(stdout).toString('utf8').split('\n').filter((line) => line !== '');
}

// Asserts git's own record of the branch: no merge commit, and every
// reflog entry an ancestor of the entry after it in time, so every update
// was a fast-forward.
async function assertFastForwardHistory(gitDir) {
    const merges = await runGit([ '--git-dir', gitDir, 'rev-list', '--count', '--min-parents=2', BRANCH ]);
    assertEqual('0', Buffer.from(merges.stdout).toString('utf8').trim(), 'merge commits on the remote branch');

    const entries = (await listReflog(gitDir)).reverse();
    assert(entries.length > 1, 'the reflog records the branch updates');

    for (let i = 1; i < entries.length; i += 1) {
        const older = entries[i - 1];
        const newer = entries[i];
        const error = await catchAsyncError(() => runGit([ '--git-dir', gitDir, 'merge-base', '--is-ancestor', older, newer ]));
        assertEqual(null, error, `reflog entry ${ older } is an ancestor of ${ newer }`);
    }
}

// Another writer creates the branch on an empty repository: a commit made
// in a scratch repository, pushed into it. Resolves the new tip.
async function pushFirstCommit(gitDir, files) {
    const root = await makeScratchDirectory('ws-first-');
    try {
        const { gitDir: sourceDir } = await createBareRepo(root, 'source', { files, date: FIXED_DATE });
        await runGit([ '--git-dir', sourceDir, 'push', '-q', gitDir, `${ BRANCH }:refs/heads/${ BRANCH }` ]);
    } finally {
        await fsp.rm(root, { recursive: true, force: true });
    }
    return await revParse(gitDir, BRANCH);
}

// A hook that lets the server apply the receive-pack POST, then loses its
// response: the workspace sees a 502.
function loseReceivePackResponse() {
    return {
        when: 'receive-pack-post',
        nth: 1,
        run: async ({ url, init }) => {
            const response = await globalThis.fetch(url, init);
            await response.arrayBuffer();
            return new Response('lost', { status: 502 });
        },
    };
}

// What a failed first sync must leave: no refs, no synced state, and the
// VFS as it was.
async function assertFirstSyncFailedCleanly(subject, entriesBefore) {
    for (const name of [ 'HEAD', `refs/heads/${ BRANCH }`, `refs/remotes/origin/${ BRANCH }` ]) {
        assertEqual(null, await subject.readRef(name), name);
    }
    assertGitError('NotFound', 'not-cloned', await catchAsyncError(() => subject.status()));
    assertEqual(entriesBefore, describeEntries(await listVfsFiles(subject.fs)), 'VFS entries');
}

// What a successful first sync must leave: the branch, tracking ref and
// HEAD at the synced commit, a clean status, and no broken invariant.
async function assertSyncedAt(subject, commit) {
    assertEqual(commit, await subject.readRef(`refs/heads/${ BRANCH }`), 'branch ref');
    assertEqual(commit, await subject.readRef(`refs/remotes/origin/${ BRANCH }`), 'tracking ref');
    assertEqual(`ref: refs/heads/${ BRANCH }`, await subject.readRef('HEAD'), 'HEAD');
    const status = await subject.status();
    assertEqual(commit, status.commit, 'status commit');
    assertEqual(0, status.changes.length, 'status changes');
    assertEqual('', (await subject.check()).join('\n'), 'invariants');
}

// listVersions() lists exactly `commits`, newest first: the first is the
// current version and the synced commit, each older one was replaced when
// the next was synced, and every time is an integer.
async function assertVersions(subject, commits) {
    const versions = await subject.listVersions();

    assertEqual(commits.join(','), versions.map((version) => version.commit).join(','), 'versions');
    assertEqual(commits[0], (await subject.status()).commit, 'the newest version is the synced commit');
    assertEqual(null, versions[0].supersededAt, 'the current version is not superseded');
    for (const [ index, version ] of versions.entries()) {
        assert(Number.isInteger(version.syncedAt), `syncedAt of ${ version.commit }`);
        if (index > 0) {
            assertEqual(versions[index - 1].syncedAt, version.supersededAt, `supersededAt of ${ version.commit }`);
        }
    }
}

// The shallow record is exactly the kept commits (the recorded versions,
// the checkpoints and the two branch refs) with a parent outside the kept
// set.
async function assertShallowRecord(subject) {
    const kept = new Set((await subject.listVersions()).map((version) => version.commit));
    for (const { commit } of await subject.listCheckpoints()) {
        kept.add(commit);
    }
    for (const name of [ `refs/heads/${ BRANCH }`, `refs/remotes/origin/${ BRANCH }` ]) {
        kept.add(await subject.readRef(name));
    }

    const expected = [];
    for (const commit of kept) {
        const { parents } = await subject.readCommitInfo(commit);
        if (parents.some((parent) => !kept.has(parent))) {
            expected.push(commit);
        }
    }

    assertEqual(expected.sort().join(','), (await subject.listShallow()).sort().join(','), 'shallow record');
}

async function captureRefs(subject) {
    return {
        head: await subject.readRef(`refs/heads/${ BRANCH }`),
        tracking: await subject.readRef(`refs/remotes/origin/${ BRANCH }`),
    };
}

// A stop on an outside edit of a.txt and b.txt (O), after which the caller
// writes a merged /a.txt and a new /e.txt.
async function prepareResolvedStop(createRemote, newSubject) {
    const { gitDir, url } = await createRemote({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    const subject = await newSubject(url);
    const clone = await subject.sync();

    await subject.fs.writeFile('/a.txt', 'a local\n');
    await pushOtherWriterCommit(gitDir, { files: { 'a.txt': 'a remote\n', 'b.txt': 'b remote\n' }, date: FIXED_DATE });
    const { remoteCommit: onto } = await stopAndCatch(subject);

    await subject.fs.writeFile('/a.txt', 'a merged\n');
    await subject.fs.writeFile('/e.txt', 'e\n');
    return { gitDir, subject, clone, onto };
}

// Hook that pushes an outside commit before the first push of a sync.
function pushBeforeFirstPush(gitDir, files, record) {
    return {
        when: 'receive-pack-discovery',
        nth: 1,
        run: async () => {
            record.tip = await pushOtherWriterCommit(gitDir, { files, date: FIXED_DATE });
        },
    };
}

// Defers /README.md (remote-modified) and /src/lib/util.js (remote-deleted)
// with writes made during a sync.
async function deferTwoPaths(gitDir, subject) {
    await pushOtherWriterCommit(gitDir, { files: { 'README.md': '# Remote\n' }, deletes: [ 'src/lib/util.js' ], date: FIXED_DATE });
    const deferring = await subject.sync({}, [ {
        when: 'upload-pack-post',
        nth: 1,
        vfsCalls: [
            { method: 'writeFile', args: [ '/README.md', '# During sync\n' ] },
            { method: 'writeFile', args: [ '/src/lib/util.js', 'during sync\n' ] },
        ],
    } ]);
    assertEqual('/README.md,/src/lib/util.js', deferring.deferred.slice().sort().join(','));
    return deferring;
}

async function assertDeferredResolved(gitDir, subject) {
    assertEqual('# During sync\n', await readRemoteText(gitDir, BRANCH, '/README.md'));
    assertEqual('during sync\n', await readRemoteText(gitDir, BRANCH, '/src/lib/util.js'));

    const status = await subject.status();
    assertEqual(0, status.deferred.length, 'status deferred');
    assertEqual(0, status.changes.length, 'status changes');
    assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(subject.fs)));
}

async function readCommitText(subject, oid) {
    const object = await subject.readObject(oid);
    assertEqual('commit', object?.type, `commit ${ oid }`);
    return new TextDecoder().decode(object.data);
}

function listConflictOids(conflicts) {
    return conflicts.flatMap((entry) => [ entry.baseOid, entry.localOid, entry.remoteOid ]).filter((oid) => oid !== null);
}

async function assertBlobsReadable(subject, oids, label) {
    for (const oid of oids) {
        assertEqual('blob', (await subject.readObject(oid))?.type, `${ label }: ${ oid }`);
    }
}

// Lists the index of a work tree after staging everything (ignored,
// untracked files stay out), keyed by VFS path.
async function listWorkTreeIndex(workDir) {
    await runGit([ 'add', '-A' ], { cwd: workDir });
    const { stdout } = await runGit([ 'ls-files', '-s', '-z' ], { cwd: workDir });
    const entries = new Map();

    for (const record of Buffer.from(stdout).toString('utf8').split('\0')) {
        if (record === '') {
            continue;
        }
        const tab = record.indexOf('\t');
        const [ mode, oid ] = record.slice(0, tab).split(' ');
        entries.set(`/${ record.slice(tab + 1) }`, { mode, oid });
    }

    return entries;
}

// Lists the leaf changes between two commits as `git diff-tree -r` reports
// them, in the shape of `diffCommits` entries (in git's order).
async function listRemoteDiff(gitDir, oldRev, newRev) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'diff-tree', '-r', '-z', '--no-renames', oldRev, newRev ]);
    const fields = Buffer.from(stdout).toString('utf8').split('\0');
    const changes = [];
    const statuses = { A: 'added', M: 'modified', D: 'deleted' };
    const orNull = (value, zero) => (value === zero ? null : value);

    for (let i = 0; i + 1 < fields.length; i += 2) {
        const [ oldMode, newMode, oldOid, newOid, letter ] = fields[i].slice(1).split(' ');
        assert(Object.hasOwn(statuses, letter), `unexpected diff-tree status ${ letter }`);

        changes.push({
            path: `/${ fields[i + 1] }`,
            status: statuses[letter],
            oldOid: orNull(oldOid, ZERO_OID),
            newOid: orNull(newOid, ZERO_OID),
            oldMode: orNull(oldMode, '000000'),
            newMode: orNull(newMode, '000000'),
        });
    }

    return changes;
}

function sortChanges(changes) {
    return changes.slice().sort((a, b) => compareUtf8(a.path, b.path) || compareUtf8(a.status, b.status));
}

// Rejects when `promise` has not settled within `ms`, so a read that waits
// for the workspace lock fails fast instead of deadlocking the sync.
async function resolveWithin(promise, ms, label) {
    let timer;
    const deadline = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${ label } did not resolve within ${ ms } ms`)), ms);
    });

    try {
        return await Promise.race([ promise, deadline ]);
    } finally {
        clearTimeout(timer);
    }
}

// Checks the UTF-8 pair's order without the implementation's comparator:
// UTF-8 bytes put U+FF61 before U+1F600, JavaScript's default sort does not.
function assertUtf8PairOrder(paths) {
    const first = paths.indexOf(UTF8_FIRST);
    const second = paths.indexOf(UTF8_SECOND);

    assert(first !== -1 && second !== -1, 'both UTF-8 order paths are listed');
    assert(first < second, `${ UTF8_FIRST } comes before ${ UTF8_SECOND }`);
    assertEqual(paths.join('\n'), paths.slice().sort(compareUtf8).join('\n'), 'paths are in UTF-8 order');
}

function assertNotFoundOid(oid, error, label) {
    assert(error, `${ label }: expected NotFound`);
    assertEqual('GitError', error.name, `${ label }: ${ error.message }`);
    assertEqual('NotFound', error.code, `${ label }: ${ error.message }`);
    assertEqual(oid, error.data?.oid, `${ label }: data.oid`);
}

// mulberry32: a small seeded generator, so property failures reproduce.
function createRandom(seed) {
    let state = seed >>> 0;

    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function pick(random, items) {
    return items[Math.floor(random() * items.length)];
}

function joinPath(directory, name) {
    return directory === '/' ? `/${ name }` : `${ directory }/${ name }`;
}

function isSameEntry(a, b) {
    return a?.oid === b?.oid && a?.mode === b?.mode;
}

// The property test leaves the ignore file and ignored names alone, so every
// VFS file it makes is tracked or wanted.
function isPlainPath(filePath) {
    return filePath !== '/.gitignore' && !filePath.endsWith('.log');
}

function listDirectories(filePaths) {
    const directories = new Set();
    for (const filePath of filePaths) {
        let index = filePath.indexOf('/', 1);
        while (index !== -1) {
            directories.add(filePath.slice(0, index));
            index = filePath.indexOf('/', index + 1);
        }
    }
    return Array.from(directories).sort();
}

function hasPathClash(files, filePath) {
    for (const other of files.keys()) {
        if (other.startsWith(`${ filePath }/`) || filePath.startsWith(`${ other }/`)) {
            return true;
        }
    }
    return false;
}

// An independent model of one sync's outcome when the caller takes the remote
// version of every conflicting path: starting from the remote tree, apply
// each local change unless the remote changed the same path (a conflict
// unless identical; deferred paths count as remote changes) or the change
// would put a file where the result has a directory, or the reverse (a
// conflict).
function predictSync(base, local, remote, deferred) {
    const final = new Map(remote);
    const conflicts = new Set();
    let identical = 0;
    let clashes = 0;

    const isRemoteChanged = (filePath) => deferred.has(filePath) || !isSameEntry(base.get(filePath), remote.get(filePath));
    const changed = Array.from(new Set([ ...base.keys(), ...local.keys() ]))
        .filter((filePath) => !isSameEntry(base.get(filePath), local.get(filePath)))
        .sort();

    for (const isDeletePass of [ true, false ]) {
        for (const filePath of changed) {
            const entry = local.get(filePath);
            if ((entry === undefined) !== isDeletePass) {
                continue;
            }

            if (isRemoteChanged(filePath)) {
                if (isSameEntry(entry, remote.get(filePath))) {
                    identical += 1;
                } else {
                    conflicts.add(filePath);
                }
            } else if (entry === undefined) {
                final.delete(filePath);
            } else if (hasPathClash(final, filePath)) {
                conflicts.add(filePath);
                clashes += 1;
            } else {
                final.set(filePath, entry);
            }
        }
    }

    return { final, conflicts, identical, clashes };
}

// Where a stop reports a conflicting path: at its highest proper ancestor
// that is a file in the remote or the local tree, else at the path itself
// ("reports each conflicting change once, where the two sides clash").
function toClashPoint(filePath, remote, local) {
    const segments = filePath.split('/').slice(1);
    for (let i = 1; i < segments.length; i += 1) {
        const ancestor = `/${ segments.slice(0, i).join('/') }`;
        if (remote.has(ancestor) || local.has(ancestor)) {
            return ancestor;
        }
    }
    return filePath;
}

// Resolves a stop as a caller taking the remote side would: removes each
// reported path, then writes the remote's files at it or below it.
async function takeRemoteVersions(subject, conflictPaths, remoteTree) {
    const { fs } = subject;

    for (const conflictPath of conflictPaths) {
        if (await exists(fs, conflictPath)) {
            await fs.rm(conflictPath, { recursive: true });
        }

        for (const [ filePath, { mode, oid } ] of remoteTree) {
            if (filePath !== conflictPath && !filePath.startsWith(`${ conflictPath }/`)) {
                continue;
            }
            const parent = filePath.slice(0, filePath.lastIndexOf('/'));
            if (parent !== '') {
                await fs.mkdir(parent, { recursive: true });
            }
            await fs.writeFile(filePath, (await subject.readObject(oid)).data);
            await fs.setExecutable(filePath, mode === '100755');
        }
    }
}

// One random agent operation on the VFS. Resolves the paths it touched.
async function applyRandomLocalOperation(vfs, random, label, nextName, record) {
    const files = Array.from((await listVfsFiles(vfs)).keys()).filter(isPlainPath).sort();
    const directories = listDirectories(files);
    const content = `${ label }\n`;

    let kind = pick(random, [ 'write', 'overwrite', 'rm', 'rename-file', 'rename-dir', 'mkdir', 'rm-dir', 'file-to-dir' ]);
    if (files.length === 0 || (directories.length === 0 && (kind === 'rename-dir' || kind === 'rm-dir'))) {
        kind = 'write';
    }
    record(`local-${ kind }`);

    const file = files.length > 0 ? pick(random, files) : null;
    const directory = directories.length > 0 ? pick(random, directories) : null;

    switch (kind) {
        case 'write': {
            const target = joinPath(pick(random, [ '/', ...directories ]), `${ nextName('f') }.txt`);
            await vfs.writeFile(target, content);
            return { touched: [], created: [ { path: target, content } ] };
        }
        case 'overwrite':
            await vfs.writeFile(file, content);
            return { touched: [ file ], created: [] };
        case 'rm':
            await vfs.rm(file);
            return { touched: [ file ], created: [] };
        case 'rename-file': {
            const target = joinPath(pick(random, [ '/', ...directories ]), `${ nextName('r') }.txt`);
            await vfs.rename(file, target);
            return { touched: [ file ], created: [] };
        }
        case 'rename-dir': {
            const parents = [ '/', ...directories ].filter((candidate) => candidate !== directory && !candidate.startsWith(`${ directory }/`));
            await vfs.rename(directory, joinPath(pick(random, parents), nextName('d')));
            return { touched: files.filter((candidate) => candidate.startsWith(`${ directory }/`)), created: [] };
        }
        case 'mkdir': {
            const target = joinPath(pick(random, [ '/', ...directories ]), nextName('d'));
            const inner = `${ target }/${ nextName('f') }.txt`;
            await vfs.mkdir(target);
            await vfs.writeFile(inner, content);
            return { touched: [], created: [ { path: inner, content } ] };
        }
        case 'rm-dir':
            await vfs.rm(directory, { recursive: true });
            return { touched: files.filter((candidate) => candidate.startsWith(`${ directory }/`)), created: [] };
        default: {
            // file-to-dir
            const inner = `${ file }/inner.txt`;
            await vfs.rm(file);
            await vfs.mkdir(file);
            await vfs.writeFile(inner, content);
            return { touched: [ file ], created: [ { path: inner, content } ] };
        }
    }
}

// Another writer's commit of 1 to 3 random changes, half of them on paths
// the agent touched this round. Resolves the VFS paths it changed.
async function pushRandomOtherWriterCommit(gitDir, random, options) {
    const { round, touched, created, nextName, record } = options;
    const tree = await listRemoteTree(gitDir, BRANCH);
    const paths = Array.from(tree.keys()).filter(isPlainPath).sort();
    const directories = listDirectories(paths);
    const overlapping = touched.filter((filePath) => tree.has(filePath) && isPlainPath(filePath));
    const used = [];
    const files = {};
    const deletes = [];

    const isFree = (filePath) => used.every((other) => other !== filePath && !other.startsWith(`${ filePath }/`) && !filePath.startsWith(`${ other }/`));
    const isUnderFile = (filePath) => paths.some((other) => filePath.startsWith(`${ other }/`));

    const count = 1 + Math.floor(random() * 3);
    for (let i = 0; i < count; i += 1) {
        const kind = pick(random, [ 'modify', 'modify', 'delete', 'add', 'mode', 'type-change' ]);
        const content = `remote r${ round } c${ i }\n`;

        if (kind === 'add') {
            let target;
            let addedContent = content;
            const candidates = created.filter((entry) => !tree.has(entry.path) && !isUnderFile(entry.path));
            const choice = random();
            if (candidates.length > 0 && choice < 0.4) {
                // The same path as a new local file, often with its content.
                const entry = pick(random, candidates);
                target = entry.path;
                addedContent = random() < 0.5 ? entry.content : content;
            } else if (candidates.length > 0 && choice < 0.7) {
                // A directory where the agent made a file.
                target = `${ pick(random, candidates).path }/${ nextName('o') }.txt`;
            } else {
                target = joinPath(pick(random, [ '/', ...directories ]), `${ nextName('o') }.txt`);
            }
            if (!isFree(target)) {
                continue;
            }
            used.push(target);
            files[target.slice(1)] = addedContent;
            record('remote-add');
            continue;
        }

        if (paths.length === 0) {
            continue;
        }
        const target = overlapping.length > 0 && random() < 0.5 ? pick(random, overlapping) : pick(random, paths);
        if (!isFree(target)) {
            continue;
        }
        used.push(target);
        record(`remote-${ kind }`);

        const gitPath = target.slice(1);
        const isExecutable = tree.get(target).mode === '100755';

        if (kind === 'modify') {
            files[gitPath] = isExecutable ? { content, isExecutable } : content;
        } else if (kind === 'delete') {
            deletes.push(gitPath);
        } else if (kind === 'mode') {
            const text = await readRemoteText(gitDir, BRANCH, target);
            files[gitPath] = isExecutable ? text : { content: text, isExecutable: true };
        } else {
            deletes.push(gitPath);
            files[`${ gitPath }/sub.txt`] = content;
        }
    }

    if (used.length === 0) {
        return [];
    }

    await pushOtherWriterCommit(gitDir, { files, deletes, date: FIXED_DATE });
    record('other-writer');
    return used;
}


/**
 * @typedef {Object} WorkspaceSubject
 * @property {Object} fs - The workspace's VFS
 * @property {function(Object=, Array=): Promise<Object>} sync -
 *   `sync(syncOptions, hooks)`. Each hook is `{ when, nth, run, vfsCalls }`:
 *   before forwarding the `nth` (1-based, or `'every'`) request of kind
 *   `when` (`'upload-pack-post'`, `'receive-pack-discovery'` or
 *   `'receive-pack-post'`) within this sync, the subject awaits `run()` (a
 *   Node-side function) and then the `vfsCalls` (`[{ method, args }]`) on
 *   the workspace `fs`. `run` receives `{ url, init }`; when it returns a
 *   `Response`, that answers the request instead of forwarding it.
 * @property {function(): Promise<Object>} status
 * @property {function(string=): Promise<string>} diff
 * @property {function(): Promise<Object>} prune
 * @property {function(): Promise<string[]>} check - The workspace
 *   invariant violations
 * @property {function(): Promise<Object[]>} listVersions - The
 *   workspace's `listVersions()`
 * @property {function(): Promise<Object>} createCheckpoint - The
 *   workspace's `createCheckpoint()`
 * @property {function(): Promise<Object[]>} listCheckpoints - The
 *   workspace's `listCheckpoints()`
 * @property {function(string[]): Promise<number>} deleteCheckpoints - The
 *   workspace's `deleteCheckpoints(commitOids)`
 * @property {function(string, Array=): Promise<Object>} restore -
 *   `restore(commitOid, hooks)`: the workspace's `restore(commitOid)`, with
 *   hooks as for `sync` applied to its requests; without hooks, the hooks
 *   of a running sync stay in place
 * @property {function(Array=): Promise<Object>} discard - `discard(hooks)`:
 *   the workspace's `discard()`, with hooks as for `restore`
 * @property {function(string, Object=, Array=): Promise<Object>} revert -
 *   `revert(commitOid, revertOptions, hooks)`: the workspace's
 *   `revert(commitOid, revertOptions)`, with hooks as for `restore`
 * @property {function(): Promise<string[]>} listShallow - The oids of the
 *   workspace's shallow record, in any order
 * @property {function(string): Promise<?{type: string, data: Uint8Array}>} readObject -
 *   An object from the workspace's own object store, or `null`
 * @property {function(string): Promise<?string>} readRef - A ref's oid from
 *   the workspace's own ref store, or `null`
 * @property {function(string, ?string, ?string): Promise<boolean>} updateRef -
 *   `refs.update(name, value, expected)` on the workspace's own ref store:
 *   a compare-and-swap that resolves whether it applied
 * @property {function(string): Promise<Object>} readCommitInfo - The
 *   workspace's `readCommitInfo(oid)`
 * @property {function(string): Promise<Object[]>} listFilesAt - The
 *   workspace's `listFilesAt(commitOid)`
 * @property {function(string): Promise<Uint8Array>} readBlob - The
 *   workspace's `readBlob(oid)`
 * @property {function(string, string): Promise<Object[]>} diffCommits - The
 *   workspace's `diffCommits(oldCommitOid, newCommitOid)`
 */

/**
 * Registers the shared workspace scenarios.
 * @param {Function} describe - The enclosing kixx-test `describe`
 * @param {function(Object): (WorkspaceSubject|Promise<WorkspaceSubject>)} makeSubject -
 *   Called with `{ url, branch, identity, options }`; returns a
 *   workspace over fresh storage. `options` holds `createWorkspace` options
 *   as data
 * @returns {void}
 */
export function workspaceScenarios(describe, makeSubject) {
    describe('workspace scenarios', ({ before, after, it }) => {
        let scratch;
        let server;
        let repoCount = 0;

        before(async () => {
            scratch = await makeScratchDirectory('ws-scenarios-');
            server = await startGitServer({ root: scratch });
        }, { timeout: 10000 });

        after(async () => {
            await server?.close();
            if (scratch) {
                await fsp.rm(scratch, { recursive: true, force: true });
            }
        });

        // `files` null creates an empty repository: no commits, no refs.
        async function createRemote(files, options) {
            repoCount += 1;
            const name = `repo${ repoCount }`;
            const { gitDir } = files === null
                ? await createEmptyBareRepo(scratch, name)
                : await createBareRepo(scratch, name, { ...options, files, date: FIXED_DATE });
            return { gitDir, url: `${ server.url }/${ name }.git` };
        }

        // The base fixture: BASE_FILES, then a commit adding the
        // .gitignore, so debug.log is tracked although ignored.
        async function createBaseRemote() {
            const remote = await createRemote(BASE_FILES);
            await pushOtherWriterCommit(remote.gitDir, { files: { '.gitignore': GITIGNORE }, date: FIXED_DATE });
            return remote;
        }

        async function cloneWorkTree(gitDir) {
            const workDir = path.join(await makeScratchDirectory('ws-work-'), 'work');
            await runGit([ 'clone', '-q', '--branch', BRANCH, `file://${ gitDir }`, workDir ]);
            return workDir;
        }

        function itChecked(name, fn, itOptions) {
            const { timeout = 30000 } = itOptions ?? {};

            it(name, async () => {
                const subjects = [];
                const context = {
                    createRemote,
                    createBaseRemote,
                    cloneWorkTree,
                    async newSubject(url, options) {
                        const subject = await makeSubject({ url, branch: BRANCH, identity: IDENTITY, options });
                        subjects.push(subject);
                        return subject;
                    },
                };

                await fn(context);

                for (const subject of subjects) {
                    assertEqual('', (await subject.check()).join('\n'));
                }
            }, { timeout });
        }

        // Evidence for the requirements Studio relies on, by scenario title:
        // - WFS-5, linear history and no force push: "keeps the remote history
        //   linear and every update a fast-forward", "replays and pushes when
        //   nothing conflicts", "gives up after 5 rejected pushes and changes
        //   nothing", and in git/commands/push.test.js "throws non-fast-forward
        //   when the chain reaches a shallow boundary first" and "throws
        //   Unsupported for a merge commit in the chain".
        // - WFS-6, conflict stop: "rejects with the diverged details and
        //   changes nothing" and the stop scenarios after it, through "rejects
        //   a pulled symlink before reporting a conflict".
        // - WFS-7, resolve onto: the "with onto" scenarios. OP5's rule: "with
        //   onto, rejects a stale onto before a missing one and changes
        //   nothing"; "with onto, measures conflicts from onto when the remote
        //   moves without a clash" (an unrelated move is replayed onto); "with
        //   onto, reports a clash after onto with onto as the base".
        // - WFS-9, lock-free reads: "answers every read while a sync holds the
        //   lock" and the commit-read scenarios from "lists and reads an
        //   earlier commit's files after two syncs, as git show does" through
        //   "rejects a pruned commit with NotFound naming the oid".
        // - WFS-8, version retention: from "records a version for a clone, a
        //   push and a pull, and none for a sync that changes nothing"
        //   through "records no version for a sync stopped by a conflict, and
        //   one for the resolving sync", and from "keeps every recorded
        //   version with its full tree, not the parents it never synced to"
        //   through "reports the pruned keys for a clone, a sync and prune()".
        //   Checkpoints are kept, capped and cleared by the scenarios from
        //   "stores a checkpoint of the draft's tracked and unignored files on
        //   the synced commit" through "deletes every checkpoint when a sync
        //   moves the synced commit, and keeps them otherwise".
        // - WFS-5 with checkpoints: "pushes one commit after checkpoints, and
        //   no checkpoint reaches the remote".
        // - WFS-8, undo, restore, discard and checkpoints read older versions:
        //   "restores an earlier commit and pushes its tree as one commit",
        //   and from "restores an earlier version's tree into the draft, and
        //   sync pushes it as one commit" through "runs restore and discard
        //   after a running sync, and answers reads during a restore"
        //   (STU-5, STU-6, CONT-9's restore).
        // - WFS-10, revert: from "reverts the latest pushed commit, and sync
        //   pushes one linear commit that undoes it" through "rejects revert
        //   before the first sync, and bad arguments with TypeError"; the
        //   planner's per-path and directory rules in revert.test.js.

        itChecked('clones the branch into the VFS by blob oid, with modes', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);

            const result = await subject.sync();
            const tip = await revParse(gitDir, BRANCH);
            const remoteTree = await listRemoteTree(gitDir, BRANCH);

            assertEqual(SYNC_RESULT_KEYS, Object.keys(result).sort().join(','), 'clone result keys');
            assertEqual(true, result.isCloned);
            assertEqual(tip, result.commit);
            assertEqual(null, result.previousCommit);
            assertEqual(false, result.isPushed);
            assertEqual(0, result.committed.length);
            assertEqual(remoteTree.size, result.pulled.length);
            assertEqual(0, result.deferred.length);
            assertEqual(0, result.replacedUntracked.length);

            assertEqual(describeEntries(remoteTree), describeEntries(await listVfsFiles(subject.fs)));
            assertEqual('100755', remoteTree.get('/bin/run.sh').mode);
            assertEqual(true, (await subject.fs.stat('/bin/run.sh')).isExecutable);
            assertEqual(false, (await subject.fs.stat('/src/main.js')).isExecutable);
            assertEqual('tracked log\n', await subject.fs.readFile('/debug.log', { encoding: 'utf8' }));

            const status = await subject.status();
            assertEqual(STATUS_KEYS, Object.keys(status).sort().join(','), 'status keys');
            assertEqual(BRANCH, status.branch);
            assertEqual(tip, status.commit);
            assertEqual(0, status.changes.length);
            assertEqual(0, status.deferred.length);
            assertEqual('', await subject.diff());
        });

        itChecked('exposes the workspace object and ref stores to the test subject', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const tip = await revParse(gitDir, BRANCH);

            assertEqual(tip, await subject.readRef(`refs/heads/${ BRANCH }`));
            assertEqual(tip, await subject.readRef(`refs/remotes/origin/${ BRANCH }`));
            assertEqual(null, await subject.readRef('refs/heads/missing'));

            const blob = await subject.readObject((await subject.fs.stat('/README.md')).oid);
            assertEqual('blob', blob.type);
            assertEqual('# Fixture\n', new TextDecoder().decode(blob.data));

            assertEqual('commit', (await subject.readObject(clone.commit)).type);
            assertEqual(null, await subject.readObject('0'.repeat(40)));
        });

        itChecked('reports added, modified and deleted paths, honoring .gitignore', async ({ createBaseRemote, newSubject }) => {
            const { url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/src/main.js', 'changed\n');
            await fs.writeFile('/README.md', '# Fixture\n');
            await fs.rm('/docs/guide/intro.md');
            await fs.rename('/src/lib/util.js', '/src/util2.js');
            await fs.rename('/bin', '/scripts');
            await fs.writeFile('/new.log', 'ignored\n');
            await fs.mkdir('/build');
            await fs.writeFile('/build/out.txt', 'ignored directory\n');
            await fs.writeFile('/debug.log', 'tracked but ignored, edited\n');

            const before = await subject.status();
            assertEqual([
                '/bin/run.sh deleted',
                '/debug.log modified',
                '/docs/guide/intro.md deleted',
                '/scripts/run.sh added',
                '/src/lib/util.js deleted',
                '/src/main.js modified',
                '/src/util2.js added',
            ].join('\n'), before.changes.map((change) => `${ change.path } ${ change.status }`).join('\n'));

            // Un-ignoring the build directory brings its files in.
            await fs.writeFile('/.gitignore', '*.log\n');
            const after = await subject.status();
            assertEqual([
                '/.gitignore modified',
                '/bin/run.sh deleted',
                '/build/out.txt added',
                '/debug.log modified',
                '/docs/guide/intro.md deleted',
                '/scripts/run.sh added',
                '/src/lib/util.js deleted',
                '/src/main.js modified',
                '/src/util2.js added',
            ].join('\n'), after.changes.map((change) => `${ change.path } ${ change.status }`).join('\n'));
            assertEqual(before.rev + 1, after.rev);
        });

        itChecked('produces a diff that git apply reproduces, whole or per directory', async ({ createBaseRemote, cloneWorkTree, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/src/main.js', 'console.log(1);\nconsole.log(two);\nconsole.log(3);\n');
            await fs.writeFile('/src/added.js', 'added\n');
            await fs.rm('/src/lib', { recursive: true });
            await fs.rename('/bin/run.sh', '/bin/start.sh');
            await fs.writeFile('/bin/start.sh', '#!/bin/sh\necho start\n');
            await fs.writeFile('/README.md', '# Fixture\nMore\n');
            await fs.writeFile('/ignored.log', 'not in the diff\n');

            const vfsFiles = await listVfsFiles(fs);
            vfsFiles.delete('/ignored.log');

            const fullDiff = await subject.diff();
            assert(fullDiff.includes('new file mode 100755\n'), 'the renamed executable keeps its mode');
            assert(!fullDiff.includes('ignored.log'), 'ignored files are not diffed');

            const fullWorkDir = await cloneWorkTree(gitDir);
            await runGit([ 'apply', '-' ], { cwd: fullWorkDir, input: fullDiff });
            assertEqual(describeEntries(vfsFiles), describeEntries(await listWorkTreeIndex(fullWorkDir)));

            // Only the /src changes, on top of the remote tree.
            const expected = await listRemoteTree(gitDir, BRANCH);
            for (const entryPath of Array.from(expected.keys())) {
                if (entryPath.startsWith('/src/')) {
                    expected.delete(entryPath);
                }
            }
            for (const [ entryPath, entry ] of vfsFiles) {
                if (entryPath.startsWith('/src/')) {
                    expected.set(entryPath, entry);
                }
            }

            const srcDiff = await subject.diff('/src');
            assert(!srcDiff.includes('README.md'), 'diff(/src) is limited to /src');
            const srcWorkDir = await cloneWorkTree(gitDir);
            await runGit([ 'apply', '-' ], { cwd: srcWorkDir, input: srcDiff });
            assertEqual(describeEntries(expected), describeEntries(await listWorkTreeIndex(srcWorkDir)));

            assertEqual('', await subject.diff('/docs'));
            assertEqual('', await subject.diff('/missing'));

            await fsp.rm(path.dirname(fullWorkDir), { recursive: true, force: true });
            await fsp.rm(path.dirname(srcWorkDir), { recursive: true, force: true });
        });

        itChecked('rejects status and diff before the first clone', async ({ createRemote, newSubject }) => {
            const { url } = await createRemote({ 'a.txt': 'a\n' });
            const subject = await newSubject(url);

            assertGitError('NotFound', 'not-cloned', await catchAsyncError(() => subject.status()));
            assertGitError('NotFound', 'not-cloned', await catchAsyncError(() => subject.diff()));
        });

        itChecked('refuses to clone into a non-empty VFS', async ({ createRemote, newSubject }) => {
            const { url } = await createRemote({ 'a.txt': 'a\n' });
            const subject = await newSubject(url);
            await subject.fs.writeFile('/local.txt', 'local\n');

            assertGitError('Conflict', 'workspace-not-empty', await catchAsyncError(() => subject.sync()));
            assertGitError('NotFound', 'not-cloned', await catchAsyncError(() => subject.status()));
            assertEqual('local.txt', (await subject.fs.readdir('/')).join(','));
        });

        itChecked('creates the branch on an empty remote from an empty VFS', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote(null);
            const subject = await newSubject(url);

            const result = await subject.sync();
            const tip = await revParse(gitDir, BRANCH);

            assertEqual(SYNC_RESULT_KEYS, Object.keys(result).sort().join(','), 'result keys');
            assertEqual(true, result.isCloned);
            assertEqual(true, result.isPushed);
            assertEqual(tip, result.commit);
            assertEqual(null, result.previousCommit);
            assertEqual(1, result.attempts);
            assertEqual(0, result.committed.length);
            assertEqual(0, result.pulled.length);
            assertEqual(0, result.pruned.versionsDropped);

            assertEqual(EMPTY_TREE_OID, await revParse(gitDir, `${ BRANCH }^{tree}`));
            assertEqual('', await readCommitField(gitDir, BRANCH, '%P'));
            assertEqual('Initial commit', await readCommitField(gitDir, BRANCH, '%B'));
            await fsckStrict(gitDir);
            await assertOnlyBranchRef(gitDir);

            assertEqual(`ref: refs/heads/${ BRANCH }`, await subject.readRef('HEAD'));
            assertEqual(tip, await subject.readRef(`refs/heads/${ BRANCH }`));
            assertEqual(tip, await subject.readRef(`refs/remotes/origin/${ BRANCH }`));

            const status = await subject.status();
            assertEqual(tip, status.commit);
            assertEqual(0, status.changes.length);
        });

        itChecked('pushes the draft as the first commit of an empty remote, leaving ignored files untracked', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote(null);
            const subject = await newSubject(url);
            const { fs } = subject;
            await fs.writeFile('/README.md', '# Draft\n');
            await fs.mkdir('/bin');
            await fs.mkdir('/src/lib', { recursive: true });
            await fs.writeFile('/bin/run.sh', '#!/bin/sh\n');
            await fs.setExecutable('/bin/run.sh', true);
            await fs.writeFile('/src/lib/util.js', 'util\n');
            await fs.writeFile('/.gitignore', '*.log\n');
            await fs.writeFile('/debug.log', 'ignored\n');

            const result = await subject.sync();
            const tip = await revParse(gitDir, BRANCH);
            const vfsFiles = await listVfsFiles(fs);

            assertEqual(true, result.isCloned);
            assertEqual(true, result.isPushed);
            assertEqual(tip, result.commit);
            assertEqual([
                '/.gitignore added',
                '/README.md added',
                '/bin/run.sh added',
                '/src/lib/util.js added',
            ].join(','), result.committed.map((change) => `${ change.path } ${ change.status }`).join(','));

            assertEqual(describeEntries(withoutPaths(vfsFiles, [ '/debug.log' ])), describeEntries(await listRemoteTree(gitDir, BRANCH)));
            assertEqual('100755', (await listRemoteTree(gitDir, BRANCH)).get('/bin/run.sh').mode);
            assertEqual('ignored\n', await readText(fs, '/debug.log'));
            assertEqual([
                'Initial commit',
                '',
                'A .gitignore',
                'A README.md',
                'A bin/run.sh',
                'A src/lib/util.js',
            ].join('\n'), await readCommitField(gitDir, BRANCH, '%B'));
            assertEqual(`${ IDENTITY.name } <${ IDENTITY.email }>`, await readCommitField(gitDir, BRANCH, '%an <%ae>'));
            await fsckStrict(gitDir);
            await assertOnlyBranchRef(gitDir);

            const status = await subject.status();
            assertEqual(0, status.changes.length);
            assertEqual(0, status.deferred.length);

            // The first prune keeps the root commit and adds no shallow
            // boundary.
            const pruned = await subject.prune();
            assertEqual(0, pruned.shallowAdded);
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listStoredTree(subject, tip)));
        });

        itChecked('pushes and pulls normally after creating the branch on an empty remote', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote(null);
            const subject = await newSubject(url);
            await subject.fs.writeFile('/a.txt', 'a\n');
            const first = await subject.sync();

            const second = await syncEdits(subject, { '/a.txt': 'a local\n' });
            assertEqual(true, second.isPushed);
            assertEqual(first.commit, await readCommitField(gitDir, BRANCH, '%P'));

            const otherTip = await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'b\n' }, date: FIXED_DATE });
            const third = await subject.sync();
            assertEqual(otherTip, third.commit);
            assertEqual('/b.txt added', third.pulled.map((change) => `${ change.path } ${ change.status }`).join(','));
            assertEqual('b\n', await readText(subject.fs, '/b.txt'));

            const parents = await listParents(gitDir, BRANCH);
            assertEqual(3, parents.length);
            assertLinearHistory(parents);
            assertEqual(first.commit, parents[2].join(','));
            const merges = await runGit([ '--git-dir', gitDir, 'rev-list', '--count', '--min-parents=2', BRANCH ]);
            assertEqual('0', Buffer.from(merges.stdout).toString('utf8').trim());
            await fsckStrict(gitDir);
            assertEqual(0, (await subject.status()).changes.length);
        });

        itChecked('keeps a write made during the initial push as a local change', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote(null);
            const subject = await newSubject(url);
            await subject.fs.writeFile('/a.txt', 'a\n');

            const result = await subject.sync({}, [ {
                when: 'receive-pack-post',
                nth: 1,
                vfsCalls: [ { method: 'writeFile', args: [ '/during.txt', 'during\n' ] } ],
            } ]);

            assertEqual('/a.txt', Array.from((await listRemoteTree(gitDir, BRANCH)).keys()).join(','));
            assertEqual(result.commit, (await subject.status()).commit);
            assertEqual('/during.txt added', (await subject.status()).changes.map((change) => `${ change.path } ${ change.status }`).join(','));

            const next = await subject.sync();
            assertEqual(true, next.isPushed);
            assertEqual('during\n', await readRemoteText(gitDir, BRANCH, '/during.txt'));
            assertEqual(0, (await subject.status()).changes.length);
        });

        itChecked('rejects branch-not-found when the remote has only other branches', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'x.txt': 'x\n' }, { branch: 'other' });
            const subject = await newSubject(url);

            assertGitError('NotFound', 'branch-not-found', await catchAsyncError(() => subject.sync()));
            await assertFirstSyncFailedCleanly(subject, '');
            const { stdout } = await runGit([ '--git-dir', gitDir, 'for-each-ref', '--format=%(refname)' ]);
            assertEqual('refs/heads/other', Buffer.from(stdout).toString('utf8').trim());
        });

        itChecked('rejects workspace-not-empty with a remote-not-empty cause when a non-empty VFS meets a remote with the branch', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n' });
            const tip = await revParse(gitDir, BRANCH);
            const subject = await newSubject(url);
            await subject.fs.writeFile('/local.txt', 'local\n');
            const before = describeEntries(await listVfsFiles(subject.fs));

            const error = await catchAsyncError(() => subject.sync());

            assertGitError('Conflict', 'workspace-not-empty', error);
            assertGitError('PushRejected', 'remote-not-empty', error.cause);
            assertEqual(tip, error.cause.data.actual);
            await assertFirstSyncFailedCleanly(subject, before);
            assertEqual(tip, await revParse(gitDir, BRANCH));
        });

        itChecked('rejects remote-not-empty when another writer creates the branch first, then clones', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote(null);
            const subject = await newSubject(url);
            const record = {};

            const error = await catchAsyncError(() => subject.sync({}, [ {
                when: 'receive-pack-discovery',
                nth: 1,
                run: async () => {
                    record.tip = await pushFirstCommit(gitDir, { 'theirs.txt': 'theirs\n' });
                },
            } ]));

            assertGitError('PushRejected', 'remote-not-empty', error);
            assertEqual(record.tip, error.data.actual);
            await assertFirstSyncFailedCleanly(subject, '');
            assertEqual(record.tip, await revParse(gitDir, BRANCH));

            const clone = await subject.sync();
            assertEqual(true, clone.isCloned);
            assertEqual(false, clone.isPushed);
            assertEqual(record.tip, clone.commit);
            assertEqual('theirs\n', await readText(subject.fs, '/theirs.txt'));
        });

        itChecked('adopts an initial commit whose push response was lost', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote(null);
            const subject = await newSubject(url);
            await subject.fs.writeFile('/a.txt', 'a\n');

            const lost = await catchAsyncError(() => subject.sync({}, [ loseReceivePackResponse() ]));
            assertGitError('HttpError', undefined, lost);
            assertEqual(502, lost.data.status);
            await assertFirstSyncFailedCleanly(subject, describeEntries(await listVfsFiles(subject.fs)));
            const tip = await revParse(gitDir, BRANCH);

            const result = await subject.sync();

            assertEqual(true, result.isCloned);
            assertEqual(false, result.isPushed);
            assertEqual(tip, result.commit);
            assertEqual(1, result.attempts);
            assertEqual(tip, await subject.readRef(`refs/heads/${ BRANCH }`));
            assertEqual(tip, await subject.readRef(`refs/remotes/origin/${ BRANCH }`));
            assertEqual(`ref: refs/heads/${ BRANCH }`, await subject.readRef('HEAD'));
            assertEqual(tip, (await subject.status()).commit);
            assertEqual(0, (await subject.status()).changes.length);
            assertEqual(tip, await revParse(gitDir, BRANCH));
            await assertOnlyBranchRef(gitDir);
        });

        itChecked('adopts a lost initial commit and pushes a child when the VFS changed after the lost push', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote(null);
            const subject = await newSubject(url);
            await subject.fs.writeFile('/a.txt', 'a\n');
            await catchAsyncError(() => subject.sync({}, [ loseReceivePackResponse() ]));
            const lostTip = await revParse(gitDir, BRANCH);

            await subject.fs.writeFile('/a.txt', 'a changed\n');
            const result = await subject.sync();

            assertEqual(true, result.isCloned);
            assertEqual(true, result.isPushed);
            assertEqual(null, result.previousCommit);
            assertEqual(1, result.attempts);
            assertEqual('/a.txt modified', result.committed.map((change) => `${ change.path } ${ change.status }`).join(','));
            assertEqual(result.commit, await revParse(gitDir, BRANCH));
            assertEqual(`${ result.commit },${ lostTip }|${ lostTip }`, (await listParents(gitDir, BRANCH)).map((line) => line.join(',')).join('|'));
            assertEqual('a changed\n', await readRemoteText(gitDir, BRANCH, '/a.txt'));
            assertEqual('Update 1 file\n\nM a.txt', await readCommitField(gitDir, BRANCH, '%B'));
            await fsckStrict(gitDir);
            await assertOnlyBranchRef(gitDir);
            await assertSyncedAt(subject, result.commit);
        });

        itChecked('adopts a lost initial commit and pushes an added file as a child', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote(null);
            const subject = await newSubject(url);
            await subject.fs.writeFile('/a.txt', 'a\n');
            await catchAsyncError(() => subject.sync({}, [ loseReceivePackResponse() ]));
            const lostTip = await revParse(gitDir, BRANCH);

            await subject.fs.writeFile('/b.txt', 'b\n');
            const result = await subject.sync();

            assertEqual(true, result.isPushed);
            assertEqual('/b.txt added', result.committed.map((change) => `${ change.path } ${ change.status }`).join(','));
            const parents = await listParents(gitDir, BRANCH);
            assertLinearHistory(parents);
            assertEqual(`${ result.commit },${ lostTip }|${ lostTip }`, parents.map((line) => line.join(',')).join('|'));
            assertEqual('/a.txt,/b.txt', Array.from((await listRemoteTree(gitDir, BRANCH)).keys()).join(','));
            await fsckStrict(gitDir);
            await assertSyncedAt(subject, result.commit);

            // The workspace syncs on as if it had synced normally.
            await subject.fs.writeFile('/c.txt', 'c\n');
            const next = await subject.sync();
            assertEqual(true, next.isPushed);
            assertEqual(result.commit, next.previousCommit);
            assertEqual('c\n', await readRemoteText(gitDir, BRANCH, '/c.txt'));
            await assertSyncedAt(subject, next.commit);
        });

        itChecked('adopts a lost initial commit and pushes a deletion and a modification as one child', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote(null);
            const subject = await newSubject(url);
            await subject.fs.writeFile('/a.txt', 'a\n');
            await subject.fs.writeFile('/b.txt', 'b\n');
            await catchAsyncError(() => subject.sync({}, [ loseReceivePackResponse() ]));
            const lostTip = await revParse(gitDir, BRANCH);

            await subject.fs.rm('/a.txt');
            await subject.fs.writeFile('/b.txt', 'b changed\n');
            const result = await subject.sync({ message: 'Fix the draft' });

            assertEqual(true, result.isPushed);
            assertEqual('/a.txt deleted,/b.txt modified', result.committed.map((change) => `${ change.path } ${ change.status }`).join(','));
            assertEqual(`${ result.commit },${ lostTip }|${ lostTip }`, (await listParents(gitDir, BRANCH)).map((line) => line.join(',')).join('|'));
            assertEqual('/b.txt', Array.from((await listRemoteTree(gitDir, BRANCH)).keys()).join(','));
            assertEqual('b changed\n', await readRemoteText(gitDir, BRANCH, '/b.txt'));
            assertEqual('Fix the draft', await readCommitField(gitDir, BRANCH, '%B'));
            await fsckStrict(gitDir);
            await assertSyncedAt(subject, result.commit);
        });

        itChecked('rejects workspace-not-empty after a lost initial push when another writer built on it', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote(null);
            const subject = await newSubject(url);
            await subject.fs.writeFile('/a.txt', 'a\n');
            await catchAsyncError(() => subject.sync({}, [ loseReceivePackResponse() ]));
            const theirs = await pushOtherWriterCommit(gitDir, { files: { 'theirs.txt': 'theirs\n' }, date: FIXED_DATE });

            const before = describeEntries(await listVfsFiles(subject.fs));
            const error = await catchAsyncError(() => subject.sync());

            assertGitError('Conflict', 'workspace-not-empty', error);
            assertGitError('PushRejected', 'remote-not-empty', error.cause);
            assertEqual(theirs, error.cause.data.actual);
            await assertFirstSyncFailedCleanly(subject, before);
            assertEqual(theirs, await revParse(gitDir, BRANCH));
        });

        itChecked('leaves no refs when the push of a child of an adopted commit fails', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote(null);
            const subject = await newSubject(url);
            await subject.fs.writeFile('/a.txt', 'a\n');
            await catchAsyncError(() => subject.sync({}, [ loseReceivePackResponse() ]));
            const lostTip = await revParse(gitDir, BRANCH);
            await subject.fs.writeFile('/b.txt', 'b\n');
            const before = describeEntries(await listVfsFiles(subject.fs));
            const record = {};

            // The second discovery is pushBranch's, after the adoption.
            const error = await catchAsyncError(() => subject.sync({}, [ {
                when: 'receive-pack-discovery',
                nth: 2,
                run: async () => {
                    record.tip = await pushOtherWriterCommit(gitDir, { files: { 'theirs.txt': 'theirs\n' }, date: FIXED_DATE });
                },
            } ]));

            assertGitError('PushRejected', 'remote-moved', error);
            assertEqual(lostTip, error.data.expected);
            assertEqual(record.tip, error.data.actual);
            await assertFirstSyncFailedCleanly(subject, before);
            assertEqual(record.tip, await revParse(gitDir, BRANCH));
        });

        itChecked('uses the message and identity given to the first sync of an empty remote', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote(null);
            const subject = await newSubject(url);
            await subject.fs.writeFile('/a.txt', 'a\n');

            await subject.sync({ message: 'Start the site', identity: { name: 'Other Person', email: 'other@example.com' } });

            assertEqual('Start the site', await readCommitField(gitDir, BRANCH, '%B'));
            assertEqual('Other Person <other@example.com>|Other Person <other@example.com>', await readCommitField(gitDir, BRANCH, '%an <%ae>|%cn <%ce>'));
        });

        itChecked('refuses a symlink, then clones once the remote removes it', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n', 'dir/link': { symlink: '../a.txt' } });
            const subject = await newSubject(url);

            const error = await catchAsyncError(() => subject.sync());
            assertGitError('Unsupported', 'symlink', error);
            assertEqual('/dir/link', error.data.path);
            assertEqual(0, (await subject.fs.readdir('/')).length);
            assertGitError('NotFound', 'not-cloned', await catchAsyncError(() => subject.status()));

            await pushOtherWriterCommit(gitDir, { deletes: [ 'dir/link' ], date: FIXED_DATE });
            const result = await subject.sync();

            assertEqual(true, result.isCloned);
            assertEqual(await revParse(gitDir, BRANCH), result.commit);
            assertEqual('a.txt', (await subject.fs.readdir('/')).join(','));
        });

        itChecked('refuses a submodule, then clones once the remote removes it', async ({ createRemote, newSubject }) => {
            const gitlinkOid = 'a'.repeat(40);
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n' }, { gitlinks: { 'vendor/sub': gitlinkOid } });
            const subject = await newSubject(url);

            const error = await catchAsyncError(() => subject.sync());
            assertGitError('Unsupported', 'submodule', error);
            assertEqual('/vendor/sub', error.data.path);
            assertEqual(0, (await subject.fs.readdir('/')).length);

            await pushOtherWriterCommit(gitDir, { deletes: [ 'vendor/sub' ], date: FIXED_DATE });
            assertEqual(true, (await subject.sync()).isCloned);
            assertEqual('a.txt', (await subject.fs.readdir('/')).join(','));
        });

        itChecked('keeps writes made during the clone, deferring paths the remote has', async ({ createRemote, newSubject }) => {
            const { url } = await createRemote({ 'a.txt': 'remote a\n', 'b.txt': 'remote b\n' });
            const subject = await newSubject(url);

            const result = await subject.sync({}, [ {
                when: 'upload-pack-post',
                nth: 1,
                vfsCalls: [
                    { method: 'writeFile', args: [ '/a.txt', 'local a\n' ] },
                    { method: 'writeFile', args: [ '/local.txt', 'local\n' ] },
                ],
            } ]);

            assertEqual(true, result.isCloned);
            assertEqual('/a.txt', result.deferred.join(','));
            assertEqual('local a\n', await subject.fs.readFile('/a.txt', { encoding: 'utf8' }));
            assertEqual('remote b\n', await subject.fs.readFile('/b.txt', { encoding: 'utf8' }));
            assertEqual('local\n', await subject.fs.readFile('/local.txt', { encoding: 'utf8' }));

            const status = await subject.status();
            assertEqual('/a.txt modified,/local.txt added', status.changes.map((change) => `${ change.path } ${ change.status }`).join(','));
            assertEqual('/a.txt', status.deferred.join(','));
        });

        itChecked('pushes local adds, edits, deletes, renames and executable edits', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/new.txt', 'new\n');
            await fs.writeFile('/src/main.js', 'changed\n');
            await fs.rm('/README.md');
            await fs.rename('/src/lib/util.js', '/src/util.js');
            await fs.rename('/docs', '/manual');
            await fs.writeFile('/bin/run.sh', '#!/bin/sh\necho changed\n');
            await fs.writeFile('/ignored.log', 'not pushed\n');

            const result = await subject.sync();
            const tip = await revParse(gitDir, BRANCH);

            assertEqual(false, result.isCloned);
            assertEqual(true, result.isPushed);
            assertEqual(1, result.attempts);
            assertEqual(tip, result.commit);
            assertEqual(clone.commit, result.previousCommit);
            assertEqual(clone.commit, await readCommitField(gitDir, tip, '%P'));
            assertEqual([
                '/README.md deleted',
                '/bin/run.sh modified',
                '/docs/guide/intro.md deleted',
                '/manual/guide/intro.md added',
                '/new.txt added',
                '/src/lib/util.js deleted',
                '/src/main.js modified',
                '/src/util.js added',
            ].join('\n'), describeChanges(result.committed));
            assertEqual(0, result.pulled.length);
            assertEqual(0, result.deferred.length);

            const remoteTree = await listRemoteTree(gitDir, BRANCH);
            assertEqual(describeEntries(withoutPaths(await listVfsFiles(fs), [ '/ignored.log' ])), describeEntries(remoteTree));
            assertEqual('100755', remoteTree.get('/bin/run.sh').mode);
            await fsckStrict(gitDir);

            assertEqual([
                'Update 8 files',
                '',
                'D README.md',
                'M bin/run.sh',
                'D docs/guide/intro.md',
                'A manual/guide/intro.md',
                'A new.txt',
                'D src/lib/util.js',
                'M src/main.js',
                'A src/util.js',
            ].join('\n'), await readCommitField(gitDir, tip, '%B'));
            assertEqual(`${ IDENTITY.name } <${ IDENTITY.email }>|${ IDENTITY.name } <${ IDENTITY.email }>`, await readCommitField(gitDir, tip, '%an <%ae>|%cn <%ce>'));
            assertEqual(0, (await subject.status()).changes.length);

            // The message and identity overrides.
            await fs.writeFile('/new.txt', 'again\n');
            const override = await subject.sync({ message: 'Custom message', identity: { name: 'Other Person', email: 'other@example.com' } });
            assertEqual('/new.txt modified', describeChanges(override.committed));
            assertEqual('Custom message', await readCommitField(gitDir, BRANCH, '%B'));
            assertEqual('Other Person <other@example.com>|Other Person <other@example.com>', await readCommitField(gitDir, BRANCH, '%an <%ae>|%cn <%ce>'));

            // One changed file is singular.
            await fs.writeFile('/new.txt', 'third\n');
            await subject.sync();
            assertEqual('Update 1 file\n\nM new.txt', await readCommitField(gitDir, BRANCH, '%B'));

            // Nothing to push.
            const idle = await subject.sync();
            assertEqual(false, idle.isPushed);
            assertEqual(0, idle.attempts);
            assertEqual(await revParse(gitDir, BRANCH), idle.commit);
            assertEqual(idle.previousCommit, idle.commit);
        });

        itChecked('pushes an executable flag set and cleared through the VFS', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const { fs } = subject;
            const oid = (await fs.stat('/src/main.js')).oid;

            await fs.setExecutable('/src/main.js', true);
            assertEqual('/src/main.js modified', describeChanges((await subject.status()).changes));

            const set = await subject.sync();
            assertEqual(true, set.isPushed);
            assertEqual('/src/main.js modified', describeChanges(set.committed));
            assertEqual('100755', (await listRemoteTree(gitDir, BRANCH)).get('/src/main.js').mode);
            assertEqual(oid, (await listRemoteTree(gitDir, BRANCH)).get('/src/main.js').oid);

            await fs.setExecutable('/src/main.js', false);
            const cleared = await subject.sync();
            assertEqual(true, cleared.isPushed);
            assertEqual('100644', (await listRemoteTree(gitDir, BRANCH)).get('/src/main.js').mode);
            assertEqual(0, (await subject.status()).changes.length);
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));
            await fsckStrict(gitDir);
        });

        itChecked('pushes a directory replaced by a file and a file replaced by a directory', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const { fs } = subject;

            await fs.rm('/docs', { recursive: true });
            await fs.writeFile('/docs', 'docs is now a file\n');
            await fs.rm('/README.md');
            await fs.mkdir('/README.md');
            await fs.writeFile('/README.md/part.md', 'part\n');

            const result = await subject.sync();

            assertEqual(true, result.isPushed);
            assertEqual([
                '/README.md deleted',
                '/README.md/part.md added',
                '/docs added',
                '/docs/guide/intro.md deleted',
            ].join('\n'), describeChanges(result.committed));
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));
            await fsckStrict(gitDir);
        });

        itChecked('pulls adds, edits, deletes, type changes and mode changes', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();

            const tip = await pushOtherWriterCommit(gitDir, {
                deletes: [ 'README.md', 'src/lib', 'docs/guide/intro.md' ],
                files: {
                    'added.txt': 'added\n',
                    'src/main.js': { content: 'remote main\n', isExecutable: true },
                    'src/lib': 'lib is now a file\n',
                    'README.md/part.md': 'part\n',
                    'bin/run.sh': '#!/bin/sh\necho run\n',
                },
                date: FIXED_DATE,
            });

            const result = await subject.sync();

            assertEqual(tip, result.commit);
            assertEqual(clone.commit, result.previousCommit);
            assertEqual(false, result.isPushed);
            assertEqual(0, result.attempts);
            assertEqual(0, result.committed.length);
            assertEqual([
                '/README.md deleted',
                '/README.md/part.md added',
                '/added.txt added',
                '/bin/run.sh modified',
                '/docs/guide/intro.md deleted',
                '/src/lib added',
                '/src/lib/util.js deleted',
                '/src/main.js modified',
            ].join('\n'), describeChanges(result.pulled));
            assertEqual(tip, await revParse(gitDir, BRANCH));

            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(subject.fs)));
            assertEqual(false, (await subject.fs.stat('/bin/run.sh')).isExecutable);
            assertEqual(true, (await subject.fs.stat('/src/main.js')).isExecutable);
            assertEqual(false, await exists(subject.fs, '/docs'), 'directories emptied by remote deletions are removed');
            assertEqual(0, (await subject.status()).changes.length);
        });

        for (const when of [ 'receive-pack-discovery', 'receive-pack-post' ]) {
            itChecked(`replays onto a remote that moved at ${ when }`, async ({ createBaseRemote, newSubject }) => {
                const { gitDir, url } = await createBaseRemote();
                const subject = await newSubject(url);
                await subject.sync();

                await subject.fs.writeFile('/src/main.js', 'local\n');
                let otherTip = null;

                const result = await subject.sync({}, [ {
                    when,
                    nth: 1,
                    run: async () => {
                        otherTip = await pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'other\n' }, date: FIXED_DATE });
                    },
                } ]);
                const tip = await revParse(gitDir, BRANCH);

                assertEqual(2, result.attempts);
                assertEqual(true, result.isPushed);
                assertEqual(tip, result.commit);
                assertEqual(otherTip, await readCommitField(gitDir, tip, '%P'));
                assertEqual('/src/main.js modified', describeChanges(result.committed));
                assertEqual('/other.txt added', describeChanges(result.pulled));
                assertEqual('other\n', await readText(subject.fs, '/other.txt'));
                assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(subject.fs)));
                assertEqual(`${ IDENTITY.name }|${ IDENTITY.name }`, await readCommitField(gitDir, tip, '%an|%cn'));
                await fsckStrict(gitDir);
            });
        }

        itChecked('gives up after 5 rejected pushes and changes nothing', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();

            await subject.fs.writeFile('/src/main.js', 'local\n');
            const statusBefore = await subject.status();
            const filesBefore = describeEntries(await listVfsFiles(subject.fs));
            let pushes = 0;

            const error = await catchAsyncError(() => subject.sync({}, [ {
                when: 'receive-pack-discovery',
                nth: 'every',
                run: async () => {
                    pushes += 1;
                    await pushOtherWriterCommit(gitDir, { files: { [`other-${ pushes }.txt`]: `${ pushes }\n` }, date: FIXED_DATE });
                },
            } ]));

            assertGitError('PushRejected', 'retries-exhausted', error);
            assertEqual(5, error.data.attempts);
            assertEqual(5, pushes);
            assertEqual(filesBefore, describeEntries(await listVfsFiles(subject.fs)));

            const statusAfter = await subject.status();
            assertEqual(statusBefore.commit, statusAfter.commit);
            assertEqual(describeChanges(statusBefore.changes), describeChanges(statusAfter.changes));

            const result = await subject.sync();
            assertEqual(1, result.attempts);
            assertEqual('/src/main.js modified', describeChanges(result.committed));
            assertEqual(5, result.pulled.length);
            assertEqual('5\n', await readText(subject.fs, '/other-5.txt'));
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(subject.fs)));
        });

        itChecked('keeps the remote history linear and every update a fast-forward', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();

            // git records every update of the branch and refuses a forced one
            // or a deletion.
            await runGit([ '--git-dir', gitDir, 'config', 'core.logAllRefUpdates', 'always' ]);
            await runGit([ '--git-dir', gitDir, 'config', 'receive.denyNonFastForwards', 'true' ]);
            await runGit([ '--git-dir', gitDir, 'config', 'receive.denyDeletes', 'true' ]);

            const subject = await newSubject(url);
            const { fs } = subject;
            await subject.sync();

            // A local edit pushed on an unmoved remote.
            await fs.writeFile('/one.txt', 'one\n');
            const unmoved = await subject.sync();
            assertEqual(true, unmoved.isPushed);
            assertEqual(1, unmoved.attempts);

            // A local edit replayed on a remote that moved before the sync.
            const movedTip = await pushOtherWriterCommit(gitDir, { files: { 'other-1.txt': '1\n' }, date: FIXED_DATE });
            await fs.writeFile('/two.txt', 'two\n');
            const replayed = await subject.sync();
            assertEqual(true, replayed.isPushed);
            assertEqual(movedTip, await readCommitField(gitDir, BRANCH, '%P'));

            // A push raced by another writer: two attempts.
            await fs.writeFile('/three.txt', 'three\n');
            const raced = {};
            const retried = await subject.sync({}, [ pushBeforeFirstPush(gitDir, { 'other-2.txt': '2\n' }, raced) ]);
            assertEqual(2, retried.attempts);
            assertEqual(raced.tip, await readCommitField(gitDir, BRANCH, '%P'));

            // A pull with no local change.
            const pulledTip = await pushOtherWriterCommit(gitDir, { files: { 'other-3.txt': '3\n' }, date: FIXED_DATE });
            const pulled = await subject.sync();
            assertEqual(false, pulled.isPushed);
            assertEqual(pulledTip, pulled.commit);

            // A conflict that stops, adding no reflog entry, then its
            // resolution with onto.
            await fs.writeFile('/src/main.js', 'local main\n');
            await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote main\n' }, date: FIXED_DATE });
            const reflogBeforeStop = await listReflog(gitDir);
            const stopped = await stopAndCatch(subject);
            assertEqual(reflogBeforeStop.join(','), (await listReflog(gitDir)).join(','), 'the stopped sync added no reflog entry');

            await fs.writeFile('/src/main.js', 'merged main\n');
            const resolved = await subject.sync({ onto: stopped.remoteCommit });
            assertEqual(true, resolved.isPushed);
            assertEqual(stopped.remoteCommit, await readCommitField(gitDir, BRANCH, '%P'));

            // A resolution with onto while the remote moves without a clash:
            // it is replayed onto the newer tip (OP5).
            await fs.writeFile('/README.md', 'local readme\n');
            await pushOtherWriterCommit(gitDir, { files: { 'README.md': 'remote readme\n' }, date: FIXED_DATE });
            const second = await stopAndCatch(subject);
            await fs.writeFile('/README.md', 'merged readme\n');
            const outside = {};
            const replayedResolution = await subject.sync({ onto: second.remoteCommit }, [ pushBeforeFirstPush(gitDir, { 'other-4.txt': '4\n' }, outside) ]);
            assertEqual(2, replayedResolution.attempts);
            assertEqual(outside.tip, await readCommitField(gitDir, BRANCH, '%P'));
            assertEqual('merged readme\n', await readRemoteText(gitDir, BRANCH, '/README.md'));

            await assertFastForwardHistory(gitDir);
            await assertOnlyBranchRef(gitDir);
            await fsckStrict(gitDir);
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));
        }, { timeout: 60000 });

        itChecked('keeps writes made while fetching and defers the paths they touch', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const { fs } = subject;

            await pushOtherWriterCommit(gitDir, {
                files: {
                    'src/main.js': 'remote main\n',
                    'README.md': '# Remote\n',
                    'docs/guide/new.md': 'remote new\n',
                },
                date: FIXED_DATE,
            });
            await fs.writeFile('/local.txt', 'local\n');

            const result = await subject.sync({}, [ {
                when: 'upload-pack-post',
                nth: 1,
                vfsCalls: [
                    { method: 'writeFile', args: [ '/unrelated.txt', 'unrelated\n' ] },
                    { method: 'writeFile', args: [ '/src/main.js', 'during sync\n' ] },
                    { method: 'rm', args: [ '/README.md' ] },
                    { method: 'rename', args: [ '/docs', '/docs2' ] },
                ],
            } ]);

            assertEqual(true, result.isPushed);
            assertEqual('/local.txt added', describeChanges(result.committed));
            assertEqual('/README.md,/docs/guide/new.md,/src/main.js', result.deferred.slice().sort().join(','));
            assertEqual('', describeChanges(result.pulled));

            assertEqual('during sync\n', await readText(fs, '/src/main.js'));
            assertEqual(false, await exists(fs, '/README.md'));
            assertEqual(false, await exists(fs, '/docs'));
            assertEqual(false, await exists(fs, '/docs2/guide/new.md'));
            assertEqual('Intro\n', await readText(fs, '/docs2/guide/intro.md'));
            assertEqual('unrelated\n', await readText(fs, '/unrelated.txt'));

            const status = await subject.status();
            assertEqual([
                '/README.md deleted',
                '/docs/guide/intro.md deleted',
                '/docs/guide/new.md deleted',
                '/docs2/guide/intro.md added',
                '/src/main.js modified',
                '/unrelated.txt added',
            ].join('\n'), describeChanges(status.changes));
            assertEqual('/README.md,/docs/guide/new.md,/src/main.js', status.deferred.join(','));

            // The next sync stops on the deferred paths and changes nothing.
            const before = await captureWorkspaceState(subject);
            const tip = await revParse(gitDir, BRANCH);
            const next = await catchAsyncError(() => subject.sync());
            assertGitError('Conflict', 'diverged', next);
            assertEqual('/README.md,/docs/guide/new.md,/src/main.js', next.data.conflicts.map((conflict) => conflict.path).join(','));
            await assertWorkspaceStateUnchanged(before, subject);
            assertEqual(tip, await revParse(gitDir, BRANCH));
        });

        itChecked('keeps writes made while pushing and defers the paths they touch', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const { fs } = subject;

            await pushOtherWriterCommit(gitDir, { files: { 'README.md': '# Remote\n' }, date: FIXED_DATE });
            await fs.writeFile('/local.txt', 'local\n');

            const result = await subject.sync({}, [ {
                when: 'receive-pack-post',
                nth: 1,
                vfsCalls: [
                    { method: 'writeFile', args: [ '/README.md', '# During push\n' ] },
                    { method: 'writeFile', args: [ '/unrelated.txt', 'unrelated\n' ] },
                ],
            } ]);

            assertEqual(true, result.isPushed);
            assertEqual('/README.md', result.deferred.join(','));
            assertEqual('# During push\n', await readText(fs, '/README.md'));

            const status = await subject.status();
            assertEqual('/README.md modified\n/unrelated.txt added', describeChanges(status.changes));
            assertEqual('/README.md', status.deferred.join(','));

            const before = await captureWorkspaceState(subject);
            const tip = await revParse(gitDir, BRANCH);
            const next = await catchAsyncError(() => subject.sync());
            assertGitError('Conflict', 'diverged', next);
            assertEqual('/README.md', next.data.conflicts.map((conflict) => conflict.path).join(','));
            await assertWorkspaceStateUnchanged(before, subject);
            assertEqual(tip, await revParse(gitDir, BRANCH));
        });

        itChecked('refuses a pulled symlink, keeping local edits, until the remote removes it', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();

            await subject.fs.writeFile('/local.txt', 'local\n');
            const filesBefore = describeEntries(await listVfsFiles(subject.fs));
            const otherTip = await pushOtherWriterCommit(gitDir, { files: { 'link': { symlink: 'README.md' } }, date: FIXED_DATE });

            const error = await catchAsyncError(() => subject.sync());
            assertGitError('Unsupported', 'symlink', error);
            assertEqual('/link', error.data.path);
            assertEqual(filesBefore, describeEntries(await listVfsFiles(subject.fs)));
            assertEqual(otherTip, await revParse(gitDir, BRANCH));

            const status = await subject.status();
            assertEqual(clone.commit, status.commit);
            assertEqual('/local.txt added', describeChanges(status.changes));

            await pushOtherWriterCommit(gitDir, { deletes: [ 'link' ], date: FIXED_DATE });
            const result = await subject.sync();
            assertEqual(true, result.isPushed);
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(subject.fs)));
        });

        itChecked('prunes after each sync without losing anything the workspace needs', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            // maxVersions 1 keeps only the current version, so older commits
            // are garbage.
            const subject = await newSubject(url, { gcGraceMs: 0, maxVersions: 1 });
            await subject.sync();
            const { fs } = subject;
            let prunedObjects = 0;

            await fs.writeFile('/README.md', '# Changed\n');
            await fs.writeFile('/notes.log', 'ignored, only in the VFS\n');
            prunedObjects += (await subject.sync()).pruned.objects;

            await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote main\n' }, date: FIXED_DATE });
            prunedObjects += (await subject.sync()).pruned.objects;

            // Revert to content whose blob an earlier prune may have deleted.
            await fs.writeFile('/README.md', '# Fixture\n');
            const result = await subject.sync();
            prunedObjects += result.pruned.objects;

            assert(prunedObjects > 0, 'syncs delete garbage');
            assertEqual(0, result.pruned.tombstones + (await subject.prune()).tombstones);
            await fsckStrict(gitDir);
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(withoutPaths(await listVfsFiles(fs), [ '/notes.log' ])));

            for (const filePath of (await listVfsFiles(fs)).keys()) {
                await fs.readFile(filePath);
            }
            assertEqual('ignored, only in the VFS\n', await readText(fs, '/notes.log'));
            assertEqual('', await subject.diff());

            await pushOtherWriterCommit(gitDir, { files: { 'src/lib/util.js': 'remote util\n' }, date: FIXED_DATE });
            const pull = await subject.sync();
            assertEqual('/src/lib/util.js modified', describeChanges(pull.pulled));
            assertEqual('remote util\n', await readText(fs, '/src/lib/util.js'));
        });

        itChecked('keeps every recorded version with its full tree, not the parents it never synced to', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url, { gcGraceMs: 0 });
            await subject.sync();

            await syncEdits(subject, { '/README.md': '# One\n', '/one.txt': 'added by one\n' });

            // Another writer's first commit is never the synced commit.
            const skippedTip = await pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'skipped\n' }, date: FIXED_DATE });
            const skippedBlob = await revParse(gitDir, `${ skippedTip }:other.txt`);
            await pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'pulled\n' }, date: FIXED_DATE });
            await subject.sync();

            await syncEdits(subject, { '/README.md': '# Three\n', '/one.txt': null });
            const pruned = await subject.prune();
            assertEqual(0, pruned.versionsDropped);

            const versions = await subject.listVersions();
            assertEqual(4, versions.length);
            for (const { commit } of versions) {
                const files = await subject.listFilesAt(commit);
                assertEqual(describeEntries(await listRemoteTree(gitDir, commit)), describeEntries(files.map((file) => [ file.path, file ])), `files of ${ commit }`);
                for (const file of files) {
                    const { stdout } = await runGit([ '--git-dir', gitDir, 'cat-file', 'blob', file.oid ]);
                    assert(Buffer.from(await subject.readBlob(file.oid)).equals(Buffer.from(stdout)), `bytes of ${ file.path } at ${ commit }`);
                }
            }

            assertEqual(false, await isStored(subject, skippedTip), 'a parent never synced to is not kept');
            assertEqual(false, await isStored(subject, skippedBlob), 'its unique blob is deleted');
            await assertShallowRecord(subject);
        });

        itChecked('drops the oldest version past maxVersions and deletes its objects', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url, { gcGraceMs: 0, maxVersions: 2 });
            const clone = await subject.sync();
            const cloneReadme = await revParse(gitDir, `${ clone.commit }:README.md`);

            const c1 = await syncEdits(subject, { '/README.md': '# One\n' });
            assertEqual(0, c1.pruned.versionsDropped);
            assertEqual(true, await isStored(subject, cloneReadme), 'two versions fit the cap');

            const c2 = await syncEdits(subject, { '/README.md': '# Two\n' });

            assertEqual(1, c2.pruned.versionsDropped);
            assertEqual(`${ c2.commit },${ c1.commit }`, (await subject.listVersions()).map((version) => version.commit).join(','));
            assertEqual(false, await isStored(subject, cloneReadme), 'the dropped version\'s unique blob is deleted');
            assertNotFoundOid(clone.commit, await catchAsyncError(() => subject.readCommitInfo(clone.commit)), 'readCommitInfo');
            assertNotFoundOid(clone.commit, await catchAsyncError(() => subject.listFilesAt(clone.commit)), 'listFilesAt');
            assertEqual(describeEntries(await listRemoteTree(gitDir, c1.commit)), describeEntries(await listStoredTree(subject, c1.commit)));
            await assertShallowRecord(subject);
        });

        itChecked('fetches and pushes after version prunes', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url, { gcGraceMs: 0 });
            await subject.sync();

            async function assertHealthy() {
                await fsckStrict(gitDir);
                for (const { commit } of await subject.listVersions()) {
                    assertEqual(describeEntries(await listRemoteTree(gitDir, commit)), describeEntries(await listStoredTree(subject, commit)), `tree of ${ commit }`);
                }
                assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(subject.fs)));
                await assertShallowRecord(subject);
            }

            for (const text of [ '# One\n', '# Two\n', '# Three\n' ]) {
                assertEqual(true, (await syncEdits(subject, { '/README.md': text })).isPushed);
                await assertHealthy();
            }
            await subject.prune();
            await assertHealthy();

            // Another writer moves the remote while we push: replay. Its
            // commit is never synced to, so the replayed commit becomes a
            // shallow boundary.
            await subject.fs.writeFile('/local.txt', 'local\n');
            const replay = await subject.sync({}, [ {
                when: 'receive-pack-discovery',
                nth: 1,
                run: () => pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'other\n' }, date: FIXED_DATE }),
            } ]);
            assertEqual(2, replay.attempts);
            assertEqual(true, replay.isPushed);
            assertEqual(await revParse(gitDir, BRANCH), replay.commit);
            assertEqual(true, (await subject.listShallow()).includes(replay.commit), 'the replayed commit is a boundary');
            await assertHealthy();

            // Both sides change one path: the sync stops, and a resolution
            // through onto lands on the remote's commit.
            await subject.fs.writeFile('/src/main.js', 'local main\n');
            const conflictTip = await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote main\n' }, date: FIXED_DATE });
            const stopped = await stopAndCatch(subject);
            assertEqual(conflictTip, stopped.remoteCommit);

            await subject.fs.writeFile('/src/main.js', 'merged main\n');
            const resolved = await subject.sync({ onto: stopped.remoteCommit });
            assertEqual(true, resolved.isPushed);
            assertEqual(conflictTip, await readCommitField(gitDir, resolved.commit, '%P'));
            await assertHealthy();

            const push = await syncEdits(subject, { '/local.txt': 'local again\n' });
            assertEqual(true, push.isPushed);
            assertEqual(1, push.attempts);
            await assertHealthy();

            await pushOtherWriterCommit(gitDir, { files: { 'src/lib/util.js': 'remote util\n' }, date: FIXED_DATE });
            const pull = await subject.sync();
            assertEqual('/src/lib/util.js modified', describeChanges(pull.pulled));
            assertEqual(await revParse(gitDir, BRANCH), pull.commit);
            assertEqual(8, (await subject.listVersions()).length);
            await assertHealthy();
        }, { timeout: 60000 });

        itChecked('reports the pruned keys for a clone, a sync and prune()', async ({ createBaseRemote, newSubject }) => {
            const { url } = await createBaseRemote();
            const subject = await newSubject(url);
            const keys = 'objects,shallowAdded,shallowRemoved,tombstones,versionsDropped';

            const clone = (await subject.sync()).pruned;
            const results = [
                clone,
                (await syncEdits(subject, { '/README.md': '# Changed\n' })).pruned,
                await subject.prune(),
            ];

            for (const pruned of results) {
                assertEqual(keys, Object.keys(pruned).sort().join(','));
                assertEqual(0, pruned.versionsDropped);
            }
            assertEqual('0,0,0', [ clone.objects, clone.shallowAdded, clone.shallowRemoved ].join(','));
        });

        itChecked('lists and reads an earlier commit\'s files after two syncs, as git show does', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url, { gcGraceMs: 0 });
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.mkdir('/order');
            await fs.writeFile(UTF8_FIRST, 'first in UTF-8 order\n');
            await fs.writeFile(UTF8_SECOND, 'second in UTF-8 order\n');
            await fs.writeFile('/README.md', '# Read C1\n');
            await fs.setExecutable('/src/main.js', true);
            const c1 = (await subject.sync()).commit;

            const c2 = (await syncEdits(subject, { [UTF8_SECOND]: null, '/src/lib/util.js': 'read c2 util\n' })).commit;
            assertEqual(c2, await revParse(gitDir, BRANCH));

            const files = await subject.listFilesAt(c1);
            const remoteC1 = await listRemoteTree(gitDir, c1);
            assertEqual(describeEntries(remoteC1), describeEntries(files.map((file) => [ file.path, file ])));
            assertEqual(remoteC1.size, files.length);
            assertEqual('100755', files.find((file) => file.path === '/src/main.js').mode);
            assertUtf8PairOrder(files.map((file) => file.path));

            for (const file of files) {
                const { stdout } = await runGit([ '--git-dir', gitDir, 'show', `${ c1 }:${ file.path.slice(1) }` ]);
                const bytes = await subject.readBlob(file.oid);
                assert(Buffer.from(bytes).equals(Buffer.from(stdout)), `bytes of ${ file.path }`);
            }

            const filesC2 = await subject.listFilesAt(c2);
            assertEqual(describeEntries(await listRemoteTree(gitDir, c2)), describeEntries(filesC2.map((file) => [ file.path, file ])));

            const info = await subject.readCommitInfo(c1);
            assertEqual(c1, info.oid);
            assertEqual(await revParse(gitDir, `${ c1 }^{tree}`), info.tree);
            assertEqual(clone.commit, info.parents.join(','));
            assertEqual(await readCommitField(gitDir, c1, '%an'), info.author.name);
            assertEqual(await readCommitField(gitDir, c1, '%ae'), info.author.email);
            assertEqual(Number(await readCommitField(gitDir, c1, '%at')), info.author.timestamp);
            assertEqual('+0000', info.author.timezone);
            assertEqual(await readCommitField(gitDir, c1, '%cn'), info.committer.name);
            assertEqual(await readCommitField(gitDir, c1, '%ce'), info.committer.email);
            assertEqual(Number(await readCommitField(gitDir, c1, '%ct')), info.committer.timestamp);
            assertEqual('+0000', info.committer.timezone);
            assertEqual(await readCommitField(gitDir, c1, '%B'), info.message.replace(/\n+$/, ''));
        });

        itChecked('diffs two commits as git diff-tree -r does', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url, { gcGraceMs: 0 });
            await subject.sync();
            const { fs } = subject;

            const c1 = (await syncEdits(subject, { '/README.md': '# Diff C1\n' })).commit;

            await fs.mkdir('/order');
            await fs.writeFile(UTF8_FIRST, 'diff first\n');
            await fs.writeFile(UTF8_SECOND, 'diff second\n');
            await fs.writeFile('/src/main.js', 'diff c2 main\n');
            await fs.rm('/docs/guide/intro.md');
            await fs.setExecutable('/bin/run.sh', false);
            const c2 = (await subject.sync()).commit;

            const changes = await subject.diffCommits(c1, c2);
            const expected = await listRemoteDiff(gitDir, c1, c2);

            assertEqual(JSON.stringify(sortChanges(expected)), JSON.stringify(sortChanges(changes)));
            assertUtf8PairOrder(changes.map((change) => change.path));

            const byPath = new Map(changes.map((change) => [ change.path, change ]));
            assertEqual('added', byPath.get(UTF8_FIRST).status);
            assertEqual('modified', byPath.get('/src/main.js').status);
            assertEqual('deleted', byPath.get('/docs/guide/intro.md').status);

            const modeOnly = byPath.get('/bin/run.sh');
            assertEqual('modified', modeOnly.status);
            assertEqual(modeOnly.oldOid, modeOnly.newOid);
            assertEqual('100755', modeOnly.oldMode);
            assertEqual('100644', modeOnly.newMode);
        });

        itChecked('restores an earlier commit and pushes its tree as one commit', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url, { gcGraceMs: 0 });
            await subject.sync();
            const { fs } = subject;

            const c1 = (await syncEdits(subject, { '/README.md': '# Restore C1\n' })).commit;

            await fs.mkdir('/added');
            await fs.writeFile('/added/new.txt', 'restore c2 new\n');
            await fs.writeFile('/README.md', '# Restore C2\n');
            await fs.rm('/docs/guide/intro.md');
            await fs.setExecutable('/src/main.js', true);
            const c2 = (await subject.sync()).commit;

            await subject.restore(c1);

            const c3 = await subject.sync();
            assertEqual(true, c3.isPushed);
            assertEqual(c3.commit, await revParse(gitDir, BRANCH));
            assertEqual(c2, (await subject.readCommitInfo(c3.commit)).parents.join(','));

            const c1Tree = await revParse(gitDir, `${ c1 }^{tree}`);
            assertEqual(c1Tree, (await subject.readCommitInfo(c1)).tree);
            assertEqual(c1Tree, await revParse(gitDir, `${ c3.commit }^{tree}`));
            assertEqual('[]', JSON.stringify(await subject.diffCommits(c1, c3.commit)));
        });

        itChecked('answers every read while a sync holds the lock', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url, { gcGraceMs: 0 });
            const clone = await subject.sync();

            const c1 = (await syncEdits(subject, { '/README.md': '# Lock C1\n' })).commit;
            const readmeOid = await revParse(gitDir, `${ c1 }:README.md`);

            const readAll = async () => ({
                info: await resolveWithin(subject.readCommitInfo(c1), READ_DEADLINE_MS, 'readCommitInfo'),
                files: await resolveWithin(subject.listFilesAt(c1), READ_DEADLINE_MS, 'listFilesAt'),
                blob: Buffer.from(await resolveWithin(subject.readBlob(readmeOid), READ_DEADLINE_MS, 'readBlob')).toString('base64'),
                changes: await resolveWithin(subject.diffCommits(clone.commit, c1), READ_DEADLINE_MS, 'diffCommits'),
            });

            let during = null;
            let versionsDuring = null;
            let checkpointsDuring = null;
            const versionsBefore = await subject.listVersions();
            await subject.fs.writeFile('/lock.txt', 'lock edit\n');
            const checkpoint = await subject.createCheckpoint();
            const result = await subject.sync({}, [ {
                when: 'receive-pack-discovery',
                nth: 1,
                run: async () => {
                    during = await readAll();
                    versionsDuring = await resolveWithin(subject.listVersions(), READ_DEADLINE_MS, 'listVersions');
                    checkpointsDuring = await resolveWithin(subject.listCheckpoints(), READ_DEADLINE_MS, 'listCheckpoints');
                },
            } ]);

            assertEqual(true, result.isPushed);
            assertEqual(1, result.attempts);
            assert(during !== null, 'the hook read during the sync');
            assertEqual(JSON.stringify(await readAll()), JSON.stringify(during));
            assertEqual(JSON.stringify(versionsBefore), JSON.stringify(versionsDuring));
            assertEqual(`${ c1 },${ clone.commit }`, versionsDuring.map((version) => version.commit).join(','));
            assertEqual(result.commit, (await subject.listVersions())[0].commit);
            assertEqual(JSON.stringify([ checkpoint ]), JSON.stringify(checkpointsDuring));
            assertEqual('[]', JSON.stringify(await subject.listCheckpoints()), 'the push deleted the checkpoint');
            assertEqual('/README.md modified', describeChanges(during.changes));
            assertEqual(Buffer.from('# Lock C1\n').toString('base64'), during.blob);
        });

        itChecked('rejects every read before the first clone with not-cloned', async ({ createBaseRemote, newSubject }) => {
            const { url } = await createBaseRemote();
            const subject = await newSubject(url);
            const oid = 'a'.repeat(40);

            const calls = {
                readCommitInfo: () => subject.readCommitInfo(oid),
                listFilesAt: () => subject.listFilesAt(oid),
                readBlob: () => subject.readBlob(oid),
                diffCommits: () => subject.diffCommits(oid, oid),
            };
            for (const [ name, call ] of Object.entries(calls)) {
                const error = await catchAsyncError(call);
                assert(error, `${ name } rejects`);
                assertGitError('NotFound', 'not-cloned', error);
            }
            assertEqual('[]', JSON.stringify(await subject.listVersions()));
            assertEqual('[]', JSON.stringify(await subject.listCheckpoints()));
            assertGitError('NotFound', 'not-cloned', await catchAsyncError(() => subject.createCheckpoint()));

            const clone = await subject.sync();
            assertEqual(clone.commit, (await subject.readCommitInfo(clone.commit)).oid);
        });

        itChecked('rejects a pruned commit with NotFound naming the oid', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            // maxVersions 1: the base version is dropped when C1 replaces it.
            const subject = await newSubject(url, { gcGraceMs: 0, maxVersions: 1 });
            const base = (await subject.sync()).commit;
            const baseReadme = await revParse(gitDir, `${ base }:README.md`);

            const c1 = (await syncEdits(subject, { '/README.md': '# Pruned C1\n' })).commit;

            assertNotFoundOid(base, await catchAsyncError(() => subject.readCommitInfo(base)), 'readCommitInfo');
            assertNotFoundOid(base, await catchAsyncError(() => subject.listFilesAt(base)), 'listFilesAt');
            assertNotFoundOid(base, await catchAsyncError(() => subject.diffCommits(base, c1)), 'diffCommits');
            assertNotFoundOid(baseReadme, await catchAsyncError(() => subject.readBlob(baseReadme)), 'readBlob');

            for (const tip of [ c1, await subject.readRef(`refs/heads/${ BRANCH }`), await subject.readRef(`refs/remotes/origin/${ BRANCH }`) ]) {
                assertEqual(c1, tip);
                assertEqual(tip, (await subject.readCommitInfo(tip)).oid);
                assertEqual(describeEntries(await listRemoteTree(gitDir, tip)), describeEntries((await subject.listFilesAt(tip)).map((file) => [ file.path, file ])));
            }

            const mismatch = await catchAsyncError(() => subject.readBlob(c1));
            assertGitError('ParseError', 'type-mismatch', mismatch);
            assertEqual(c1, mismatch.data.oid);
            assertEqual('blob', mismatch.data.expected);
            assertEqual('commit', mismatch.data.actual);
        });

        itChecked('records a version for a clone, a push and a pull, and none for a sync that changes nothing', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);

            const clone = await subject.sync();
            await assertVersions(subject, [ clone.commit ]);

            const pushed = await syncEdits(subject, { '/README.md': '# Versions push\n' });
            await assertVersions(subject, [ pushed.commit, clone.commit ]);

            const otherTip = await pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'other\n' }, date: FIXED_DATE });
            const pulled = await subject.sync();
            assertEqual(otherTip, pulled.commit);
            await assertVersions(subject, [ otherTip, pushed.commit, clone.commit ]);

            const before = JSON.stringify(await subject.listVersions());
            const idle = await subject.sync();
            assertEqual(otherTip, idle.commit);
            assertEqual(before, JSON.stringify(await subject.listVersions()));
            await subject.prune();
            assertEqual(before, JSON.stringify(await subject.listVersions()));

            // A replay syncs to the replayed commit only; the other writer's
            // commit under it was never the synced commit.
            await pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'other again\n' }, date: FIXED_DATE });
            const replayed = await syncEdits(subject, { '/src/main.js': 'replayed\n' });
            assertEqual(true, replayed.isPushed);
            await assertVersions(subject, [ replayed.commit, otherTip, pushed.commit, clone.commit ]);
        });

        itChecked('records the synced commit as the one version after a first sync to an empty remote, adopted or not', async ({ createRemote, newSubject }) => {
            const empty = await createRemote(null);
            const created = await newSubject(empty.url);
            const first = await created.sync();
            await assertVersions(created, [ first.commit ]);

            const lostUnchanged = await createRemote(null);
            const adopter = await newSubject(lostUnchanged.url);
            await adopter.fs.writeFile('/a.txt', 'a\n');
            await catchAsyncError(() => adopter.sync({}, [ loseReceivePackResponse() ]));
            assertEqual('[]', JSON.stringify(await adopter.listVersions()));
            const adopted = await adopter.sync();
            assertEqual(false, adopted.isPushed);
            await assertVersions(adopter, [ adopted.commit ]);

            const lostChanged = await createRemote(null);
            const child = await newSubject(lostChanged.url);
            await child.fs.writeFile('/a.txt', 'a\n');
            await catchAsyncError(() => child.sync({}, [ loseReceivePackResponse() ]));
            const lostTip = await revParse(lostChanged.gitDir, BRANCH);
            await child.fs.writeFile('/a.txt', 'a changed\n');
            const pushedChild = await child.sync();
            assertEqual(true, pushedChild.isPushed);
            assert(pushedChild.commit !== lostTip, 'a child was pushed');
            await assertVersions(child, [ pushedChild.commit ]);
        });

        itChecked('records no version for a sync stopped by a conflict, and one for the resolving sync', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
            const subject = await newSubject(url);
            const clone = await subject.sync();

            await subject.fs.writeFile('/a.txt', 'a local\n');
            const outside = await pushOtherWriterCommit(gitDir, { files: { 'a.txt': 'a remote\n' }, date: FIXED_DATE });
            const before = JSON.stringify(await subject.listVersions());

            const stopped = await stopAndCatch(subject);
            assertEqual(outside, stopped.remoteCommit);
            assertEqual(before, JSON.stringify(await subject.listVersions()));

            await subject.fs.writeFile('/a.txt', 'a merged\n');
            const resolved = await subject.sync({ onto: stopped.remoteCommit });
            assertEqual(true, resolved.isPushed);
            await assertVersions(subject, [ resolved.commit, clone.commit ]);
        });

        itChecked('stores a checkpoint of the draft\'s tracked and unignored files on the synced commit', async ({ createBaseRemote, newSubject }) => {
            const { url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/README.md', '# Draft\n');
            await fs.writeFile('/new.txt', 'new\n');
            await fs.rm('/docs/guide/intro.md');
            await fs.setExecutable('/src/main.js', true);
            await fs.writeFile('/debug.log', 'changed log\n');
            await fs.writeFile('/untracked.log', 'ignored\n');
            const refsBefore = await captureRefs(subject);
            const statusBefore = await subject.status();

            const checkpoint = await subject.createCheckpoint();

            assertEqual('commit,createdAt', Object.keys(checkpoint).sort().join(','));
            assert(Number.isInteger(checkpoint.createdAt), 'createdAt is an integer');
            assertEqual(JSON.stringify([ checkpoint ]), JSON.stringify(await subject.listCheckpoints()));

            const info = await subject.readCommitInfo(checkpoint.commit);
            assertEqual(clone.commit, info.parents.join(','), 'the only parent is the synced commit');
            assertEqual('Checkpoint\n', info.message);
            assertEqual(`${ IDENTITY.name } <${ IDENTITY.email }>`, `${ info.author.name } <${ info.author.email }>`);
            assertEqual(`${ IDENTITY.name } <${ IDENTITY.email }>`, `${ info.committer.name } <${ info.committer.email }>`);

            const files = await subject.listFilesAt(checkpoint.commit);
            const expected = withoutPaths(await listVfsFiles(fs), [ '/untracked.log' ]);
            assertEqual(describeEntries(expected), describeEntries(files.map((file) => [ file.path, file ])));
            assertEqual('100755', files.find((file) => file.path === '/src/main.js').mode);
            assertEqual('changed log\n', new TextDecoder().decode(await subject.readBlob(expected.get('/debug.log').oid)));
            assertEqual(
                '/README.md modified\n/debug.log modified\n/docs/guide/intro.md deleted\n/new.txt added\n/src/main.js modified',
                describeChanges(await subject.diffCommits(clone.commit, checkpoint.commit)),
            );

            assertEqual(JSON.stringify(refsBefore), JSON.stringify(await captureRefs(subject)), 'no ref moved');
            assertEqual(JSON.stringify(statusBefore.changes), JSON.stringify((await subject.status()).changes), 'the draft is unchanged');
        });

        itChecked('checkpoints an unchanged draft with the synced commit\'s tree', async ({ createBaseRemote, newSubject }) => {
            const { url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();

            const checkpoint = await subject.createCheckpoint();
            const info = await subject.readCommitInfo(checkpoint.commit);

            assertEqual((await subject.readCommitInfo(clone.commit)).tree, info.tree);
            assertEqual(clone.commit, info.parents.join(','));
            assertEqual('[]', JSON.stringify(await subject.diffCommits(clone.commit, checkpoint.commit)));
        });

        itChecked('lists checkpoints newest first and keeps each tree through edits and prune', async ({ createBaseRemote, newSubject }) => {
            const { url } = await createBaseRemote();
            const subject = await newSubject(url, { gcGraceMs: 0 });
            await subject.sync();
            const { fs } = subject;
            const taken = [];

            for (const [ index, text ] of [ 'one\n', 'two\n', 'three\n' ].entries()) {
                await fs.writeFile('/draft.txt', text);
                await fs.writeFile(`/step${ index }.txt`, text);
                const { commit } = await subject.createCheckpoint();
                taken.push({ commit, entries: describeEntries(await listVfsFiles(fs)) });
            }

            await fs.writeFile('/draft.txt', 'four\n');
            await fs.rm('/step0.txt');
            const pruned = await subject.prune();
            assertEqual(0, pruned.versionsDropped);

            assertEqual(taken.map((entry) => entry.commit).reverse().join(','), (await subject.listCheckpoints()).map((entry) => entry.commit).join(','));
            for (const { commit, entries } of taken) {
                assertEqual(entries, describeEntries(await listStoredTree(subject, commit)), `tree of ${ commit }`);
            }
            const first = await subject.listFilesAt(taken[0].commit);
            assertEqual('one\n', new TextDecoder().decode(await subject.readBlob(first.find((file) => file.path === '/draft.txt').oid)));
            await assertShallowRecord(subject);
        });

        itChecked('drops the oldest checkpoint past maxCheckpoints, and a later prune deletes its unique blob', async ({ createBaseRemote, newSubject }) => {
            const { url } = await createBaseRemote();
            const subject = await newSubject(url, { gcGraceMs: 0, maxCheckpoints: 2 });
            await subject.sync();
            const { fs } = subject;
            const commits = [];

            for (const text of [ 'one\n', 'two\n', 'three\n' ]) {
                await fs.writeFile('/draft.txt', text);
                commits.push((await subject.createCheckpoint()).commit);
            }
            const oneOid = (await listStoredTree(subject, commits[0])).get('/draft.txt').oid;

            assertEqual(`${ commits[2] },${ commits[1] }`, (await subject.listCheckpoints()).map((entry) => entry.commit).join(','));
            assertEqual(true, await isStored(subject, oneOid), 'kept until a prune');

            await subject.prune();
            assertEqual(false, await isStored(subject, oneOid), 'the dropped checkpoint\'s unique blob is deleted');
            assertEqual(false, await isStored(subject, commits[0]), 'the dropped checkpoint commit is deleted');
            assertNotFoundOid(commits[0], await catchAsyncError(() => subject.readCommitInfo(commits[0])), 'readCommitInfo');
        });

        itChecked('deletes checkpoints by oid and resolves the count', async ({ createBaseRemote, newSubject }) => {
            const { url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();

            await subject.fs.writeFile('/draft.txt', 'one\n');
            const first = (await subject.createCheckpoint()).commit;
            await subject.fs.writeFile('/draft.txt', 'two\n');
            const second = (await subject.createCheckpoint()).commit;

            assertEqual(1, await subject.deleteCheckpoints([ first, ZERO_OID ]));
            assertEqual(second, (await subject.listCheckpoints()).map((entry) => entry.commit).join(','));
            assertEqual(0, await subject.deleteCheckpoints([]));
            assertEqual(0, await subject.deleteCheckpoints([ first ]));

            for (const bad of [ undefined, null, first, [ first.toUpperCase() ], [ 'abc' ], [ 5 ] ]) {
                const error = await catchAsyncError(() => subject.deleteCheckpoints(bad));
                assertEqual('TypeError', error?.name, `rejects ${ JSON.stringify(bad) }`);
            }
            assertEqual(second, (await subject.listCheckpoints()).map((entry) => entry.commit).join(','));
        });

        itChecked('deletes every checkpoint when a sync moves the synced commit, and keeps them otherwise', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
            const subject = await newSubject(url);
            await subject.sync();

            const listCommits = async () => (await subject.listCheckpoints()).map((entry) => entry.commit).join(',');

            // Nothing to do: kept.
            const idleCheckpoint = (await subject.createCheckpoint()).commit;
            const idle = await subject.sync();
            assertEqual(false, idle.isPushed);
            assertEqual(idleCheckpoint, await listCommits());

            // A push: deleted.
            await subject.fs.writeFile('/a.txt', 'a pushed\n');
            await subject.createCheckpoint();
            assertEqual(true, (await subject.sync()).isPushed);
            assertEqual('', await listCommits());

            // A pull only: deleted.
            await subject.createCheckpoint();
            await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'b remote\n' }, date: FIXED_DATE });
            const pull = await subject.sync();
            assertEqual(false, pull.isPushed);
            assertEqual('/b.txt modified', describeChanges(pull.pulled));
            assertEqual('', await listCommits());

            // A conflict stop: kept. The resolving sync: deleted.
            await subject.fs.writeFile('/a.txt', 'a local\n');
            const stopCheckpoint = (await subject.createCheckpoint()).commit;
            await pushOtherWriterCommit(gitDir, { files: { 'a.txt': 'a remote\n' }, date: FIXED_DATE });
            const stopped = await stopAndCatch(subject);
            assertEqual(stopCheckpoint, await listCommits());
            assertEqual(0, (await subject.prune()).versionsDropped);
            assertEqual(stopCheckpoint, await listCommits(), 'prune deletes no readable checkpoint');

            await subject.fs.writeFile('/a.txt', 'a merged\n');
            assertEqual(true, (await subject.sync({ onto: stopped.remoteCommit })).isPushed);
            assertEqual('', await listCommits());
        });

        itChecked('pushes one commit after checkpoints, and no checkpoint reaches the remote', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const checkpoints = [];

            for (const text of [ '# One\n', '# Two\n' ]) {
                await subject.fs.writeFile('/README.md', text);
                await subject.fs.writeFile(`/cp${ checkpoints.length }.txt`, text);
                checkpoints.push((await subject.createCheckpoint()).commit);
                assertEqual(clone.commit, await subject.readRef(`refs/heads/${ BRANCH }`), 'the branch ref never names a checkpoint');
            }
            await subject.fs.writeFile('/README.md', '# Final\n');

            const result = await subject.sync();

            assertEqual(true, result.isPushed);
            assertEqual(1, result.attempts);
            assertEqual(await revParse(gitDir, BRANCH), result.commit);
            assertEqual(clone.commit, await readCommitField(gitDir, result.commit, '%P'), 'the pushed commit\'s parent is the previous tip');
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(subject.fs)));
            const { stdout } = await runGit([ '--git-dir', gitDir, 'rev-list', '--count', `${ clone.commit }..${ BRANCH }` ]);
            assertEqual('1', Buffer.from(stdout).toString('utf8').trim(), 'exactly one commit pushed');

            const remoteOids = new Set((await readAllObjects(gitDir)).map((object) => object.oid));
            for (const commit of checkpoints) {
                assertEqual(false, remoteOids.has(commit), `checkpoint ${ commit } is not on the remote`);
            }
            await assertOnlyBranchRef(gitDir);
        });

        itChecked('restores an earlier version\'s tree into the draft, and sync pushes it as one commit', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.mkdir('/added');
            await fs.writeFile('/added/new.txt', 'new\n');
            await fs.writeFile('/src/main.js', 'restored away\n');
            await fs.setExecutable('/src/lib/util.js', true);
            await fs.rm('/docs/guide/intro.md');
            await fs.rm('/bin', { recursive: true });
            await fs.writeFile('/bin', 'bin is a file\n');
            await fs.rm('/README.md');
            await fs.mkdir('/README.md');
            await fs.writeFile('/README.md/inner.txt', 'inner\n');
            const c1 = (await subject.sync()).commit;
            const refsBefore = await captureRefs(subject);
            const versionsBefore = JSON.stringify(await subject.listVersions());

            const result = await subject.restore(clone.commit);

            assertEqual('changes,commit,removedUntracked,replacedUntracked', Object.keys(result).sort().join(','));
            assertEqual(clone.commit, result.commit);
            assertEqual('[]', JSON.stringify(result.replacedUntracked));
            assertEqual('[]', JSON.stringify(result.removedUntracked));
            assertEqual(describeChanges(await subject.diffCommits(c1, clone.commit)), describeChanges(result.changes));
            const paths = result.changes.map((change) => change.path);
            assertEqual(paths.slice().sort(compareUtf8).join(','), paths.join(','), 'changes sorted by path');
            assertEqual(describeEntries(await listRemoteTree(gitDir, clone.commit)), describeEntries(await listVfsFiles(fs)));
            assertEqual(false, await exists(fs, '/added'), 'the emptied directory is gone');
            assertEqual('100755', (await listVfsFiles(fs)).get('/bin/run.sh').mode);

            const status = await subject.status();
            assertEqual(c1, status.commit, 'the synced commit is unchanged');
            assertEqual(describeChanges(result.changes), describeChanges(status.changes));
            assertEqual(JSON.stringify(refsBefore), JSON.stringify(await captureRefs(subject)), 'no ref moved');
            assertEqual(versionsBefore, JSON.stringify(await subject.listVersions()), 'no version recorded');

            const pushed = await subject.sync();
            assertEqual(true, pushed.isPushed);
            assertEqual(c1, await readCommitField(gitDir, pushed.commit, '%P'));
            assertEqual(await revParse(gitDir, `${ clone.commit }^{tree}`), await revParse(gitDir, `${ pushed.commit }^{tree}`));
        });

        itChecked('returns the draft to a checkpoint and forward again, keeping every checkpoint', async ({ createBaseRemote, newSubject }) => {
            const { url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/README.md', '# Turn one\n');
            await fs.writeFile('/one.txt', 'one\n');
            const first = await subject.createCheckpoint();
            const firstEntries = describeEntries(await listVfsFiles(fs));

            await fs.writeFile('/README.md', '# Turn two\n');
            await fs.rm('/one.txt');
            await fs.writeFile('/two.txt', 'two\n');
            await fs.setExecutable('/src/main.js', true);
            const second = await subject.createCheckpoint();
            const secondEntries = describeEntries(await listVfsFiles(fs));

            await fs.writeFile('/README.md', '# Turn three\n');
            await fs.writeFile('/three.txt', 'three\n');

            const back = await subject.restore(first.commit);
            assertEqual(first.commit, back.commit);
            assertEqual(firstEntries, describeEntries(await listVfsFiles(fs)));
            assertEqual(`${ second.commit },${ first.commit }`, (await subject.listCheckpoints()).map((entry) => entry.commit).join(','));

            await subject.restore(second.commit);
            assertEqual(secondEntries, describeEntries(await listVfsFiles(fs)));
            assertEqual(`${ second.commit },${ first.commit }`, (await subject.listCheckpoints()).map((entry) => entry.commit).join(','));
        });

        itChecked('restores a checkpoint and a recorded version, and discards, with no request', async ({ createBaseRemote, newSubject }) => {
            const { url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            await syncEdits(subject, { '/README.md': '# Pushed\n' });

            await subject.fs.writeFile('/draft.txt', 'draft\n');
            const checkpoint = await subject.createCheckpoint();
            await subject.fs.writeFile('/draft.txt', 'later\n');

            let requests = 0;
            const counting = () => [ 'upload-pack-discovery', 'upload-pack-post', 'receive-pack-discovery', 'receive-pack-post' ]
                .map((when) => ({
                    when,
                    nth: 'every',
                    run() {
                        requests += 1;
                    },
                }));

            assertEqual(checkpoint.commit, (await subject.restore(checkpoint.commit, counting())).commit);
            assertEqual(clone.commit, (await subject.restore(clone.commit, counting())).commit);
            assertEqual('/README.md modified', describeChanges((await subject.status()).changes));
            await subject.discard(counting());

            assertEqual(0, requests, 'no request');
            assertEqual(0, (await subject.status()).changes.length);
        });

        itChecked('restores a draft equal to the target with no change', async ({ createBaseRemote, newSubject }) => {
            const { url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const before = await captureWorkspaceState(subject);

            const result = await subject.restore(clone.commit);

            assertEqual('[]', JSON.stringify(result.changes));
            await assertWorkspaceStateUnchanged(before, subject);
        });

        itChecked('fetches a commit the workspace never held, and rejects one no ref reaches', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const older = await revParse(gitDir, `${ BRANCH }~1`);
            assertEqual(false, await isStored(subject, older), 'the depth 1 clone lacks the older commit');
            const refsBefore = await captureRefs(subject);
            const versionsBefore = JSON.stringify(await subject.listVersions());

            const result = await subject.restore(older);

            assertEqual('/.gitignore deleted', describeChanges(result.changes));
            assertEqual(describeEntries(await listRemoteTree(gitDir, older)), describeEntries(await listVfsFiles(subject.fs)));
            assertEqual(JSON.stringify(refsBefore), JSON.stringify(await captureRefs(subject)), 'no ref moved');
            assertEqual(versionsBefore, JSON.stringify(await subject.listVersions()), 'the fetched commit is not a version');

            await subject.discard();
            const unreachable = await pushOtherWriterCommit(gitDir, { files: { 'gone.txt': 'gone\n' }, date: FIXED_DATE });
            await runGit([ '--git-dir', gitDir, 'update-ref', `refs/heads/${ BRANCH }`, clone.commit ]);
            const before = await captureWorkspaceState(subject);

            const error = await catchAsyncError(() => subject.restore(unreachable));

            assertGitError('NotFound', 'commit-unavailable', error);
            assertEqual(unreachable, error.data.oid);
            await assertWorkspaceStateUnchanged(before, subject);
            assertEqual(false, await isStored(subject, unreachable));
        });

        itChecked('refuses to restore a commit holding a symlink, changing nothing', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n' });
            const subject = await newSubject(url);
            await subject.sync();
            await subject.fs.writeFile('/a.txt', 'draft\n');
            const withLink = await pushOtherWriterCommit(gitDir, { files: { 'dir/link': { symlink: '../a.txt' } }, date: FIXED_DATE });
            const before = await captureWorkspaceState(subject);

            const error = await catchAsyncError(() => subject.restore(withLink));

            assertGitError('Unsupported', 'symlink', error);
            assertEqual('/dir/link', error.data.path);
            await assertWorkspaceStateUnchanged(before, subject);
        });

        itChecked('rejects draft-changed when a write lands during the fetch, then restores on the next call', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const older = await revParse(gitDir, `${ BRANCH }~1`);
            await subject.fs.writeFile('/exposed.log', 'ignored only by the tip\n');
            const entriesBefore = await listVfsFiles(subject.fs);

            const error = await catchAsyncError(() => subject.restore(older, [ {
                when: 'upload-pack-post',
                nth: 1,
                vfsCalls: [ { method: 'writeFile', args: [ '/during.txt', 'during\n' ] } ],
            } ]));

            assertGitError('Conflict', 'draft-changed', error);
            assert(Number.isInteger(error.data.rev), 'data.rev is the starting rev');
            const expected = new Map(entriesBefore);
            expected.set('/during.txt', (await listVfsFiles(subject.fs)).get('/during.txt'));
            assertEqual(describeEntries(expected), describeEntries(await listVfsFiles(subject.fs)), 'only the write changed');
            assertEqual('/during.txt added', describeChanges((await subject.status()).changes));

            const result = await subject.restore(older);
            assertEqual('/.gitignore deleted\n/during.txt deleted', describeChanges(result.changes));
            assertEqual('/exposed.log', result.removedUntracked.join(','));
            assertEqual(describeEntries(await listRemoteTree(gitDir, older)), describeEntries(await listVfsFiles(subject.fs)));
        });

        itChecked('leaves ignored files through restore and discard, and replaces an untracked blocker', async ({ createBaseRemote, createRemote, newSubject }) => {
            const base = await createBaseRemote();
            const subject = await newSubject(base.url);
            const clone = await subject.sync();
            await syncEdits(subject, { '/README.md': '# Pushed\n' });

            await subject.fs.writeFile('/untracked.log', 'ignored\n');
            await subject.restore(clone.commit);
            assertEqual('ignored\n', await readText(subject.fs, '/untracked.log'));
            await subject.discard();
            assertEqual('ignored\n', await readText(subject.fs, '/untracked.log'));
            assertEqual(0, (await subject.status()).changes.length);

            const { url } = await createRemote({ 'a.txt': 'a\n', 'cache/data.txt': 'data\n' });
            const other = await newSubject(url);
            const first = await other.sync();
            await other.fs.rm('/cache', { recursive: true });
            await other.fs.writeFile('/.gitignore', 'cache\n');
            await other.sync();
            await other.fs.writeFile('/cache', 'an ignored file\n');

            const result = await other.restore(first.commit);

            assertEqual('/cache', result.replacedUntracked.join(','));
            assertEqual('/.gitignore deleted\n/cache/data.txt added', describeChanges(result.changes));
            assertEqual('data\n', await readText(other.fs, '/cache/data.txt'));
        });

        itChecked('discard removes an untracked file only the draft\'s .gitignore hid, and reports it', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n', '.gitignore': '*.log\n' });
            const subject = await newSubject(url);
            const clone = await subject.sync();
            await subject.fs.writeFile('/.gitignore', '*.log\nsecret.env\n');
            await subject.fs.writeFile('/secret.env', 'TOKEN=1\n');
            await subject.fs.writeFile('/keep.log', 'still ignored\n');
            assertEqual('/.gitignore modified', describeChanges((await subject.status()).changes));

            const result = await subject.discard();

            assertEqual('/.gitignore modified', describeChanges(result.changes));
            assertEqual('/secret.env', result.removedUntracked.join(','));
            assertEqual('[]', JSON.stringify(result.replacedUntracked));
            assertEqual(false, await exists(subject.fs, '/secret.env'));
            assertEqual('still ignored\n', await readText(subject.fs, '/keep.log'));
            assertEqual(0, (await subject.status()).changes.length);

            const next = await subject.sync();
            assertEqual(false, next.isPushed);
            assertEqual(clone.commit, next.commit);
            assertEqual(false, (await listRemoteTree(gitDir, BRANCH)).has('/secret.env'));
        });

        itChecked('restore removes untracked files the target no longer ignores, and keeps the ones it still ignores', async ({ createRemote, newSubject }) => {
            const { url } = await createRemote({ 'a.txt': 'a\n', '.gitignore': '*.log\n' });
            const subject = await newSubject(url);
            const c0 = (await subject.sync()).commit;
            await syncEdits(subject, { '/.gitignore': '*.log\n*.tmp\n' });
            await subject.fs.writeFile('/scratch.tmp', 'tmp\n');
            await subject.fs.mkdir('/dir');
            await subject.fs.writeFile('/dir/x.tmp', 'tmp\n');
            await subject.fs.writeFile('/debug.log', 'log\n');

            const result = await subject.restore(c0);

            assertEqual('/.gitignore modified', describeChanges(result.changes));
            assertEqual('/dir/x.tmp,/scratch.tmp', result.removedUntracked.join(','));
            assertEqual(false, await exists(subject.fs, '/scratch.tmp'));
            assertEqual(false, await exists(subject.fs, '/dir'), 'the emptied directory is gone');
            assertEqual('log\n', await readText(subject.fs, '/debug.log'));
            assertEqual('/.gitignore modified', describeChanges((await subject.status()).changes));
        });

        itChecked('discards edits, deletions, renames and a mode change, keeping checkpoints', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/README.md', '# Draft\n');
            await fs.writeFile('/new.txt', 'new\n');
            await fs.rm('/docs/guide/intro.md');
            await fs.rename('/src/lib', '/src/library');
            await fs.setExecutable('/src/main.js', true);
            const checkpoint = await subject.createCheckpoint();

            const result = await subject.discard();

            assertEqual(clone.commit, result.commit);
            assertEqual(
                '/README.md modified\n/docs/guide/intro.md added\n/new.txt deleted\n/src/lib/util.js added\n/src/library/util.js deleted\n/src/main.js modified',
                describeChanges(result.changes),
            );
            assertEqual(0, (await subject.status()).changes.length);
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));
            assertEqual(checkpoint.commit, (await subject.listCheckpoints()).map((entry) => entry.commit).join(','));

            const next = await subject.sync();
            assertEqual(false, next.isPushed);
            assertEqual(clone.commit, next.commit);
        });

        itChecked('discards deferred paths, and the next sync keeps the remote change', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const deferring = await deferTwoPaths(gitDir, subject);

            await subject.discard();

            const status = await subject.status();
            assertEqual(0, status.deferred.length, 'status deferred');
            assertEqual(0, status.changes.length, 'status changes');
            assertEqual('# Remote\n', await readText(subject.fs, '/README.md'));
            assertEqual(false, await exists(subject.fs, '/src/lib/util.js'));

            const next = await subject.sync();
            assertEqual(false, next.isPushed);
            assertEqual(deferring.commit, next.commit);
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(subject.fs)));
        });

        itChecked('discards a never-synced draft completely, so the next sync clones', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const { fs } = subject;
            await fs.writeFile('/.gitignore', '*.log\n');
            await fs.writeFile('/a.txt', 'a\n');
            await fs.writeFile('/x.log', 'ignored\n');
            await fs.mkdir('/empty');

            assertGitError('Conflict', 'workspace-not-empty', await catchAsyncError(() => subject.sync()));

            const result = await subject.discard();

            assertEqual(null, result.commit);
            assertEqual('/.gitignore deleted\n/a.txt deleted\n/x.log deleted', describeChanges(result.changes));
            assertEqual('[]', JSON.stringify(result.replacedUntracked));
            assertEqual('[]', JSON.stringify(result.removedUntracked));
            assertEqual(0, (await fs.readdir('/')).length);

            const clone = await subject.sync();
            assertEqual(true, clone.isCloned);
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));
        });

        itChecked('rejects restore before the first sync, and a malformed oid with TypeError', async ({ createBaseRemote, newSubject }) => {
            const { url } = await createBaseRemote();
            const subject = await newSubject(url);

            assertGitError('NotFound', 'not-cloned', await catchAsyncError(() => subject.restore(ZERO_OID)));
            for (const bad of [ undefined, null, 'abc', ZERO_OID.toUpperCase().replace(/0/g, 'A'), [ ZERO_OID ] ]) {
                const error = await catchAsyncError(() => subject.restore(bad));
                assertEqual('TypeError', error?.name, `rejects ${ JSON.stringify(bad) }`);
            }

            await subject.sync();
            const error = await catchAsyncError(() => subject.restore('A'.repeat(40)));
            assertEqual('TypeError', error?.name);
        });

        itChecked('runs restore and discard after a running sync, and answers reads during a restore', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const older = await revParse(gitDir, `${ BRANCH }~1`);

            await subject.fs.writeFile('/README.md', '# Pushed\n');
            const order = [];
            let restoring = null;
            let discarding = null;
            const result = await subject.sync({}, [ {
                when: 'receive-pack-discovery',
                nth: 1,
                run: async () => {
                    restoring = subject.restore(clone.commit).then((value) => {
                        order.push('restore');
                        return value;
                    });
                    discarding = subject.discard().then((value) => {
                        order.push('discard');
                        return value;
                    });
                    await resolveWithin(subject.listVersions(), READ_DEADLINE_MS, 'listVersions');
                    order.push('sync hook');
                },
            } ]);

            assertEqual(true, result.isPushed);
            assertEqual('/README.md modified', describeChanges((await restoring).changes));
            assertEqual('/README.md modified', describeChanges((await discarding).changes));
            assertEqual('sync hook,restore,discard', order.join(','), 'restore and discard waited for the sync');
            assertEqual('# Pushed\n', await readRemoteText(gitDir, BRANCH, '/README.md'));
            assertEqual(0, (await subject.status()).changes.length);

            let during = null;
            await subject.restore(older, [ {
                when: 'upload-pack-post',
                nth: 1,
                run: async () => {
                    during = {
                        versions: await resolveWithin(subject.listVersions(), READ_DEADLINE_MS, 'listVersions'),
                        checkpoints: await resolveWithin(subject.listCheckpoints(), READ_DEADLINE_MS, 'listCheckpoints'),
                        info: await resolveWithin(subject.readCommitInfo(result.commit), READ_DEADLINE_MS, 'readCommitInfo'),
                        files: await resolveWithin(subject.listFilesAt(result.commit), READ_DEADLINE_MS, 'listFilesAt'),
                    };
                },
            } ]);
            assert(during !== null, 'the hook read during the restore');
            assertEqual(result.commit, during.info.oid);
            assertEqual(result.commit, during.versions[0].commit);
        });

        itChecked('reverts the latest pushed commit, and sync pushes one linear commit that undoes it', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            await runGit([ '--git-dir', gitDir, 'config', 'core.logAllRefUpdates', 'always' ]);
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/README.md', '# Reverted\n');
            await fs.writeFile('/new.txt', 'new\n');
            await fs.rm('/docs/guide/intro.md');
            await fs.setExecutable('/src/main.js', true);
            await fs.rm('/src/lib/util.js');
            await fs.mkdir('/src/lib/util.js');
            await fs.writeFile('/src/lib/util.js/inner.js', 'inner\n');
            const target = (await subject.sync()).commit;

            const result = await subject.revert(target);

            assertEqual('base,changes,commit,removedUntracked,replacedUntracked', Object.keys(result).sort().join(','));
            assertEqual(target, result.commit);
            assertEqual(clone.commit, result.base);
            const reverse = describeChanges(await subject.diffCommits(target, clone.commit));
            assertEqual(reverse, describeChanges(result.changes));
            assertEqual(reverse, describeChanges((await subject.status()).changes));
            assertEqual(target, (await subject.status()).commit);

            const pushed = await subject.sync();
            assertEqual(true, pushed.isPushed);
            assertEqual(target, await readCommitField(gitDir, pushed.commit, '%P'));
            assertEqual(await revParse(gitDir, `${ clone.commit }^{tree}`), await revParse(gitDir, `${ pushed.commit }^{tree}`));
            assertLinearHistory(await listParents(gitDir, BRANCH));
            await assertFastForwardHistory(gitDir);
        });

        itChecked('reverts an older commit\'s own paths under a later commit', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
            const subject = await newSubject(url);
            await subject.sync();
            const c1 = (await syncEdits(subject, { '/a.txt': 'a1\n' })).commit;
            await syncEdits(subject, { '/b.txt': 'b2\n' });

            const result = await subject.revert(c1);

            assertEqual('/a.txt modified', describeChanges(result.changes));
            await subject.sync();
            assertEqual('a\n', await readRemoteText(gitDir, BRANCH, '/a.txt'));
            assertEqual('b2\n', await readRemoteText(gitDir, BRANCH, '/b.txt'));
        });

        itChecked('reverts the whole range from base to commit in one sync', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
            const subject = await newSubject(url);
            const clone = await subject.sync();
            await syncEdits(subject, { '/a.txt': 'a1\n' });
            await syncEdits(subject, { '/b.txt': 'b2\n', '/c.txt': 'c\n' });
            const c3 = (await syncEdits(subject, { '/a.txt': 'a3\n' })).commit;

            const result = await subject.revert(c3, { base: clone.commit });

            assertEqual(clone.commit, result.base);
            assertEqual('/a.txt modified\n/b.txt modified\n/c.txt deleted', describeChanges(result.changes));
            const pushed = await subject.sync();
            assertEqual(c3, await readCommitField(gitDir, pushed.commit, '%P'));
            assertEqual(await revParse(gitDir, `${ clone.commit }^{tree}`), await revParse(gitDir, `${ pushed.commit }^{tree}`));
        });

        itChecked('rejects every conflicting path with its three versions and changes nothing', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'm.txt': 'm0\n', 'del.txt': 'd0\n', 'gone.txt': 'g0\n', 'clean.txt': 'c0\n' });
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const c1 = (await syncEdits(subject, {
                '/m.txt': 'm1\n',
                '/del.txt': null,
                '/gone.txt': 'g1\n',
                '/add.txt': 'x1\n',
                '/clean.txt': 'c1\n',
            })).commit;
            const c2 = (await syncEdits(subject, {
                '/m.txt': 'm2\n',
                '/del.txt': 'd2\n',
                '/gone.txt': null,
                '/add.txt': 'x2\n',
            })).commit;
            const checkpoint = await subject.createCheckpoint();
            const before = await captureWorkspaceState(subject);
            const refsBefore = await captureRefs(subject);
            const versionsBefore = JSON.stringify(await subject.listVersions());

            const error = await catchAsyncError(() => subject.revert(c1));

            assertGitError('Conflict', 'revert-conflict', error);
            assertEqual(REVERT_CONFLICT_DATA_FIELDS.join(','), Object.keys(error.data).sort().join(','));
            assertEqual(c1, error.data.commit);
            assertEqual(clone.commit, error.data.base);
            assertEqual(c2, error.data.currentCommit);

            const trees = {
                commit: await listRemoteTree(gitDir, c1),
                base: await listRemoteTree(gitDir, clone.commit),
                current: await listRemoteTree(gitDir, c2),
            };
            const expected = [ '/add.txt', '/del.txt', '/gone.txt', '/m.txt' ].map((filePath) => ({
                path: filePath,
                commitOid: trees.commit.get(filePath)?.oid ?? null,
                commitMode: trees.commit.get(filePath)?.mode ?? null,
                baseOid: trees.base.get(filePath)?.oid ?? null,
                baseMode: trees.base.get(filePath)?.mode ?? null,
                currentOid: trees.current.get(filePath)?.oid ?? null,
                currentMode: trees.current.get(filePath)?.mode ?? null,
            }));
            for (const entry of error.data.conflicts) {
                assertEqual(REVERT_CONFLICT_FIELDS.join(','), Object.keys(entry).sort().join(','), `fields of ${ entry.path }`);
            }
            assertEqual(JSON.stringify(expected), JSON.stringify(error.data.conflicts.map((entry) => {
                const sorted = {};
                for (const field of [ 'path', 'commitOid', 'commitMode', 'baseOid', 'baseMode', 'currentOid', 'currentMode' ]) {
                    sorted[field] = entry[field];
                }
                return sorted;
            })));
            assertEqual(null, expected[0].baseOid, 'add/modify has no base version');
            assertEqual(null, expected[1].commitOid, 'delete/add has no commit version');
            assertEqual(null, expected[2].currentOid, 'modify/delete has no current version');
            assertEqual(JSON.stringify([ {
                path: '/clean.txt',
                status: 'modified',
                oldOid: trees.commit.get('/clean.txt').oid,
                newOid: trees.base.get('/clean.txt').oid,
                oldMode: '100644',
                newMode: '100644',
            } ]), JSON.stringify(error.data.changes), 'the clean reversal, not applied');
            assertEqual('c1\n', await readText(subject.fs, '/clean.txt'));

            for (const oid of error.data.conflicts.flatMap((entry) => [ entry.commitOid, entry.baseOid, entry.currentOid ])) {
                if (oid !== null) {
                    assert((await subject.readBlob(oid)) instanceof Uint8Array, `blob ${ oid } reads`);
                }
            }

            await assertWorkspaceStateUnchanged(before, subject);
            assertEqual(JSON.stringify(refsBefore), JSON.stringify(await captureRefs(subject)), 'refs');
            assertEqual(versionsBefore, JSON.stringify(await subject.listVersions()), 'versions');
            assertEqual(checkpoint.commit, (await subject.listCheckpoints()).map((entry) => entry.commit).join(','), 'checkpoints');
        });

        itChecked('follows the README undo example: applies the conflict\'s clean changes, resolves the rest, and undoes the publish', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a0\n', 'b.txt': 'b0\n', 'dir/old.txt': 'old\n' });
            const ws = await newSubject(url);
            const previous = await ws.sync();
            const published = await syncEdits(ws, { '/a.txt': 'a1\n', '/b.txt': 'b1\n', '/new.txt': 'new\n', '/dir/old.txt': null });
            await syncEdits(ws, { '/b.txt': 'b2\n' });

            async function put(filePath, oid, mode) {
                const existing = await ws.fs.stat(filePath).catch(() => null);
                if (existing !== null) {
                    await ws.fs.rm(filePath, { recursive: true });
                }
                if (oid !== null) {
                    await ws.fs.mkdir(filePath.slice(0, filePath.lastIndexOf('/')) || '/', { recursive: true });
                    await ws.fs.writeFile(filePath, await ws.readBlob(oid));
                    await ws.fs.setExecutable(filePath, mode === '100755');
                }
            }

            const error = await catchAsyncError(() => ws.revert(published.commit, { base: previous.commit }));
            assertGitError('Conflict', 'revert-conflict', error);
            const { changes, conflicts } = error.data;
            assertEqual('/a.txt modified\n/dir/old.txt added\n/new.txt deleted', describeChanges(changes));
            assertEqual('/b.txt', conflicts.map((conflict) => conflict.path).join(','));
            assertEqual(0, (await ws.status()).changes.length, 'the rejection wrote nothing');

            for (const { path: filePath, newOid, newMode } of changes.filter((change) => change.newOid === null)) {
                await put(filePath, newOid, newMode);
            }
            for (const { path: filePath, newOid, newMode } of changes.filter((change) => change.newOid !== null)) {
                await put(filePath, newOid, newMode);
            }
            for (const conflict of conflicts) {
                await put(conflict.path, conflict.baseOid, conflict.baseMode);
            }

            const pushed = await ws.sync({ message: 'Undo the last publish' });
            assertEqual(true, pushed.isPushed);
            assertEqual(await revParse(gitDir, `${ previous.commit }^{tree}`), await revParse(gitDir, `${ pushed.commit }^{tree}`));
        });

        itChecked('skips paths already at the base\'s version, and an all no-op revert pushes nothing', async ({ createRemote, newSubject }) => {
            const { url } = await createRemote({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
            const subject = await newSubject(url);
            await subject.sync();
            const c1 = (await syncEdits(subject, { '/a.txt': 'a1\n', '/b.txt': 'b1\n' })).commit;
            await syncEdits(subject, { '/a.txt': 'a\n' });

            const result = await subject.revert(c1);
            assertEqual('/b.txt modified', describeChanges(result.changes));
            const reverted = await subject.sync();
            assertEqual(true, reverted.isPushed);

            const again = await subject.revert(c1);
            assertEqual('[]', JSON.stringify(again.changes));
            assertEqual(0, (await subject.status()).changes.length);
            const idle = await subject.sync();
            assertEqual(false, idle.isPushed);
            assertEqual(reverted.commit, idle.commit);
        });

        itChecked('conflicts at a directory where the reversal would write a file over a later file', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a': 'file\n', 'keep.txt': 'keep\n' });
            const subject = await newSubject(url);
            const clone = await subject.sync();
            await subject.fs.rm('/a');
            await subject.fs.mkdir('/a');
            await subject.fs.writeFile('/a/x.txt', 'x\n');
            const c1 = (await subject.sync()).commit;
            await syncEdits(subject, { '/a/later.txt': 'later\n' });
            const before = await captureWorkspaceState(subject);

            const error = await catchAsyncError(() => subject.revert(c1));

            assertGitError('Conflict', 'revert-conflict', error);
            assertEqual('/a', error.data.conflicts.map((entry) => entry.path).join(','));
            const [ conflict ] = error.data.conflicts;
            assertEqual(null, conflict.currentOid);
            assertEqual(null, conflict.currentMode);
            assertEqual(null, conflict.commitOid);
            assertEqual((await listRemoteTree(gitDir, clone.commit)).get('/a').oid, conflict.baseOid);
            await assertWorkspaceStateUnchanged(before, subject);
        });

        itChecked('reverts a root commit the workspace made against the empty tree', async ({ createRemote, newSubject }) => {
            const empty = await createRemote(null);
            const subject = await newSubject(empty.url);
            await subject.fs.writeFile('/a.txt', 'a\n');
            await subject.fs.mkdir('/dir');
            await subject.fs.writeFile('/dir/b.txt', 'b\n');
            const root = await subject.sync();
            assertEqual('', (await subject.readCommitInfo(root.commit)).parents.join(','));

            const result = await subject.revert(root.commit);
            assertEqual(null, result.base);
            assertEqual('/a.txt deleted\n/dir/b.txt deleted', describeChanges(result.changes));
            const pushed = await subject.sync();
            assertEqual(EMPTY_TREE_OID, await revParse(empty.gitDir, `${ pushed.commit }^{tree}`));

            const other = await createRemote(null);
            const second = await newSubject(other.url);
            await second.fs.writeFile('/a.txt', 'a\n');
            const secondRoot = await second.sync();
            await syncEdits(second, { '/later.txt': 'later\n' });

            const partial = await second.revert(secondRoot.commit);
            assertEqual('/a.txt deleted', describeChanges(partial.changes));
            await second.sync();
            assertEqual('/later.txt', [ ...(await listRemoteTree(other.gitDir, BRANCH)).keys() ].join(','));
        });

        itChecked('refuses a merge commit without base, and reverts it against a given base', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n' });
            const first = await revParse(gitDir, BRANCH);
            const side = await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'b\n' }, date: FIXED_DATE });
            const tree = await revParse(gitDir, `${ side }^{tree}`);
            const { stdout } = await runGit([ '--git-dir', gitDir, 'commit-tree', tree, '-p', first, '-p', side, '-m', 'Merge' ]);
            const merge = Buffer.from(stdout).toString('utf8').trim();
            await runGit([ '--git-dir', gitDir, 'update-ref', `refs/heads/${ BRANCH }`, merge ]);
            const subject = await newSubject(url);
            await subject.sync();
            const before = await captureWorkspaceState(subject);

            const error = await catchAsyncError(() => subject.revert(merge));

            assertGitError('InvalidArgument', 'base-required', error);
            assertEqual(merge, error.data.oid);
            assertEqual(`${ first },${ side }`, error.data.parents.join(','));
            await assertWorkspaceStateUnchanged(before, subject);

            const result = await subject.revert(merge, { base: first });
            assertEqual(first, result.base);
            assertEqual('/b.txt deleted', describeChanges(result.changes));
        });

        itChecked('rejects a dirty draft and a deferred path with draft-not-clean before any request', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const target = (await syncEdits(subject, { '/new.txt': 'new\n' })).commit;

            let requests = 0;
            const counting = () => [ 'upload-pack-discovery', 'upload-pack-post', 'receive-pack-discovery', 'receive-pack-post' ]
                .map((when) => ({
                    when,
                    nth: 'every',
                    run() {
                        requests += 1;
                    },
                }));

            await subject.fs.writeFile('/README.md', '# Dirty\n');
            const dirty = await catchAsyncError(() => subject.revert(target, { base: clone.commit }, counting()));
            assertGitError('Conflict', 'draft-not-clean', dirty);
            assertEqual('changes,deferred,reason', Object.keys(dirty.data).sort().join(','));
            assertEqual(JSON.stringify([ { path: '/README.md', status: 'modified' } ]), JSON.stringify(dirty.data.changes));
            assertEqual('[]', JSON.stringify(dirty.data.deferred));
            await subject.discard();

            await deferTwoPaths(gitDir, subject);
            await subject.fs.writeFile('/README.md', '# Remote\n');
            await subject.fs.rm('/src/lib/util.js');
            assertEqual(0, (await subject.status()).changes.length);
            const before = await captureWorkspaceState(subject);

            const deferred = await catchAsyncError(() => subject.revert(target, undefined, counting()));
            assertGitError('Conflict', 'draft-not-clean', deferred);
            assertEqual('[]', JSON.stringify(deferred.data.changes));
            assertEqual('/README.md,/src/lib/util.js', deferred.data.deferred.join(','));
            await assertWorkspaceStateUnchanged(before, subject);
            assertEqual(0, requests, 'no request');
        });

        itChecked('fetches a commit and base the workspace never held, and rejects one no ref reaches', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n' });
            const r0 = await revParse(gitDir, BRANCH);
            const r1 = await pushOtherWriterCommit(gitDir, { files: { 'a.txt': 'a1\n' }, date: FIXED_DATE });
            const r2 = await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'b\n' }, date: FIXED_DATE });
            const subject = await newSubject(url);
            await subject.sync();
            assertEqual(false, await isStored(subject, r1));
            assertEqual(false, await isStored(subject, r0));

            let fetches = 0;
            const result = await subject.revert(r1, undefined, [ {
                when: 'upload-pack-post',
                nth: 'every',
                run() {
                    fetches += 1;
                },
            } ]);

            assertEqual(2, fetches, 'the commit and its parent');
            assertEqual(r0, result.base);
            assertEqual('/a.txt modified', describeChanges(result.changes));
            assertEqual('a\n', await readText(subject.fs, '/a.txt'));
            await subject.discard();

            const unreachable = await pushOtherWriterCommit(gitDir, { files: { 'gone.txt': 'gone\n' }, date: FIXED_DATE });
            await runGit([ '--git-dir', gitDir, 'update-ref', `refs/heads/${ BRANCH }`, r2 ]);
            const before = await captureWorkspaceState(subject);

            const error = await catchAsyncError(() => subject.revert(unreachable));

            assertGitError('NotFound', 'commit-unavailable', error);
            assertEqual(unreachable, error.data.oid);
            await assertWorkspaceStateUnchanged(before, subject);
        });

        itChecked('refuses a base holding a symlink at a reversed path before reporting conflicts', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n' });
            await pushOtherWriterCommit(gitDir, { files: { 'link': { symlink: 'a.txt' } }, date: FIXED_DATE });
            const target = await pushOtherWriterCommit(gitDir, { files: { 'a.txt': 'a1\n' }, deletes: [ 'link' ], date: FIXED_DATE });
            await pushOtherWriterCommit(gitDir, { files: { 'a.txt': 'a2\n' }, date: FIXED_DATE });
            const subject = await newSubject(url);
            await subject.sync();
            const before = await captureWorkspaceState(subject);

            const error = await catchAsyncError(() => subject.revert(target));

            assertGitError('Unsupported', 'symlink', error);
            assertEqual('/link', error.data.path);
            await assertWorkspaceStateUnchanged(before, subject);
        });

        itChecked('rejects draft-changed when a write lands during a revert\'s fetch', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n' });
            const r1 = await pushOtherWriterCommit(gitDir, { files: { 'a.txt': 'a1\n' }, date: FIXED_DATE });
            await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'b\n' }, date: FIXED_DATE });
            const subject = await newSubject(url);
            await subject.sync();

            const error = await catchAsyncError(() => subject.revert(r1, undefined, [ {
                when: 'upload-pack-post',
                nth: 1,
                vfsCalls: [ { method: 'writeFile', args: [ '/during.txt', 'during\n' ] } ],
            } ]));

            assertGitError('Conflict', 'draft-changed', error);
            assertEqual('a1\n', await readText(subject.fs, '/a.txt'));
            assertEqual('/during.txt added', describeChanges((await subject.status()).changes));
        });

        itChecked('revert removes an untracked file the reversal\'s .gitignore exposes, and the sync does not push it', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n', '.gitignore': '*.log\n' });
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const c1 = (await syncEdits(subject, { '/.gitignore': '*.log\nsecret.env\n' })).commit;
            await subject.fs.writeFile('/secret.env', 'TOKEN=1\n');
            await subject.fs.writeFile('/keep.log', 'still ignored\n');

            const result = await subject.revert(c1);

            assertEqual('/.gitignore modified', describeChanges(result.changes));
            assertEqual('/secret.env', result.removedUntracked.join(','));
            assertEqual(false, await exists(subject.fs, '/secret.env'));
            assertEqual('still ignored\n', await readText(subject.fs, '/keep.log'));
            assertEqual('/.gitignore modified', describeChanges((await subject.status()).changes));

            const pushed = await subject.sync();
            assertEqual('/.gitignore modified', describeChanges(pushed.committed));
            assertEqual(false, (await listRemoteTree(gitDir, BRANCH)).has('/secret.env'));
            assertEqual(await revParse(gitDir, `${ clone.commit }^{tree}`), await revParse(gitDir, `${ pushed.commit }^{tree}`));
        });

        itChecked('syncs a revert through a moved remote: replayed on other paths, stopped on the same path', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
            const subject = await newSubject(url);
            await subject.sync();

            const c1 = (await syncEdits(subject, { '/a.txt': 'a1\n' })).commit;
            await subject.revert(c1);
            await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'b2\n' }, date: FIXED_DATE });
            const replayed = await subject.sync();
            assertEqual(true, replayed.isPushed);
            assertEqual('/b.txt modified', describeChanges(replayed.pulled));
            assertEqual('a\n', await readRemoteText(gitDir, BRANCH, '/a.txt'));
            assertEqual('b2\n', await readRemoteText(gitDir, BRANCH, '/b.txt'));
            assertLinearHistory(await listParents(gitDir, BRANCH));

            const c2 = (await syncEdits(subject, { '/a.txt': 'a2\n' })).commit;
            await subject.revert(c2);
            await pushOtherWriterCommit(gitDir, { files: { 'a.txt': 'a3\n' }, date: FIXED_DATE });
            const stopped = await stopAndCatch(subject);
            assertEqual('/a.txt', stopped.conflicts.map((entry) => entry.path).join(','));
        });

        itChecked('rejects revert before the first sync, and bad arguments with TypeError', async ({ createBaseRemote, newSubject }) => {
            const { url } = await createBaseRemote();
            const subject = await newSubject(url);

            assertGitError('NotFound', 'not-cloned', await catchAsyncError(() => subject.revert(ZERO_OID)));
            const bad = [
                [ 'abc' ],
                [ ZERO_OID.replace(/0/g, 'A') ],
                [ null ],
                [ ZERO_OID, null ],
                [ ZERO_OID, 'base' ],
                [ ZERO_OID, { base: 'abc' } ],
                [ ZERO_OID, { base: null } ],
            ];
            for (const args of bad) {
                const error = await catchAsyncError(() => subject.revert(...args));
                assertEqual('TypeError', error?.name, `rejects ${ JSON.stringify(args) }`);
            }
        });

        itChecked('finds files a .gitignore edit un-ignores after a sync', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const { fs } = subject;

            await fs.mkdir('/build');
            await fs.writeFile('/build/old.txt', 'old\n');

            const idle = await subject.sync();
            assertEqual(false, idle.isPushed);
            assertEqual(0, (await subject.status()).changes.length);

            await fs.writeFile('/.gitignore', '*.log\n');
            assertEqual('/.gitignore modified\n/build/old.txt added', describeChanges((await subject.status()).changes));

            const result = await subject.sync();
            assertEqual('/.gitignore modified\n/build/old.txt added', describeChanges(result.committed));
            assertEqual((await fs.stat('/build/old.txt')).oid, (await listRemoteTree(gitDir, BRANCH)).get('/build/old.txt').oid);
        });

        itChecked('rejects with the diverged details and changes nothing', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url, { gcGraceMs: 0 });
            const clone = await subject.sync();
            const { fs } = subject;

            // Garbage probe: the first blob of an ignored file, unreferenced
            // once it is overwritten.
            await fs.writeFile('/scratch.log', 'probe one\n');
            const probeOid = (await fs.stat('/scratch.log')).oid;
            await fs.writeFile('/scratch.log', 'probe two\n');

            await fs.writeFile('/src/main.js', 'local main\n');
            await fs.rm('/README.md');
            await fs.writeFile('/docs/guide/intro.md', 'Local intro\n');
            await fs.writeFile('/bin/run.sh', '#!/bin/sh\necho local\n');
            await fs.writeFile('/new.txt', 'new\n');

            const otherTip = await pushOtherWriterCommit(gitDir, {
                files: {
                    'src/main.js': 'remote main\n',
                    'README.md': '# Remote\n',
                    'bin/run.sh': '#!/bin/sh\necho run\n',
                    'other.txt': 'other\n',
                },
                deletes: [ 'docs/guide/intro.md' ],
                date: FIXED_DATE,
            });

            const before = await captureWorkspaceState(subject);
            const localFiles = await listVfsFiles(fs);
            const baseTree = await listRemoteTree(gitDir, clone.commit);
            const remoteTree = await listRemoteTree(gitDir, otherTip);

            const error = await catchAsyncError(() => subject.sync());

            const conflictPaths = [ '/README.md', '/bin/run.sh', '/docs/guide/intro.md', '/src/main.js' ];
            assertDiverged(error, {
                baseCommit: clone.commit,
                remoteCommit: otherTip,
                conflicts: conflictPaths.map((conflictPath) => expectConflict(conflictPath, baseTree, localFiles, remoteTree)),
            });

            const { localCommit, conflicts } = error.data;
            const [ readme, runScript, intro ] = conflicts;
            assertEqual(null, readme.localOid);
            assertEqual(null, intro.remoteOid);
            assertEqual('100755', runScript.baseMode);
            assertEqual('100755', runScript.localMode);
            assertEqual('100644', runScript.remoteMode);
            assert(runScript.localOid !== runScript.baseOid, 'run.sh has new local content');
            assertEqual(runScript.baseOid, runScript.remoteOid);

            assert(localCommit !== clone.commit && localCommit !== otherTip, 'localCommit is the local commit');
            assertEqual(localCommit, await subject.readRef(`refs/heads/${ BRANCH }`));
            assert((await readCommitText(subject, localCommit)).includes(`\nparent ${ clone.commit }\n`), 'L has parent S');
            assertEqual(otherTip, await subject.readRef(`refs/remotes/origin/${ BRANCH }`));

            await assertWorkspaceStateUnchanged(before, subject);
            await assertOnlyBranchRef(gitDir);
            assertEqual(otherTip, await revParse(gitDir, BRANCH));

            const conflictOids = listConflictOids(conflicts);
            await assertBlobsReadable(subject, conflictOids, 'after the rejection');
            const remoteMain = conflicts.find((entry) => entry.path === '/src/main.js');
            assertEqual('remote main\n', new TextDecoder().decode((await subject.readObject(remoteMain.remoteOid)).data));

            // No prune ran; a prune now removes the probe but no conflict oid.
            assertEqual('blob', (await subject.readObject(probeOid))?.type);
            await subject.prune();
            assertEqual(null, await subject.readObject(probeOid));
            await assertBlobsReadable(subject, conflictOids, 'after prune');
        });

        itChecked('rejects again on a retry until the conflict is gone', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/src/main.js', 'local main\n');
            await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote main\n' }, date: FIXED_DATE });

            const before = await captureWorkspaceState(subject);
            const first = await catchAsyncError(() => subject.sync());
            assertGitError('Conflict', 'diverged', first);
            assertEqual('/src/main.js', first.data.conflicts.map((entry) => entry.path).join(','));

            const secondTip = await pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'other\n' }, date: FIXED_DATE });
            const second = await catchAsyncError(() => subject.sync());
            assertGitError('Conflict', 'diverged', second);
            assertEqual('/src/main.js', second.data.conflicts.map((entry) => entry.path).join(','));
            assertEqual(secondTip, second.data.remoteCommit);
            assertEqual(clone.commit, second.data.baseCommit);
            assertEqual(secondTip, await subject.readRef(`refs/remotes/origin/${ BRANCH }`));
            await assertWorkspaceStateUnchanged(before, subject);

            // The remote takes the local text: an identical change.
            await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'local main\n' }, date: FIXED_DATE });
            const result = await subject.sync();

            assertEqual(clone.commit, result.previousCommit);
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));
            assertEqual(0, (await subject.status()).changes.length);
            await assertOnlyBranchRef(gitDir);
        });

        itChecked('replays and pushes when nothing conflicts', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/new.txt', 'new\n');
            await fs.writeFile('/src/lib/util.js', 'export const util = 2;\n');
            await fs.rm('/docs/guide/intro.md');
            await fs.setExecutable('/src/main.js', true);

            const otherTip = await pushOtherWriterCommit(gitDir, {
                files: { 'other.txt': 'other\n', 'README.md': '# Remote\n' },
                date: FIXED_DATE,
            });

            // A moved remote: the local changes are replayed onto it.
            const result = await subject.sync();
            assertEqual(SYNC_RESULT_KEYS, Object.keys(result).sort().join(','), 'sync result keys');
            assertEqual(true, result.isPushed);
            assertEqual(clone.commit, result.previousCommit);
            assertEqual(result.commit, await revParse(gitDir, BRANCH));
            assertEqual(otherTip, await readCommitField(gitDir, BRANCH, '%P'));
            assertEqual([
                '/docs/guide/intro.md deleted',
                '/new.txt added',
                '/src/lib/util.js modified',
                '/src/main.js modified',
            ].join('\n'), describeChanges(result.committed));
            assertEqual('/README.md modified\n/other.txt added', describeChanges(result.pulled));
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));

            // An unmoved remote: the local commit is pushed as it is.
            await fs.writeFile('/more.txt', 'more\n');
            const unmoved = await subject.sync();
            assertEqual(true, unmoved.isPushed);
            assertEqual(1, unmoved.attempts);
            assertEqual('/more.txt added', describeChanges(unmoved.committed));
            assertEqual(result.commit, await readCommitField(gitDir, BRANCH, '%P'));
            await assertOnlyBranchRef(gitDir);
        });

        itChecked('rejects with the conflict first met on a retry, leaving refs/heads at the failed candidate', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/src/main.js', 'local main\n');
            const firstTip = await pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'other\n' }, date: FIXED_DATE });

            const before = await captureWorkspaceState(subject);
            const localFiles = await listVfsFiles(fs);
            const baseTree = await listRemoteTree(gitDir, clone.commit);
            let secondTip = null;

            // Discovery 1 is the push of the first candidate, replayed on the
            // first tip.
            const error = await catchAsyncError(() => subject.sync({}, [ {
                when: 'receive-pack-discovery',
                nth: 1,
                run: async () => {
                    secondTip = await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote main\n' }, date: FIXED_DATE });
                },
            } ]));

            const remoteTree = await listRemoteTree(gitDir, secondTip);
            assertDiverged(error, {
                baseCommit: clone.commit,
                remoteCommit: secondTip,
                conflicts: [ expectConflict('/src/main.js', baseTree, localFiles, remoteTree) ],
            });
            assertEqual(secondTip, await subject.readRef(`refs/remotes/origin/${ BRANCH }`));

            const leftover = await subject.readRef(`refs/heads/${ BRANCH }`);
            assert(leftover !== error.data.localCommit && leftover !== clone.commit, 'refs/heads is neither L nor S');
            assert((await readCommitText(subject, leftover)).includes(`\nparent ${ firstTip }\n`), 'the failed candidate has parent R1');

            assertEqual(secondTip, await revParse(gitDir, BRANCH));
            await assertOnlyBranchRef(gitDir);
            await assertWorkspaceStateUnchanged(before, subject);

            // The next sync starts from the synced commit, not the leftover ref.
            const next = await stopAndCatch(subject);
            assertEqual(clone.commit, next.baseCommit);
            assert((await readCommitText(subject, next.localCommit)).includes(`\nparent ${ clone.commit }\n`), 'the next L has parent S');

            const result = await subject.sync({ onto: next.remoteCommit });
            assertEqual(clone.commit, result.previousCommit);
            assertEqual(secondTip, await readCommitField(gitDir, BRANCH, '%P'));
            assertEqual('local main\n', await readRemoteText(gitDir, BRANCH, '/src/main.js'));
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));
        });

        itChecked('leaves refs/heads at the local commit, and the next sync starts from the synced commit', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/src/main.js', 'local main\n');
            await fs.writeFile('/new.txt', 'new\n');
            const otherTip = await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote main\n' }, date: FIXED_DATE });

            const error = await catchAsyncError(() => subject.sync());
            assertGitError('Conflict', 'diverged', error);
            assertEqual('/src/main.js', error.data.conflicts.map((entry) => entry.path).join(','));
            assertEqual(error.data.localCommit, await subject.readRef(`refs/heads/${ BRANCH }`));

            // Resolved as a caller would: the local text becomes the remote's.
            await fs.writeFile('/src/main.js', 'remote main\n');
            const result = await subject.sync();
            const tip = await revParse(gitDir, BRANCH);

            assertEqual(true, result.isPushed);
            assertEqual(tip, result.commit);
            assertEqual(clone.commit, result.previousCommit);
            assertEqual('/new.txt added', describeChanges(result.committed));
            assertEqual(otherTip, await readCommitField(gitDir, tip, '%P'));
            assertEqual('remote main\n', await readRemoteText(gitDir, tip, '/src/main.js'));
            assertEqual(tip, await subject.readRef(`refs/heads/${ BRANCH }`));
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));
        });

        itChecked('reports deferred paths, with an unmoved and a moved remote', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const { fs } = subject;

            await pushOtherWriterCommit(gitDir, { files: { 'README.md': '# Remote\n' }, deletes: [ 'src/lib/util.js' ], date: FIXED_DATE });
            const deferring = await subject.sync({}, [ {
                when: 'upload-pack-post',
                nth: 1,
                vfsCalls: [
                    { method: 'writeFile', args: [ '/README.md', '# During sync\n' ] },
                    { method: 'writeFile', args: [ '/src/lib/util.js', 'during sync\n' ] },
                ],
            } ]);
            assertEqual('/README.md,/src/lib/util.js', deferring.deferred.slice().sort().join(','));

            const before = await captureWorkspaceState(subject);
            assertEqual('/README.md,/src/lib/util.js', before.status.deferred.slice().sort().join(','));
            const localFiles = await listVfsFiles(fs);
            const deferringTree = await listRemoteTree(gitDir, deferring.commit);
            const conflictPaths = [ '/README.md', '/src/lib/util.js' ];

            // The remote has not moved: R is S.
            const unmoved = await catchAsyncError(() => subject.sync());
            assertDiverged(unmoved, {
                baseCommit: deferring.commit,
                remoteCommit: deferring.commit,
                conflicts: conflictPaths.map((conflictPath) => expectConflict(conflictPath, deferringTree, localFiles, deferringTree)),
            });

            const [ readme, util ] = unmoved.data.conflicts;
            assertEqual(readme.baseOid, readme.remoteOid);
            assertEqual(deferringTree.get('/README.md').oid, readme.remoteOid);
            assertEqual((await fs.stat('/README.md')).oid, readme.localOid);
            assertEqual(null, util.baseOid);
            assertEqual(null, util.remoteOid);
            assertEqual((await fs.stat('/src/lib/util.js')).oid, util.localOid);
            await assertWorkspaceStateUnchanged(before, subject);

            const movedTip = await pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'other\n' }, date: FIXED_DATE });
            const moved = await catchAsyncError(() => subject.sync());
            assertDiverged(moved, {
                baseCommit: deferring.commit,
                remoteCommit: movedTip,
                conflicts: unmoved.data.conflicts,
            });
            assert(moved.data.remoteCommit !== moved.data.baseCommit, 'the remote moved');
            await assertWorkspaceStateUnchanged(before, subject);
            await assertOnlyBranchRef(gitDir);
        });

        itChecked('reports file-versus-directory conflicts once, where they clash', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.mkdir('/a');
            await fs.writeFile('/a/x', 'local x\n');
            await fs.writeFile('/a/z', 'local z\n');
            await fs.writeFile('/b', 'local b\n');
            await fs.writeFile('/README.md', '# Local\n');
            await fs.writeFile('/docs/guide/intro.md', 'Local intro\n');

            const otherTip = await pushOtherWriterCommit(gitDir, {
                files: {
                    'a': 'remote a\n',
                    'b/y': 'remote y\n',
                    'README.md/part.md': 'part\n',
                    'docs/guide': 'remote guide\n',
                },
                deletes: [ 'README.md', 'docs/guide' ],
                date: FIXED_DATE,
            });

            const before = await captureWorkspaceState(subject);
            const localFiles = await listVfsFiles(fs);
            const baseTree = await listRemoteTree(gitDir, clone.commit);
            const remoteTree = await listRemoteTree(gitDir, otherTip);

            const error = await catchAsyncError(() => subject.sync());

            const conflictPaths = [ '/README.md', '/a', '/b', '/docs/guide' ];
            assertDiverged(error, {
                baseCommit: clone.commit,
                remoteCommit: otherTip,
                conflicts: conflictPaths.map((conflictPath) => expectConflict(conflictPath, baseTree, localFiles, remoteTree)),
            });

            const [ readme, a, b, guide ] = error.data.conflicts;
            assertEqual(baseTree.get('/README.md').oid, readme.baseOid);
            assertEqual(localFiles.get('/README.md').oid, readme.localOid);
            assertEqual(null, readme.remoteOid);
            assertEqual(null, a.baseOid);
            assertEqual(null, a.localOid);
            assertEqual(remoteTree.get('/a').oid, a.remoteOid);
            assertEqual(null, b.baseOid);
            assertEqual(localFiles.get('/b').oid, b.localOid);
            assertEqual(null, b.remoteOid);
            assertEqual(null, guide.baseOid);
            assertEqual(null, guide.localOid);
            assertEqual(remoteTree.get('/docs/guide').oid, guide.remoteOid);

            await assertWorkspaceStateUnchanged(before, subject);
            await assertOnlyBranchRef(gitDir);
            assertEqual(otherTip, await revParse(gitDir, BRANCH));
        });

        itChecked('reports a local file replacing a directory once, where they clash', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.rm('/docs/guide', { recursive: true });
            await fs.writeFile('/docs/guide', 'local guide\n');
            await fs.rm('/src', { recursive: true });
            await fs.writeFile('/src', 'local src\n');

            const otherTip = await pushOtherWriterCommit(gitDir, {
                files: {
                    'docs/guide/intro.md': 'Remote intro\n',
                    'docs/guide/more.md': 'More\n',
                    'src/main.js': 'remote main\n',
                },
                deletes: [ 'src/lib/util.js' ],
                date: FIXED_DATE,
            });

            const before = await captureWorkspaceState(subject);
            const localFiles = await listVfsFiles(fs);
            const baseTree = await listRemoteTree(gitDir, clone.commit);
            const remoteTree = await listRemoteTree(gitDir, otherTip);

            const error = await catchAsyncError(() => subject.sync());

            const conflictPaths = [ '/docs/guide', '/src' ];
            assertDiverged(error, {
                baseCommit: clone.commit,
                remoteCommit: otherTip,
                conflicts: conflictPaths.map((conflictPath) => expectConflict(conflictPath, baseTree, localFiles, remoteTree)),
            });

            for (const [ i, conflictPath ] of conflictPaths.entries()) {
                const entry = error.data.conflicts[i];
                assertEqual(null, entry.baseOid);
                assertEqual(localFiles.get(conflictPath).oid, entry.localOid);
                assertEqual(null, entry.remoteOid);
            }

            await assertWorkspaceStateUnchanged(before, subject);
            await assertOnlyBranchRef(gitDir);
            assertEqual(otherTip, await revParse(gitDir, BRANCH));
        });

        itChecked('takes an identical change on both sides as no conflict', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();

            await subject.fs.writeFile('/src/main.js', 'same\n');
            await subject.fs.rm('/README.md');
            const otherTip = await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'same\n' }, deletes: [ 'README.md' ], date: FIXED_DATE });

            const result = await subject.sync();

            assertEqual(false, result.isPushed);
            assertEqual(otherTip, result.commit);
            assertEqual(otherTip, await revParse(gitDir, BRANCH));
            await assertOnlyBranchRef(gitDir);
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(subject.fs)));
            assertEqual(0, (await subject.status()).changes.length);
        });

        itChecked('keeps writes made during a stopped sync as local changes', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/src/main.js', 'local main\n');
            const snapshotOid = (await fs.stat('/src/main.js')).oid;
            await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote main\n' }, date: FIXED_DATE });

            const first = await catchAsyncError(() => subject.sync({}, [ {
                when: 'upload-pack-post',
                nth: 1,
                vfsCalls: [
                    { method: 'writeFile', args: [ '/during.txt', 'during\n' ] },
                    { method: 'writeFile', args: [ '/src/lib/util.js', 'during util\n' ] },
                    { method: 'writeFile', args: [ '/src/main.js', 'during main\n' ] },
                ],
            } ]));

            assertGitError('Conflict', 'diverged', first);
            assertEqual('/src/main.js', first.data.conflicts.map((entry) => entry.path).join(','));
            assertEqual(snapshotOid, first.data.conflicts[0].localOid);

            assertEqual('during\n', await readText(fs, '/during.txt'));
            assertEqual('during util\n', await readText(fs, '/src/lib/util.js'));
            assertEqual('during main\n', await readText(fs, '/src/main.js'));
            const duringOid = (await fs.stat('/src/main.js')).oid;
            assert(duringOid !== snapshotOid, 'the during-sync write has new content');

            const status = await subject.status();
            assertEqual(clone.commit, status.commit);
            assertEqual('/during.txt added\n/src/lib/util.js modified\n/src/main.js modified', describeChanges(status.changes));
            assertEqual(0, status.deferred.length);

            const second = await catchAsyncError(() => subject.sync());
            assertGitError('Conflict', 'diverged', second);
            assertEqual('/src/main.js', second.data.conflicts.map((entry) => entry.path).join(','));
            assertEqual(duringOid, second.data.conflicts[0].localOid);

            // Resolved by keeping the during-sync text: every write is pushed.
            const result = await subject.sync({ onto: second.data.remoteCommit });
            assertEqual('/during.txt added\n/src/lib/util.js modified\n/src/main.js modified', describeChanges(result.committed));
            assertEqual('during main\n', await readRemoteText(gitDir, BRANCH, '/src/main.js'));
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));
        });

        itChecked('rejects a pulled symlink before reporting a conflict', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/src/main.js', 'local main\n');
            await pushOtherWriterCommit(gitDir, { files: { 'link': { symlink: 'README.md' }, 'src/main.js': 'remote main\n' }, date: FIXED_DATE });

            const before = await captureWorkspaceState(subject);
            const localFiles = await listVfsFiles(fs);

            const unsupported = await catchAsyncError(() => subject.sync());
            assertGitError('Unsupported', 'symlink', unsupported);
            assertEqual('/link', unsupported.data.path);
            await assertWorkspaceStateUnchanged(before, subject);
            await assertOnlyBranchRef(gitDir);

            const tip = await pushOtherWriterCommit(gitDir, { deletes: [ 'link' ], date: FIXED_DATE });
            const error = await catchAsyncError(() => subject.sync());
            assertDiverged(error, {
                baseCommit: clone.commit,
                remoteCommit: tip,
                conflicts: [ expectConflict('/src/main.js', await listRemoteTree(gitDir, clone.commit), localFiles, await listRemoteTree(gitDir, tip)) ],
            });
            await assertWorkspaceStateUnchanged(before, subject);
        });

        itChecked('with onto, commits the resolution as one linear commit on the outside commit', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/a.txt', 'a local\n');
            const outside = await pushOtherWriterCommit(gitDir, { files: { 'a.txt': 'a remote\n', 'b.txt': 'b remote\n' }, date: FIXED_DATE });

            const stopped = await stopAndCatch(subject);
            assertEqual(outside, stopped.remoteCommit);

            await fs.writeFile('/a.txt', 'a merged\n');
            const result = await subject.sync({ onto: stopped.remoteCommit });

            assertEqual(true, result.isPushed);
            assertEqual(1, result.attempts);
            assertEqual(clone.commit, result.previousCommit);
            assertEqual('/a.txt modified', describeChanges(result.committed));
            assertEqual('/b.txt modified', describeChanges(result.pulled));

            assertEqual(result.commit, await revParse(gitDir, BRANCH));
            const history = await listParents(gitDir, BRANCH);
            assertEqual(`${ result.commit } ${ outside }`, history[0].join(' '));
            assertLinearHistory(history);
            assertEqual('Update 1 file\n\nM a.txt', await readCommitField(gitDir, BRANCH, '%B'));

            assertEqual('a merged\n', await readRemoteText(gitDir, BRANCH, '/a.txt'));
            assertEqual('b remote\n', await readRemoteText(gitDir, BRANCH, '/b.txt'));
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));

            const status = await subject.status();
            assertEqual(0, status.changes.length);
            assertEqual(0, status.deferred.length);
            assertEqual(result.commit, status.commit);
            await assertOnlyBranchRef(gitDir);
            await fsckStrict(gitDir);
        });

        itChecked('with onto, keeps mine or theirs per conflicting path', async ({ createRemote, newSubject }) => {
            const combinations = [ [ 'mine', 'theirs' ], [ 'theirs', 'mine' ], [ 'mine', 'mine' ] ];

            for (const combination of combinations) {
                const label = combination.join(',');
                const { gitDir, url } = await createRemote({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' });
                const subject = await newSubject(url);
                await subject.sync();
                const { fs } = subject;

                await fs.writeFile('/a.txt', 'a local\n');
                await fs.writeFile('/c.txt', 'c local\n');
                await pushOtherWriterCommit(gitDir, { files: { 'a.txt': 'a remote\n', 'b.txt': 'b remote\n', 'c.txt': 'c remote\n' }, date: FIXED_DATE });

                const { remoteCommit: onto } = await stopAndCatch(subject);
                const keptMine = [];

                for (const [ index, filePath ] of [ '/a.txt', '/c.txt' ].entries()) {
                    if (combination[index] === 'mine') {
                        keptMine.push(filePath);
                    } else {
                        await fs.writeFile(filePath, await readRemoteText(gitDir, onto, filePath));
                    }
                }

                const localFiles = await listVfsFiles(fs);
                const expected = await listRemoteTree(gitDir, onto);
                keptMine.forEach((filePath) => expected.set(filePath, localFiles.get(filePath)));

                const result = await subject.sync({ onto });

                assertEqual(describeEntries(expected), describeEntries(await listRemoteTree(gitDir, BRANCH)), `${ label }: remote tree`);
                assertEqual(keptMine.map((filePath) => `${ filePath } modified`).join('\n'), describeChanges(result.committed), `${ label }: committed`);
                assertEqual(onto, await readCommitField(gitDir, BRANCH, '%P'), `${ label }: parent`);
                assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)), `${ label }: VFS`);
                await assertOnlyBranchRef(gitDir, `${ label }: remote refs`);
            }
        }, { timeout: 60000 });

        itChecked('with onto, rejects a stale onto before a missing one and changes nothing', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/src/main.js', 'local main\n');
            const first = await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote main\n' }, date: FIXED_DATE });
            assertEqual(first, (await stopAndCatch(subject)).remoteCommit);

            const second = await pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'other\n' }, date: FIXED_DATE });
            assertEqual(second, (await stopAndCatch(subject)).remoteCommit);

            const before = await captureWorkspaceState(subject);
            const refsBefore = await captureRefs(subject);

            assertStaleOnto(await catchAsyncError(() => subject.sync({ onto: first })), second, first);
            await assertWorkspaceStateUnchanged(before, subject);
            assertEqual(JSON.stringify(refsBefore), JSON.stringify(await captureRefs(subject)));
            assertEqual(second, await revParse(gitDir, BRANCH));
            await assertOnlyBranchRef(gitDir);

            // Not in the object store either, yet reported as stale.
            const absent = 'e'.repeat(40);
            assertStaleOnto(await catchAsyncError(() => subject.sync({ onto: absent })), second, absent);
            await assertWorkspaceStateUnchanged(before, subject);
            assertEqual(JSON.stringify(refsBefore), JSON.stringify(await captureRefs(subject)));

            const result = await subject.sync({ onto: second });
            assertEqual(second, await readCommitField(gitDir, BRANCH, '%P'));
            assertEqual('/src/main.js modified', describeChanges(result.committed));
            assertEqual('/other.txt added', describeChanges(result.pulled));
            assertEqual('local main\n', await readRemoteText(gitDir, BRANCH, '/src/main.js'));
            assertEqual('other\n', await readText(fs, '/other.txt'));
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));
        });

        itChecked('with onto, syncs as without it when onto is the synced commit and nothing is deferred', async ({ createBaseRemote, newSubject }) => {
            async function runSync(isOnto, isConflicting) {
                const { gitDir, url } = await createBaseRemote();
                const subject = await newSubject(url);
                const clone = await subject.sync();
                const { fs } = subject;

                await fs.writeFile('/new.txt', 'new\n');
                await fs.writeFile('/src/lib/util.js', 'export const util = 2;\n');
                await fs.rm('/docs/guide/intro.md');
                await fs.setExecutable('/README.md', true);
                if (isConflicting) {
                    await fs.writeFile('/src/main.js', 'local main\n');
                }

                await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote main\n', 'other.txt': 'other\n' }, date: FIXED_DATE });

                const options = isOnto ? { onto: clone.commit } : {};

                if (isConflicting) {
                    const error = await catchAsyncError(() => subject.sync(options));
                    assertGitError('Conflict', 'diverged', error);
                    const localTree = (await readCommitText(subject, error.data.localCommit)).split('\n')[0];
                    return { error, localTree };
                }

                const result = await subject.sync(options);
                assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));

                return {
                    result,
                    tree: await readCommitField(gitDir, BRANCH, '%T'),
                    parent: await readCommitField(gitDir, BRANCH, '%P'),
                };
            }

            // Nothing conflicts: both runs push the same commit.
            const plain = await runSync(false, false);
            const onto = await runSync(true, false);
            assertEqual(plain.tree, onto.tree, 'tree');
            assertEqual(plain.parent, onto.parent, 'parent');
            assertEqual(plain.result.isPushed, onto.result.isPushed, 'isPushed');
            assertEqual(describeChanges(plain.result.committed), describeChanges(onto.result.committed), 'committed');
            assertEqual(describeChanges(plain.result.pulled), describeChanges(onto.result.pulled), 'pulled');
            for (const field of [ 'deferred', 'replacedUntracked', 'attempts' ]) {
                assertEqual(JSON.stringify(plain.result[field]), JSON.stringify(onto.result[field]), field);
            }

            // A conflict: both runs stop with the same details. Each local
            // commit has its own timestamp, so their trees are compared.
            const plainStop = await runSync(false, true);
            const ontoStop = await runSync(true, true);
            const withoutLocalCommit = ({ localCommit: _localCommit, ...data }) => data;
            assertEqual(JSON.stringify(withoutLocalCommit(plainStop.error.data)), JSON.stringify(withoutLocalCommit(ontoStop.error.data)), 'diverged data');
            assertEqual(plainStop.localTree, ontoStop.localTree, 'local commit tree');
            assertEqual('/src/main.js', ontoStop.error.data.conflicts.map((conflict) => conflict.path).join(','));
        }, { timeout: 60000 });

        itChecked('with onto, rejects a bad shape with a TypeError', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const invalidValues = [ 'HEAD', '', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), null, 42, [ 'a'.repeat(40) ] ];

            for (const onto of invalidValues) {
                const error = await catchAsyncError(() => subject.sync({ onto }));
                assertEqual('TypeError', error?.name, `before the clone: ${ JSON.stringify(onto) }`);
            }
            assertGitError('NotFound', 'not-cloned', await catchAsyncError(() => subject.status()));

            await subject.sync();
            await subject.fs.writeFile('/src/main.js', 'local main\n');
            const before = await captureWorkspaceState(subject);
            const tip = await revParse(gitDir, BRANCH);

            for (const onto of invalidValues) {
                const error = await catchAsyncError(() => subject.sync({ onto }));
                assertEqual('TypeError', error?.name, `after the clone: ${ JSON.stringify(onto) }`);
            }
            await assertWorkspaceStateUnchanged(before, subject);
            assertEqual(tip, await revParse(gitDir, BRANCH));
        });

        itChecked('with onto, rejects the first sync as stale and clones nothing', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const tip = await revParse(gitDir, BRANCH);

            assertStaleOnto(await catchAsyncError(() => subject.sync({ onto: tip })), null, tip);

            assertGitError('NotFound', 'not-cloned', await catchAsyncError(() => subject.status()));
            assertEqual(JSON.stringify({ head: null, tracking: null }), JSON.stringify(await captureRefs(subject)));
            assertEqual(0, (await listVfsFiles(subject.fs)).size);
            assertEqual(tip, await revParse(gitDir, BRANCH));

            assertEqual(true, (await subject.sync()).isCloned);
        });

        itChecked('with onto, measures conflicts from onto when the remote moves without a clash', async ({ createRemote, newSubject }) => {
            const { gitDir, subject, onto } = await prepareResolvedStop(createRemote, newSubject);
            const outside = {};

            const result = await subject.sync({ onto }, [ pushBeforeFirstPush(gitDir, { 'd.txt': 'd\n' }, outside) ]);

            assertEqual(2, result.attempts);
            await assertOnlyBranchRef(gitDir);
            assertEqual(outside.tip, await readCommitField(gitDir, BRANCH, '%P'));
            assertEqual('a merged\n', await readRemoteText(gitDir, BRANCH, '/a.txt'));
            assertEqual('e\n', await readRemoteText(gitDir, BRANCH, '/e.txt'));
            assertEqual('d\n', await readRemoteText(gitDir, BRANCH, '/d.txt'));
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(subject.fs)));
        });

        itChecked('with onto, reports a clash after onto with onto as the base', async ({ createRemote, newSubject }) => {
            const { gitDir, subject, clone, onto } = await prepareResolvedStop(createRemote, newSubject);
            const outside = {};
            const before = await captureWorkspaceState(subject);
            const localFiles = await listVfsFiles(subject.fs);

            const error = await catchAsyncError(() => subject.sync({ onto }, [ pushBeforeFirstPush(gitDir, { 'a.txt': 'a again\n' }, outside) ]));

            assertDiverged(error, {
                baseCommit: onto,
                remoteCommit: outside.tip,
                conflicts: [ expectConflict('/a.txt', await listRemoteTree(gitDir, onto), localFiles, await listRemoteTree(gitDir, outside.tip)) ],
            });
            assert((await readCommitText(subject, error.data.localCommit)).includes(`\nparent ${ onto }\n`), 'L has parent O');

            await assertWorkspaceStateUnchanged(before, subject);
            assertEqual(clone.commit, before.status.commit);
            assertEqual(outside.tip, await revParse(gitDir, BRANCH));
            await assertOnlyBranchRef(gitDir);

            await subject.fs.writeFile('/a.txt', 'a merged again\n');
            await subject.sync({ onto: outside.tip });
            assertEqual(outside.tip, await readCommitField(gitDir, BRANCH, '%P'));
            assertEqual('a merged again\n', await readRemoteText(gitDir, BRANCH, '/a.txt'));
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(subject.fs)));
        });

        itChecked('with onto, rejects an onto missing from the object store with NotFound', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();

            await subject.fs.writeFile('/src/main.js', 'local main\n');
            const tip = await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote main\n' }, date: FIXED_DATE });
            assertEqual(tip, (await stopAndCatch(subject)).remoteCommit);

            const tracking = `refs/remotes/origin/${ BRANCH }`;
            const absent = 'e'.repeat(40);
            const before = await captureWorkspaceState(subject);
            const head = await subject.readRef(`refs/heads/${ BRANCH }`);
            assertEqual(true, await subject.updateRef(tracking, absent, tip));

            const error = await catchAsyncError(() => subject.sync({ onto: absent }));

            assertEqual(true, await subject.updateRef(tracking, tip, absent));
            assertEqual('GitError', error?.name);
            assertEqual('NotFound', error.code, error.message);
            assertEqual(absent, error.data?.oid);
            await assertWorkspaceStateUnchanged(before, subject);
            assertEqual(head, await subject.readRef(`refs/heads/${ BRANCH }`));
            assertEqual(tip, await revParse(gitDir, BRANCH));

            await subject.sync({ onto: tip });
            assertEqual(tip, await readCommitField(gitDir, BRANCH, '%P'));
            assertEqual('local main\n', await readRemoteText(gitDir, BRANCH, '/src/main.js'));
        });

        itChecked('with onto, rejects unsupported content between the synced commit and onto', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/src/main.js', 'local main\n');
            const first = await pushOtherWriterCommit(gitDir, { files: { 'link': { symlink: 'README.md' }, 'src/main.js': 'remote main\n' }, date: FIXED_DATE });

            assertGitError('Unsupported', 'symlink', await catchAsyncError(() => subject.sync()));
            assertEqual(first, await subject.readRef(`refs/remotes/origin/${ BRANCH }`));

            const before = await captureWorkspaceState(subject);
            const refsBefore = await captureRefs(subject);

            const error = await catchAsyncError(() => subject.sync({ onto: first }));
            assertGitError('Unsupported', 'symlink', error);
            assertEqual('/link', error.data.path);
            await assertWorkspaceStateUnchanged(before, subject);
            assertEqual(JSON.stringify(refsBefore), JSON.stringify(await captureRefs(subject)));
            assertEqual(first, await revParse(gitDir, BRANCH));
            await assertOnlyBranchRef(gitDir);

            const second = await pushOtherWriterCommit(gitDir, { deletes: [ 'link' ], date: FIXED_DATE });
            const stopped = await stopAndCatch(subject);
            assertEqual(second, stopped.remoteCommit);
            assertEqual(clone.commit, stopped.baseCommit);
            assertEqual('/src/main.js', stopped.conflicts.map((entry) => entry.path).join(','));

            await subject.sync({ onto: second });
            assertEqual(second, await readCommitField(gitDir, BRANCH, '%P'));
            assertEqual('local main\n', await readRemoteText(gitDir, BRANCH, '/src/main.js'));
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(fs)));
        });

        itChecked('with onto, rebases onto a fetched tip without a prior stop', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const clone = await subject.sync();

            await subject.fs.writeFile('/src/main.js', 'local\n');
            let pushes = 0;

            const error = await catchAsyncError(() => subject.sync({}, [ {
                when: 'receive-pack-discovery',
                nth: 'every',
                run: async () => {
                    pushes += 1;
                    await pushOtherWriterCommit(gitDir, { files: { [`other-${ pushes }.txt`]: `${ pushes }\n` }, date: FIXED_DATE });
                },
            } ]));
            assertGitError('PushRejected', 'retries-exhausted', error);

            const onto = await subject.readRef(`refs/remotes/origin/${ BRANCH }`);
            assert(onto !== clone.commit, 'the tracking ref is ahead of the synced commit');

            const result = await subject.sync({ onto });
            assertEqual(clone.commit, result.previousCommit);
            assertEqual(1, result.attempts);
            assertEqual('/src/main.js modified', describeChanges(result.committed));
            assertEqual([ 1, 2, 3, 4, 5 ].map((n) => `/other-${ n }.txt added`).join('\n'), describeChanges(result.pulled));
            assertEqual(onto, await readCommitField(gitDir, BRANCH, '%P'));
            assertEqual(describeEntries(await listRemoteTree(gitDir, BRANCH)), describeEntries(await listVfsFiles(subject.fs)));
        });

        itChecked('with onto, commits and clears deferred paths when onto moved past the synced commit', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            await deferTwoPaths(gitDir, subject);

            const tip = await pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'other\n' }, date: FIXED_DATE });
            const stopped = await stopAndCatch(subject);
            assertEqual(tip, stopped.remoteCommit);
            assertEqual('/README.md,/src/lib/util.js', stopped.conflicts.map((entry) => entry.path).join(','));

            await subject.sync({ onto: tip });
            assertEqual(tip, await readCommitField(gitDir, BRANCH, '%P'));
            await assertDeferredResolved(gitDir, subject);
        });

        itChecked('with onto equal to the synced commit, commits and clears deferred paths', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const deferring = await deferTwoPaths(gitDir, subject);

            const stopped = await stopAndCatch(subject);
            assertEqual(stopped.baseCommit, stopped.remoteCommit, 'unmoved');
            assertEqual(deferring.commit, stopped.baseCommit, 'base');

            const result = await subject.sync({ onto: stopped.baseCommit });

            assertEqual(true, result.isPushed, 'isPushed');
            assertEqual(deferring.commit, await readCommitField(gitDir, BRANCH, '%P'), 'parent');
            assertEqual('/README.md modified\n/src/lib/util.js added', describeChanges(result.committed), 'committed');
            await assertOnlyBranchRef(gitDir, 'remote refs');
            await assertDeferredResolved(gitDir, subject);
        });

        itChecked('with onto, pushes nothing and syncs at onto when every path takes the remote version', async ({ createRemote, newSubject }) => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' });
            const subject = await newSubject(url);
            const clone = await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/a.txt', 'a local\n');
            await fs.writeFile('/c.txt', 'c local\n');
            const onto = await pushOtherWriterCommit(gitDir, { files: { 'a.txt': 'a remote\n', 'b.txt': 'b remote\n', 'c.txt': 'c remote\n' }, date: FIXED_DATE });
            assertEqual(onto, (await stopAndCatch(subject)).remoteCommit);

            await fs.writeFile('/a.txt', 'a remote\n');
            await fs.writeFile('/c.txt', 'c remote\n');

            const result = await subject.sync({ onto });

            assertEqual(false, result.isPushed);
            assertEqual(0, result.attempts);
            assertEqual(onto, result.commit);
            assertEqual(clone.commit, result.previousCommit);
            assertEqual(0, result.committed.length);
            assert(result.pulled.some((change) => change.path === '/b.txt'), 'pulled /b.txt');

            assertEqual(onto, await revParse(gitDir, BRANCH));
            await assertOnlyBranchRef(gitDir);
            assertEqual(describeEntries(await listRemoteTree(gitDir, onto)), describeEntries(await listVfsFiles(fs)));

            const status = await subject.status();
            assertEqual(onto, status.commit);
            assertEqual(0, status.changes.length);
            assertEqual(0, status.deferred.length);
            assertEqual(onto, await subject.readRef(`refs/heads/${ BRANCH }`));
        });

        itChecked('with onto, re-adds a remote-deleted path kept by the caller and keeps an accepted deletion', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const { fs } = subject;

            await fs.writeFile('/src/main.js', 'local main\n');
            await fs.writeFile('/README.md', '# Local\n');
            const onto = await pushOtherWriterCommit(gitDir, { deletes: [ 'src/main.js', 'README.md' ], date: FIXED_DATE });
            const stopped = await stopAndCatch(subject);
            assertEqual(onto, stopped.remoteCommit);
            assertEqual('/README.md,/src/main.js', stopped.conflicts.map((entry) => entry.path).sort().join(','));

            await fs.rm('/README.md');

            const result = await subject.sync({ onto });

            assertEqual('/src/main.js added', describeChanges(result.committed));
            assertEqual(onto, await readCommitField(gitDir, BRANCH, '%P'));
            assertEqual('local main\n', await readRemoteText(gitDir, BRANCH, '/src/main.js'));

            const remoteTree = await listRemoteTree(gitDir, BRANCH);
            assertEqual(false, remoteTree.has('/README.md'));
            assertEqual(false, await exists(fs, '/README.md'));
            assertEqual(describeEntries(remoteTree), describeEntries(await listVfsFiles(fs)));
            await fsckStrict(gitDir);
        });

        itChecked('with onto, resolves file/directory clashes either way into a valid tree with the VFS winning', async ({ createBaseRemote, newSubject }) => {
            const clashes = [
                {
                    label: 'file to directory',
                    localWrite: [ '/README.md', '# Local\n' ],
                    outside: { deletes: [ 'README.md' ], files: { 'README.md/part.md': 'part\n' } },
                    replaced: '/README.md/part.md',
                    mineCommitted: [ '/README.md added', '/README.md/part.md deleted' ],
                    async keepTheirs(fs, gitDir, onto) {
                        await fs.rm('/README.md');
                        await fs.mkdir('/README.md');
                        await fs.writeFile('/README.md/part.md', await readRemoteText(gitDir, onto, '/README.md/part.md'));
                    },
                },
                {
                    label: 'directory to file',
                    localWrite: [ '/docs/guide/intro.md', 'Local intro\n' ],
                    outside: { deletes: [ 'docs/guide' ], files: { 'docs/guide': 'guide\n' } },
                    replaced: '/docs/guide',
                    mineCommitted: [ '/docs/guide deleted', '/docs/guide/intro.md added' ],
                    async keepTheirs(fs, gitDir, onto) {
                        await fs.rm('/docs/guide', { recursive: true });
                        await fs.writeFile('/docs/guide', await readRemoteText(gitDir, onto, '/docs/guide'));
                    },
                },
            ];

            for (const clash of clashes) {
                for (const choice of [ 'mine', 'theirs' ]) {
                    const label = `${ clash.label }, keep ${ choice }`;
                    const { gitDir, url } = await createBaseRemote();
                    const subject = await newSubject(url);
                    await subject.sync();
                    const { fs } = subject;

                    await fs.writeFile(...clash.localWrite);
                    const onto = await pushOtherWriterCommit(gitDir, { ...clash.outside, date: FIXED_DATE });
                    assertEqual(onto, (await stopAndCatch(subject)).remoteCommit, `${ label }: stop`);

                    const expected = await listRemoteTree(gitDir, onto);
                    if (choice === 'mine') {
                        const [ localPath ] = clash.localWrite;
                        expected.delete(clash.replaced);
                        expected.set(localPath, (await listVfsFiles(fs)).get(localPath));
                    } else {
                        await clash.keepTheirs(fs, gitDir, onto);
                    }

                    const result = await subject.sync({ onto });

                    if (choice === 'mine') {
                        assertEqual(true, result.isPushed, `${ label }: isPushed`);
                        assertEqual(onto, await readCommitField(gitDir, BRANCH, '%P'), `${ label }: parent`);
                        assertEqual(clash.mineCommitted.join('\n'), describeChanges(result.committed), `${ label }: committed`);
                    } else {
                        assertEqual(false, result.isPushed, `${ label }: isPushed`);
                        assertEqual(onto, result.commit, `${ label }: commit`);
                        assertEqual(onto, await revParse(gitDir, BRANCH), `${ label }: remote tip`);
                    }

                    await fsckStrict(gitDir);
                    const remoteTree = await listRemoteTree(gitDir, BRANCH);
                    assertEqual(describeEntries(expected), describeEntries(remoteTree), `${ label }: remote tree`);
                    assertEqual(describeEntries(remoteTree), describeEntries(await listVfsFiles(fs)), `${ label }: VFS`);
                    assertEqual(0, (await subject.status()).changes.length, `${ label }: status changes`);
                    await assertOnlyBranchRef(gitDir, `${ label }: remote refs`);
                }
            }
        }, { timeout: 120000 });

        itChecked('with onto, drops local changes that exist only relative to the synced commit', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            await subject.sync();
            const { fs } = subject;

            await fs.rm('/src/lib/util.js');
            await fs.writeFile('/README.md', '# Shared\n');
            await fs.writeFile('/src/main.js', 'local main\n');
            const onto = await pushOtherWriterCommit(gitDir, {
                deletes: [ 'src/lib/util.js' ],
                files: { 'README.md': '# Shared\n', 'src/main.js': 'remote main\n' },
                date: FIXED_DATE,
            });

            const stopped = await stopAndCatch(subject);
            assertEqual(onto, stopped.remoteCommit);
            assertEqual('/src/main.js', stopped.conflicts.map((entry) => entry.path).join(','));

            const result = await subject.sync({ onto });

            assertEqual(1, result.attempts);
            assertEqual('/src/main.js modified', describeChanges(result.committed));
            assertEqual(onto, await readCommitField(gitDir, BRANCH, '%P'));
            assertEqual('Update 1 file\n\nM src/main.js', await readCommitField(gitDir, BRANCH, '%B'));

            const remoteTree = await listRemoteTree(gitDir, BRANCH);
            assertEqual(false, remoteTree.has('/src/lib/util.js'));
            assertEqual('# Shared\n', await readRemoteText(gitDir, BRANCH, '/README.md'));
            assertEqual('local main\n', await readRemoteText(gitDir, BRANCH, '/src/main.js'));
            assertEqual(describeEntries(remoteTree), describeEntries(await listVfsFiles(fs)));
            await fsckStrict(gitDir);
        });

        itChecked('ends every quiescent sync with the VFS equal to the synced remote tip (seeded property)', async ({ createBaseRemote, newSubject }) => {
            const { gitDir, url } = await createBaseRemote();
            const subject = await newSubject(url);
            const { fs } = subject;
            const random = createRandom(PROPERTY_SEED);
            const events = new Map();
            let nameCount = 0;

            const record = (event) => events.set(event, (events.get(event) ?? 0) + 1);
            const nextName = (prefix) => {
                nameCount += 1;
                return `${ prefix }${ nameCount }`;
            };

            let base = await listRemoteTree(gitDir, (await subject.sync()).commit);

            for (let round = 1; round <= PROPERTY_ROUNDS; round += 1) {
                const label = `round ${ round }`;
                const touched = [];
                const created = [];

                const operationCount = 1 + Math.floor(random() * 4);
                for (let i = 0; i < operationCount; i += 1) {
                    const result = await applyRandomLocalOperation(fs, random, `local r${ round } o${ i }`, nextName, record);
                    touched.push(...result.touched);
                    created.push(...result.created);
                }

                let remoteChanged = [];
                if (random() < 0.7) {
                    remoteChanged = await pushRandomOtherWriterCommit(gitDir, random, { round, touched, created, nextName, record });
                }

                const local = await listVfsFiles(fs);
                const deferred = new Set((await subject.status()).deferred);
                const hooks = [];
                const concurrentWrites = new Map();
                let isRaced = false;

                // Writes landing during the fetch, on a path the other writer
                // changed (deferred) and on a new path.
                if (remoteChanged.length > 0 && random() < 0.35) {
                    const targets = remoteChanged.filter((filePath) => local.has(filePath));
                    if (targets.length > 0) {
                        concurrentWrites.set(pick(random, targets), `during r${ round }\n`);
                    }
                    concurrentWrites.set(`/${ nextName('c') }.txt`, `concurrent r${ round }\n`);
                    hooks.push({
                        when: 'upload-pack-post',
                        nth: 1,
                        vfsCalls: Array.from(concurrentWrites, ([ filePath, text ]) => ({ method: 'writeFile', args: [ filePath, text ] })),
                    });
                    record('concurrent-write');
                }

                // Another writer races our first push, on a disjoint path.
                if (random() < 0.25) {
                    hooks.push({
                        when: 'receive-pack-discovery',
                        nth: 1,
                        run: async () => {
                            isRaced = true;
                            await pushOtherWriterCommit(gitDir, { files: { [`race-${ round }.txt`]: `race ${ round }\n` }, date: FIXED_DATE });
                        },
                    });
                }

                const before = await captureWorkspaceState(subject);
                let result = null;
                let stopped = null;
                let resolutions = 0;

                try {
                    result = await subject.sync({}, hooks);
                } catch (error) {
                    assertGitError('Conflict', 'diverged', error);
                    stopped = error.data;
                }

                // P is built on the remote tip R: its parent when pushed,
                // itself otherwise. A stop reports R.
                let remote;
                if (stopped) {
                    remote = await listRemoteTree(gitDir, stopped.remoteCommit);
                } else {
                    remote = await listRemoteTree(gitDir, result.isPushed ? `${ result.commit }^` : result.commit);
                }
                const expected = predictSync(base, local, remote, deferred);
                const expectedFinal = new Map(expected.final);
                const conflictPaths = stopped ? stopped.conflicts.map((conflict) => conflict.path) : [];
                const expectedStops = new Set(Array.from(expected.conflicts, (filePath) => toClashPoint(filePath, remote, local)));

                assertEqual(Array.from(expectedStops).sort().join(','), conflictPaths.slice().sort().join(','), `${ label }: conflicts`);

                if (stopped) {
                    // The stop changed nothing but the writes this round's
                    // hooks made, and lost none of them.
                    const concurrentPaths = Array.from(concurrentWrites.keys());
                    const after = await captureWorkspaceState(subject);
                    assertEqual(before.status.commit, after.status.commit, `${ label }: status commit`);
                    assertEqual(
                        describeEntries(withoutPaths(await listVfsFiles(fs), concurrentPaths)),
                        describeEntries(withoutPaths(local, concurrentPaths)),
                        `${ label }: a stop changes nothing`,
                    );
                    if (concurrentWrites.size === 0) {
                        await assertWorkspaceStateUnchanged(before, subject);
                    }
                    for (const [ filePath, text ] of concurrentWrites) {
                        assertEqual(text, await readText(fs, filePath), `${ label }: ${ filePath } keeps the concurrent write`);
                    }

                    // A concurrent write the resolution does not overwrite is
                    // a local change it commits.
                    const vfsBefore = await listVfsFiles(fs);
                    for (const filePath of concurrentPaths) {
                        const isResolved = conflictPaths.some((conflictPath) => filePath === conflictPath || filePath.startsWith(`${ conflictPath }/`));
                        if (!isResolved) {
                            expectedFinal.set(filePath, vfsBefore.get(filePath));
                        }
                    }

                    // Resolve by taking the remote side, then sync onto R.
                    let resolving = conflictPaths;
                    let onto = stopped.remoteCommit;
                    while (result === null) {
                        resolutions += 1;
                        assert(resolutions <= 3, `${ label }: resolved within three syncs`);
                        await takeRemoteVersions(subject, resolving, await listRemoteTree(gitDir, onto));
                        try {
                            result = await subject.sync({ onto });
                        } catch (error) {
                            assertGitError('Conflict', 'diverged', error);
                            resolving = error.data.conflicts.map((conflict) => conflict.path);
                            onto = error.data.remoteCommit;
                            record('resolution-stopped');
                        }
                    }
                }

                const synced = await listRemoteTree(gitDir, result.commit);

                assertEqual(describeEntries(expectedFinal), describeEntries(synced), `${ label }: the synced tree takes the remote side of each conflict`);
                assertEqual('', (await subject.check()).join('\n'), `${ label }: invariants`);

                if (!isRaced || result.isPushed) {
                    assertEqual(await revParse(gitDir, BRANCH), result.commit, `${ label }: P is the remote tip`);
                }

                if (concurrentWrites.size === 0 || stopped) {
                    const vfsFiles = await listVfsFiles(fs);
                    const status = await subject.status();

                    assertEqual(describeEntries(synced), describeEntries(vfsFiles), `${ label }: the VFS equals P`);
                    assertEqual('', describeChanges(status.changes), `${ label }: no local changes`);
                    assertEqual(0, status.deferred.length, `${ label }: no deferred paths`);
                    for (const conflictPath of conflictPaths) {
                        assert(isSameEntry(remote.get(conflictPath), vfsFiles.get(conflictPath)), `${ label }: ${ conflictPath } has the remote version`);
                    }
                } else {
                    // A write made during the sync is never lost.
                    for (const [ filePath, text ] of concurrentWrites) {
                        assertEqual(text, await readText(fs, filePath), `${ label }: ${ filePath } keeps the concurrent write`);
                    }
                }

                record(isRaced ? 'race' : 'no-race');
                if (result.isPushed) {
                    record('pushed');
                }
                if (result.pulled.length > 0) {
                    record('pulled');
                }
                if (result.attempts >= 2) {
                    record('replay');
                }
                if (result.deferred.length > 0) {
                    record('deferred');
                }
                if (conflictPaths.length > 0) {
                    record('conflict');
                }
                if (conflictPaths.some((conflictPath) => deferred.has(conflictPath))) {
                    record('deferred-conflict');
                }
                if (expected.clashes > 0) {
                    record('file-directory-conflict');
                }
                if (expected.identical > 0) {
                    record('identical-change');
                }

                base = synced;
            }

            // Guards the generator: each kind of event must happen at least
            // twice, or the property proves less than it claims.
            const rare = PROPERTY_EVENTS.filter((event) => (events.get(event) ?? 0) < 2);
            assertEqual('', rare.join(','), `events seen: ${ JSON.stringify(Object.fromEntries(events)) }`);
        }, { timeout: 120000 });
    });
}
