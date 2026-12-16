import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';
import { createWorkspace } from '../../../../../plugins/studio/lib/workspace/workspace.js';
import {
    cloneRepo,
    collectLiveObjects,
    createSqliteObjectStore,
    createSqliteRefStore,
    readCommit,
    readTree,
} from '../../../../../plugins/studio/lib/git/index.js';
import { toKixxError } from '../../../../../plugins/studio/lib/engine-errors.js';
import { startGitServer } from '../../helpers/git-server.js';
import { createFakeDurableObjectStorage } from '../../../../fakes/durable-object-storage.js';
import {
    createBareRepo,
    fsckStrict,
    makeScratchDirectory,
    pushOtherWriterCommit,
    revParse,
    runGit,
} from '../../helpers/git-fixtures.js';
import {
    FIXED_DATE,
    IDENTITY,
    listRemoteTree,
    listVfsFiles,
    readCommitField,
    readRemoteText,
    workspaceScenarios,
} from './workspace-scenarios.js';


const REQUEST_KINDS = [
    { when: 'upload-pack-discovery', method: 'GET', suffix: '/info/refs?service=git-upload-pack' },
    { when: 'upload-pack-post', method: 'POST', suffix: '/git-upload-pack' },
    { when: 'receive-pack-discovery', method: 'GET', suffix: '/info/refs?service=git-receive-pack' },
    { when: 'receive-pack-post', method: 'POST', suffix: '/git-receive-pack' },
];

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function classifyRequest(url, init) {
    const method = init?.method ?? 'GET';
    const kind = REQUEST_KINDS.find((candidate) => candidate.method === method && String(url).endsWith(candidate.suffix));
    return kind === undefined ? null : kind.when;
}

// A Node subject: the workspace over the fake, with hooks applied by
// wrapping remote.fetch. A hook's `run({ url, init })` may return a
// Response, which answers the request instead of forwarding it. An array `options.retainCommits` (shared scenarios
// pass data) becomes a function returning the list `setRetainCommits`
// replaces; a function passes through for Node-only tests.
function makeNodeSubject(args) {
    const { url, branch, identity, options, storage = createFakeDurableObjectStorage() } = args;
    const { retainCommits, ...otherOptions } = options ?? {};
    const isRetainList = Array.isArray(retainCommits);
    let retainList = isRetainList ? [ ...retainCommits ] : null;
    let hooks = [];
    let counts = new Map();
    let workspace = null;

    async function hookedFetch(requestUrl, init) {
        const when = classifyRequest(requestUrl, init);

        if (when !== null) {
            const count = (counts.get(when) ?? 0) + 1;
            counts.set(when, count);

            let answer = null;
            for (const hook of hooks) {
                if (hook.when === when && (hook.nth === 'every' || hook.nth === count)) {
                    answer = (await hook.run?.({ url: requestUrl, init })) ?? answer;
                    for (const call of hook.vfsCalls ?? []) {
                        await workspace.fs[call.method](...call.args);
                    }
                }
            }
            if (answer instanceof Response) {
                return answer;
            }
        }

        return await globalThis.fetch(requestUrl, init);
    }

    workspace = createWorkspace(storage, {
        remote: { url, fetch: hookedFetch },
        branch,
        identity,
        ...otherOptions,
        ...(retainCommits === undefined ? {} : { retainCommits: isRetainList ? () => retainList : retainCommits }),
    });

    // Read-only views of the workspace's own git stores, for assertions.
    const objects = createSqliteObjectStore(storage);
    const refs = createSqliteRefStore(storage);

    return {
        storage,
        workspace,
        fs: workspace.fs,
        setRetainCommits(oids) {
            if (!isRetainList) {
                throw new Error('setRetainCommits needs options.retainCommits as an array');
            }
            retainList = [ ...oids ];
        },
        async sync(syncOptions, syncHooks) {
            hooks = syncHooks ?? [];
            counts = new Map();
            try {
                return await workspace.sync(syncOptions);
            } finally {
                hooks = [];
            }
        },
        status: () => workspace.status(),
        diff: (diffPath) => workspace.diff(diffPath),
        prune: () => workspace.prune(),
        check: () => workspace.checkInvariants(),
        listVersions: () => workspace.listVersions(),
        readCommitInfo: (oid) => workspace.readCommitInfo(oid),
        listFilesAt: (commitOid) => workspace.listFilesAt(commitOid),
        readBlob: (oid) => workspace.readBlob(oid),
        diffCommits: (oldCommitOid, newCommitOid) => workspace.diffCommits(oldCommitOid, newCommitOid),
        async readObject(oid) {
            const object = await objects.read(oid);
            return object === null ? null : { type: object.type, data: object.data };
        },
        readRef: (name) => refs.read(name),
        updateRef: (name, value, expected) => refs.update(name, value, expected),
    };
}

function makeOptions(overrides) {
    return {
        remote: { url: 'http://127.0.0.1:1/x.git' },
        branch: 'main',
        identity: IDENTITY,
        ...overrides,
    };
}

// Throws once on the first statement containing `fragment` after arm().
function makeFailingStorage(storage, fragment) {
    let isArmed = false;

    return {
        arm() {
            isArmed = true;
        },
        sql: {
            exec(query, ...bindings) {
                if (isArmed && query.includes(fragment)) {
                    isArmed = false;
                    throw new Error('injected statement failure');
                }
                return storage.sql.exec(query, ...bindings);
            },
        },
        transactionSync(fn) {
            return storage.transactionSync(fn);
        },
    };
}

// Counts the statements containing a fragment between startCounting() and
// stopCounting().
function makeObservedStorage(storage) {
    let fragment = null;
    let count = 0;

    return {
        sql: {
            exec(query, ...bindings) {
                if (fragment !== null && query.includes(fragment)) {
                    count += 1;
                }
                return storage.sql.exec(query, ...bindings);
            },
        },
        transactionSync(fn) {
            return storage.transactionSync(fn);
        },
        startCounting(text) {
            fragment = text;
            count = 0;
        },
        stopCounting() {
            fragment = null;
            return count;
        },
    };
}

// Holds back the nth transaction after deferTransaction(n), so a test can
// run something between a VFS write's blob write and its own transaction.
function makeDeferringStorage(storage) {
    let countdown = 0;
    let deferred = null;
    let deferredOid = null;
    let isWatching = false;

    return {
        sql: {
            exec(query, ...bindings) {
                if (isWatching && deferredOid === null) {
                    if (query.startsWith('INSERT INTO git_objects')) {
                        deferredOid = bindings[0];
                    } else if (query.startsWith('UPDATE git_objects SET touched_at')) {
                        deferredOid = bindings[1];
                    }
                }
                return storage.sql.exec(query, ...bindings);
            },
        },
        transactionSync(fn) {
            if (countdown > 0) {
                countdown -= 1;
                if (countdown === 0) {
                    deferred = fn;
                    return undefined;
                }
            }
            return storage.transactionSync(fn);
        },
        deferTransaction(n) {
            countdown = n;
            deferredOid = null;
            isWatching = true;
        },
        readDeferredOid() {
            return deferredOid;
        },
        runDeferred() {
            isWatching = false;
            const fn = deferred;
            deferred = null;
            return storage.transactionSync(fn);
        },
    };
}

function countObject(storage, oid) {
    return storage.sql.exec('SELECT count(*) AS n FROM git_objects WHERE oid = ?', oid).one().n;
}

function describeFiles(entries) {
    return Array.from(entries, ([ entryPath, { mode, oid } ]) => `${ mode } ${ oid } ${ entryPath }`).sort().join('\n');
}

// mulberry32: a small seeded generator, so failures reproduce.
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

function countRows(storage, table) {
    return storage.sql.exec(`SELECT count(*) AS n FROM ${ table }`).one().n;
}


describe('workspace/workspace createWorkspace', ({ before, after, it, describe }) => {
    let scratch;
    let server;
    let repoCount = 0;

    before(async () => {
        scratch = await makeScratchDirectory('ws-node-');
        server = await startGitServer({ root: scratch });
    }, { timeout: 10000 });

    after(async () => {
        await server?.close();
        if (scratch) {
            await fsp.rm(scratch, { recursive: true, force: true });
        }
    });

    async function createRemote(files) {
        repoCount += 1;
        const name = `node${ repoCount }`;
        const { gitDir } = await createBareRepo(scratch, name, { files, date: FIXED_DATE });
        return { gitDir, url: `${ server.url }/${ name }.git` };
    }

    function makeSubject(url, extra) {
        return makeNodeSubject({ url, branch: 'main', identity: IDENTITY, ...extra });
    }

    describe('over the fake', ({ describe }) => {
        workspaceScenarios(describe, (args) => makeNodeSubject(args));
    });

    it('throws TypeError for each bad option', () => {
        const storage = createFakeDurableObjectStorage();
        const badOptions = [
            { remote: null },
            { remote: { url: '' } },
            { remote: { url: 'http://x', fetch: 'nope' } },
            { branch: '' },
            { branch: 'a..b' },
            { branch: 'has space' },
            { branch: 'x.lock' },
            { identity: null },
            { identity: { name: 'a', email: 'a<b' } },
            { identity: { name: '', email: 'a@b' } },
            { now: 5 },
            { wait: 1000 },
            { gcGraceMs: -1 },
            { gcGraceMs: 1.5 },
            { maxFileSize: 0 },
        ];

        for (const overrides of badOptions) {
            const error = catchError(() => createWorkspace(storage, makeOptions(overrides)));
            assert(error, `expected a TypeError for ${ JSON.stringify(overrides) }`);
            assertEqual('TypeError', error.name, JSON.stringify(overrides));
        }

        assertEqual('TypeError', catchError(() => createWorkspace({}, makeOptions())).name);
    });

    it('reports isCloned false before and during the first sync, and true after', async () => {
        const { url } = await createRemote({ 'a.txt': 'a\n' });
        const subject = makeSubject(url);
        const seen = [];

        seen.push(await subject.workspace.isCloned());
        await subject.sync({}, [ {
            when: 'upload-pack-post',
            nth: 1,
            run: async () => {
                seen.push(await subject.workspace.isCloned());
            },
        } ]);
        seen.push(await subject.workspace.isCloned());

        assertEqual('false,false,true', seen.join(','));
    }, { timeout: 20000 });

    it('answers isCloned without waiting for a running sync', async () => {
        const { url } = await createRemote({ 'a.txt': 'a\n' });
        const subject = makeSubject(url);
        await subject.sync();

        let release;
        let enter;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const entered = new Promise((resolve) => {
            enter = resolve;
        });
        await subject.fs.writeFile('/b.txt', 'b\n');

        // The sync holds the lock while it waits on the gate before pushing.
        const syncing = subject.sync({}, [ {
            when: 'receive-pack-discovery',
            nth: 1,
            run: () => {
                enter();
                return gate;
            },
        } ]);
        await entered;

        assertEqual(true, await subject.workspace.isCloned());
        release();
        assertEqual(true, (await syncing).isPushed);
    }, { timeout: 20000 });

    it('rejects bad sync options with TypeError', async () => {
        const { workspace } = makeSubject('http://127.0.0.1:1/x.git');

        assertEqual('TypeError', (await catchAsyncError(() => workspace.sync({ message: '' }))).name);
        assertEqual('TypeError', (await catchAsyncError(() => workspace.sync({ identity: { name: 'a' } }))).name);
        assertEqual('TypeError', (await catchAsyncError(() => workspace.diff(5))).name);
    });

    it('refuses to reopen a database with another branch', () => {
        const storage = createFakeDurableObjectStorage();
        createWorkspace(storage, makeOptions());

        const error = catchError(() => createWorkspace(storage, makeOptions({ branch: 'other' })));
        assertEqual('GitError', error.name);
        assertEqual('InvalidArgument', error.code);
        assertEqual('branch-mismatch', error.data.reason);

        // The same branch reopens.
        createWorkspace(storage, makeOptions());
    });

    function readSchemaVersion(storage) {
        return Number(storage.sql.exec('SELECT value FROM ws_meta WHERE key = \'schema_version\'').one().value);
    }

    function listWorkspaceTables(storage) {
        return storage.sql.exec('SELECT name FROM sqlite_master WHERE type = \'table\' ORDER BY name')
            .toArray()
            .map((row) => row.name)
            .filter((name) => name.startsWith('ws_'))
            .join(',');
    }

    // Turns a version 2 database back into what version 1 wrote.
    function downgradeToVersion1(storage) {
        storage.sql.exec('DROP TABLE ws_versions');
        storage.sql.exec('DROP TABLE ws_checkpoints');
        storage.sql.exec('UPDATE ws_meta SET value = 1 WHERE key = \'schema_version\'');
    }

    it('creates schema version 2 with the ws_checkpoints, ws_deferred, ws_meta and ws_versions tables', () => {
        const storage = createFakeDurableObjectStorage();
        createWorkspace(storage, makeOptions());

        assertEqual(2, readSchemaVersion(storage));
        assertEqual('ws_checkpoints,ws_deferred,ws_meta,ws_versions', listWorkspaceTables(storage));
    });

    it('upgrades a synced version 1 database, seeding the synced commit as the current version', async () => {
        const { url } = await createRemote({ 'a.txt': 'a\n' });
        const storage = createFakeDurableObjectStorage();
        const clone = await makeSubject(url, { storage }).sync();
        downgradeToVersion1(storage);
        assertEqual('ws_deferred,ws_meta', listWorkspaceTables(storage));

        const subject = makeSubject(url, { storage, options: { gcGraceMs: 0 } });

        assertEqual(2, readSchemaVersion(storage));
        assertEqual('ws_checkpoints,ws_deferred,ws_meta,ws_versions', listWorkspaceTables(storage));
        assertEqual(JSON.stringify([ { commit: clone.commit, syncedAt: 0, supersededAt: null } ]), JSON.stringify(await subject.listVersions()));
        assertEqual('', (await subject.check()).join('\n'));

        await subject.fs.writeFile('/a.txt', 'a upgraded\n');
        const next = await subject.sync();
        await subject.prune();

        const versions = await subject.listVersions();
        assertEqual(`${ next.commit },${ clone.commit }`, versions.map((version) => version.commit).join(','));
        assertEqual(0, versions[1].syncedAt);
        assert(Number.isInteger(versions[1].supersededAt), 'the seeded version was replaced');
        assertEqual('', (await subject.check()).join('\n'));
    }, { timeout: 20000 });

    it('upgrades a never-synced version 1 database with no version rows', () => {
        const storage = createFakeDurableObjectStorage();
        createWorkspace(storage, makeOptions());
        downgradeToVersion1(storage);

        createWorkspace(storage, makeOptions());

        assertEqual(2, readSchemaVersion(storage));
        assertEqual(0, countRows(storage, 'ws_versions'));
        assertEqual(0, countRows(storage, 'ws_checkpoints'));
    });

    it('leaves version 1 when an upgrade statement fails, and upgrades on the next open', async () => {
        const { url } = await createRemote({ 'a.txt': 'a\n' });
        const storage = createFakeDurableObjectStorage();
        const clone = await makeSubject(url, { storage }).sync();
        downgradeToVersion1(storage);

        const failing = makeFailingStorage(storage, 'CREATE TABLE ws_checkpoints');
        failing.arm();
        const error = catchError(() => createWorkspace(failing, makeOptions({ remote: { url } })));

        assertEqual('injected statement failure', error?.message);
        assertEqual(1, readSchemaVersion(storage));
        assertEqual('ws_deferred,ws_meta', listWorkspaceTables(storage));

        const subject = makeSubject(url, { storage });
        assertEqual(2, readSchemaVersion(storage));
        assertEqual(clone.commit, (await subject.listVersions()).map((version) => version.commit).join(','));
        assertEqual('', (await subject.check()).join('\n'));
    }, { timeout: 20000 });

    it('refuses a ws_ schema written by newer code', () => {
        const storage = createFakeDurableObjectStorage();
        createWorkspace(storage, makeOptions());
        storage.sql.exec('UPDATE ws_meta SET value = 99 WHERE key = \'schema_version\'');

        const error = catchError(() => createWorkspace(storage, makeOptions()));
        assertEqual('GitError', error.name);
        assertEqual('Unsupported', error.code);
        assertEqual('schema-too-new', error.data.reason);
        assertEqual(99, error.data.found);
    });

    it('stores no blob bytes twice: object rows equal the clone', async () => {
        const { gitDir, url } = await createRemote({ 'a.txt': 'a\n', 'dir/b.txt': 'b\n', 'dir/sub/c.txt': 'c\n' });
        const subject = makeSubject(url);
        await subject.sync();

        const { stdout } = await runGit([ '--git-dir', gitDir, 'rev-list', '--objects', '--no-walk', 'main' ]);
        const expectedCount = Buffer.from(stdout).toString('utf8').trim().split('\n').length;

        assertEqual(expectedCount, countRows(subject.storage, 'git_objects'));
        assertEqual('', (await subject.check()).join('\n'));
    }, { timeout: 20000 });

    it('clones afresh after a clone that crashed before population', async () => {
        const { url } = await createRemote({ 'a.txt': 'a\n' });
        const storage = createFakeDurableObjectStorage();

        // Refs and objects present, ws_meta never written.
        const repo = { objects: createSqliteObjectStore(storage), refs: createSqliteRefStore(storage) };
        await cloneRepo(repo, { url, branch: 'main' });

        const subject = makeSubject(url, { storage });
        const result = await subject.sync();

        assertEqual(true, result.isCloned);
        assertEqual('a\n', await subject.fs.readFile('/a.txt', { encoding: 'utf8' }));
        assertEqual('', (await subject.check()).join('\n'));
    }, { timeout: 20000 });

    it('leaves an empty VFS and no synced commit when population fails', async () => {
        const { url } = await createRemote({ 'a.txt': 'a\n', 'dir/b.txt': 'b\n' });
        const storage = makeFailingStorage(createFakeDurableObjectStorage(), 'INSERT INTO ws_meta');
        const subject = makeSubject(url, { storage });

        storage.arm();
        const error = await catchAsyncError(() => subject.sync());
        assertEqual('injected statement failure', error?.message);

        assertEqual(0, (await subject.fs.readdir('/')).length);
        assertEqual('not-cloned', (await catchAsyncError(() => subject.status())).data.reason);
        assertEqual('', (await subject.check()).join('\n'));

        // The next sync deletes the leftover refs and clones.
        assertEqual(true, (await subject.sync()).isCloned);
        assertEqual('a.txt,dir', (await subject.fs.readdir('/')).join(','));
        assertEqual('', (await subject.check()).join('\n'));
    }, { timeout: 20000 });

    it('uses the injected clock for VFS times and object touch times', async () => {
        const { url } = await createRemote({ 'a.txt': 'a\n' });
        const time = 1700000123456;
        const subject = makeSubject(url, { options: { now: () => time } });

        await subject.sync();

        assertEqual(time, (await subject.fs.stat('/a.txt')).mtime);
        const touched = subject.storage.sql.exec('SELECT DISTINCT touched_at FROM git_objects').toArray();
        assertEqual(String(time), touched.map((row) => row.touched_at).join(','));
    }, { timeout: 20000 });

    it('lists old untracked files when a .gitignore edit un-ignores them', async () => {
        const { gitDir, url } = await createRemote({ 'a.txt': 'a\n' });
        await pushOtherWriterCommit(gitDir, { files: { '.gitignore': 'build/\n' }, date: FIXED_DATE });
        const subject = makeSubject(url);
        await subject.sync();

        await subject.fs.mkdir('/build');
        await subject.fs.writeFile('/build/old.txt', 'old\n');

        // Stand-in for a sync with nothing to push (P5-T6): the ignored file
        // becomes part of the synced state.
        const { sql } = subject.storage;
        const rev = sql.exec('SELECT value FROM vfs_meta WHERE key = \'rev\'').one().value;
        sql.exec('UPDATE ws_meta SET value = ? WHERE key = \'synced_rev\'', rev);
        sql.exec('DELETE FROM vfs_changes WHERE rev <= ?', rev);

        assertEqual(0, (await subject.status()).changes.length);
        assertEqual('', (await subject.check()).join('\n'));

        await subject.fs.writeFile('/.gitignore', '');
        const status = await subject.status();
        assertEqual('/.gitignore modified,/build/old.txt added', status.changes.map((change) => `${ change.path } ${ change.status }`).join(','));
        assertEqual('', (await subject.check()).join('\n'));
    }, { timeout: 20000 });

    it('reports a tracked file that changed without a recorded change', async () => {
        const { url } = await createRemote({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
        const subject = makeSubject(url);
        await subject.sync();

        await subject.fs.writeFile('/c.txt', 'c\n');
        const { oid } = await subject.fs.stat('/c.txt');
        const { sql } = subject.storage;
        const rev = sql.exec('SELECT value FROM vfs_meta WHERE key = \'rev\'').one().value;
        sql.exec('UPDATE ws_meta SET value = ? WHERE key = \'synced_rev\'', rev);
        sql.exec('DELETE FROM vfs_changes WHERE rev <= ?', rev);

        // Bypass the VFS: no rev bump, so nothing covers the edit.
        sql.exec(
            'UPDATE vfs_nodes SET oid = ?, size = 2 WHERE inode = (SELECT child FROM vfs_dirents WHERE parent = 1 AND name = \'a.txt\')',
            oid,
        );

        const violations = await subject.check();
        assertEqual([
            'tracked path /a.txt differs from the synced commit but is not covered by a change',
            'untracked file /c.txt is neither ignored nor covered by a change',
        ].join('\n'), violations.join('\n'));
    }, { timeout: 20000 });

    it('refuses to clone a name the VFS cannot store, leaving no refs', async () => {
        const { gitDir, url } = await createRemote({ 'a.txt': 'a\n' });

        // git~1 is git's NTFS short name for .git; only plumbing can build it.
        const git = (args, input) => runGit([ '--git-dir', gitDir, ...args ], { input });
        const toText = async (args, input) => Buffer.from((await git(args, input)).stdout).toString('utf8').trim();
        const blob = await toText([ 'hash-object', '-w', '--stdin' ], 'x\n');
        const subtree = await toText([ 'mktree' ], `100644 blob ${ blob }\tx.txt\n`);
        const root = await toText([ 'mktree' ], `100644 blob ${ blob }\ta.txt\n040000 tree ${ subtree }\tGIT~1\n`);
        const commit = await toText([ 'commit-tree', root, '-p', 'main', '-m', 'bad name' ]);
        await git([ 'update-ref', 'refs/heads/main', commit ]);

        const subject = makeSubject(url);
        const error = await catchAsyncError(() => subject.sync());

        assertEqual('GitError', error?.name);
        assertEqual('Unsupported', error.code);
        assertEqual('invalid-path', error.data.reason);
        assertEqual('/GIT~1', error.data.path);
        assertEqual(0, (await subject.workspace.fs.readdir('/')).length);
        assertEqual(0, subject.storage.sql.exec('SELECT name FROM git_refs').toArray().length);
        assertEqual('', (await subject.check()).join('\n'));
    }, { timeout: 20000 });

    it('serializes status calls behind a running sync', async () => {
        const { url } = await createRemote({ 'a.txt': 'a\n' });
        const subject = makeSubject(url);
        const order = [];

        const syncing = subject.sync({}, [ {
            when: 'upload-pack-post',
            nth: 1,
            run: async () => {
                order.push('hook');
            },
        } ]).then(() => order.push('sync'));
        const status = subject.status().then(() => order.push('status'));

        await Promise.all([ syncing, status ]);
        assertEqual('hook,sync,status', order.join(','));
    }, { timeout: 20000 });

    describe('sync on the fake', ({ it }) => {
        // A base remote with an ignored build directory and a src tree.
        async function createSyncRemote() {
            const remote = await createRemote({ 'a.txt': 'a\n', 'src/main.js': 'main\n', 'src/util.js': 'util\n', '.gitignore': 'build/\n*.log\n' });
            return remote;
        }

        function readSyncedRev(storage) {
            return storage.sql.exec('SELECT value FROM ws_meta WHERE key = \'synced_rev\'').one().value;
        }

        function readVfsRev(storage) {
            return storage.sql.exec('SELECT value FROM vfs_meta WHERE key = \'rev\'').one().value;
        }

        it('advances synced_rev past a clean clone and pull, so status reads no git object', async () => {
            const { gitDir, url } = await createSyncRemote();
            const storage = makeObservedStorage(createFakeDurableObjectStorage());
            const subject = makeSubject(url, { storage });

            await subject.sync();
            assertEqual(readVfsRev(storage), readSyncedRev(storage));
            assertEqual(0, countRows(storage, 'vfs_changes'));

            storage.startCounting('git_objects');
            assertEqual(0, (await subject.status()).changes.length);
            assertEqual(0, storage.stopCounting());

            await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote\n' }, deletes: [ 'a.txt' ], date: FIXED_DATE });
            await subject.sync();
            assertEqual(readVfsRev(storage), readSyncedRev(storage));
            assertEqual(0, countRows(storage, 'vfs_changes'));

            storage.startCounting('git_objects');
            assertEqual(0, (await subject.status()).changes.length);
            assertEqual(0, storage.stopCounting());
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('keeps synced_rev at the snapshot when a write lands during the sync', async () => {
            const { gitDir, url } = await createSyncRemote();
            const subject = makeSubject(url);
            await subject.sync();
            const snapshotRev = readVfsRev(subject.storage);

            await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote\n' }, date: FIXED_DATE });
            await subject.sync({}, [ {
                when: 'upload-pack-post',
                nth: 1,
                vfsCalls: [ { method: 'writeFile', args: [ '/during.txt', 'during\n' ] } ],
            } ]);

            assertEqual(snapshotRev, readSyncedRev(subject.storage));
            assert(readVfsRev(subject.storage) > snapshotRev, 'the write and the apply bumped the rev');
            assertEqual('/during.txt added', (await subject.status()).changes.map((change) => `${ change.path } ${ change.status }`).join(','));
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('keeps synced_rev at the snapshot when a pulled .gitignore change un-ignores files', async () => {
            const { gitDir, url } = await createSyncRemote();
            const subject = makeSubject(url);
            await subject.sync();

            await subject.fs.mkdir('/build');
            await subject.fs.writeFile('/build/old.txt', 'old\n');
            await subject.sync();
            assertEqual(0, (await subject.status()).changes.length);

            const snapshotRev = readVfsRev(subject.storage);
            await pushOtherWriterCommit(gitDir, { files: { '.gitignore': '*.log\n' }, date: FIXED_DATE });
            await subject.sync();

            assertEqual(snapshotRev, readSyncedRev(subject.storage));
            assertEqual('/build/old.txt added', (await subject.status()).changes.map((change) => `${ change.path } ${ change.status }`).join(','));
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('stamps commits with the injected clock, also when replaying', async () => {
            const { gitDir, url } = await createSyncRemote();
            const time = 1700000123456;
            const subject = makeSubject(url, { options: { now: () => time } });
            await subject.sync();

            await subject.fs.writeFile('/a.txt', 'local\n');
            await subject.sync();
            assertEqual('1700000123|1700000123', await readCommitField(gitDir, 'main', '%at|%ct'));

            await subject.fs.writeFile('/a.txt', 'again\n');
            const result = await subject.sync({}, [ {
                when: 'receive-pack-discovery',
                nth: 1,
                run: () => pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'other\n' }, date: FIXED_DATE }),
            } ]);
            assertEqual(2, result.attempts);
            assertEqual('1700000123|1700000123', await readCommitField(gitDir, 'main', '%at|%ct'));
        }, { timeout: 20000 });

        it('recovers from a failure after the local commit', async () => {
            const { gitDir, url } = await createSyncRemote();
            const subject = makeSubject(url);
            const clone = await subject.sync();

            await subject.fs.writeFile('/a.txt', 'local\n');
            const error = await catchAsyncError(() => subject.sync({}, [ {
                when: 'receive-pack-discovery',
                nth: 1,
                run: () => {
                    throw new Error('injected network failure');
                },
            } ]));

            assert(error?.message.includes('injected network failure'), error?.message);
            assertEqual(clone.commit, await revParse(gitDir, 'main'));
            assertEqual('/a.txt modified', (await subject.status()).changes.map((change) => `${ change.path } ${ change.status }`).join(','));
            assertEqual('', (await subject.check()).join('\n'));

            const result = await subject.sync();
            assertEqual(true, result.isPushed);
            assertEqual(clone.commit, result.previousCommit);
            assertEqual(0, (await subject.status()).changes.length);
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('recovers from a failure while fetching a moved remote', async () => {
            const { gitDir, url } = await createSyncRemote();
            const subject = makeSubject(url);
            await subject.sync();

            const tip = await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'b\n' }, date: FIXED_DATE });
            const error = await catchAsyncError(() => subject.sync({}, [ {
                when: 'upload-pack-post',
                nth: 1,
                run: () => {
                    throw new Error('injected network failure');
                },
            } ]));

            assert(error?.message.includes('injected network failure'), error?.message);
            assertEqual(false, (await subject.fs.readdir('/')).includes('b.txt'));

            assertEqual(tip, (await subject.sync()).commit);
            assertEqual('b\n', await subject.fs.readFile('/b.txt', { encoding: 'utf8' }));
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('recovers from a failure after a successful push, without pushing twice', async () => {
            const { gitDir, url } = await createSyncRemote();
            const storage = makeFailingStorage(createFakeDurableObjectStorage(), 'INSERT INTO ws_meta');
            const subject = makeSubject(url, { storage });
            const clone = await subject.sync();

            await subject.fs.writeFile('/a.txt', 'local\n');
            const error = await catchAsyncError(() => subject.sync({}, [ {
                when: 'receive-pack-post',
                nth: 1,
                run: () => storage.arm(),
            } ]));

            assertEqual('injected statement failure', error?.message);
            const pushed = await revParse(gitDir, 'main');
            assertEqual(clone.commit, await readCommitField(gitDir, pushed, '%P'));
            assertEqual(clone.commit, (await subject.status()).commit);
            assertEqual('/a.txt modified', (await subject.status()).changes.map((change) => `${ change.path } ${ change.status }`).join(','));
            assertEqual('', (await subject.check()).join('\n'));

            // The pushed edits come back as remote changes identical to the
            // local ones.
            const result = await subject.sync();
            assertEqual(false, result.isPushed);
            assertEqual(0, result.attempts);
            assertEqual(pushed, result.commit);
            assertEqual(pushed, await revParse(gitDir, 'main'));
            assertEqual(0, result.pulled.length);
            assertEqual(0, (await subject.status()).changes.length);
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('rolls back a failed apply, leaving the VFS as it was', async () => {
            const { gitDir, url } = await createSyncRemote();
            const storage = makeFailingStorage(createFakeDurableObjectStorage(), 'INSERT INTO vfs_changes');
            const subject = makeSubject(url, { storage });
            const clone = await subject.sync();
            const filesBefore = describeFiles(await listVfsFiles(subject.fs));

            const tip = await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'b\n', 'src/main.js': 'remote\n' }, deletes: [ 'src/util.js' ], date: FIXED_DATE });
            storage.arm();
            const error = await catchAsyncError(() => subject.sync());

            assertEqual('injected statement failure', error?.message);
            assertEqual(filesBefore, describeFiles(await listVfsFiles(subject.fs)));
            assertEqual(clone.commit, (await subject.status()).commit);
            assertEqual(0, (await subject.status()).changes.length);
            assertEqual('', (await subject.check()).join('\n'));

            assertEqual(tip, (await subject.sync()).commit);
            assertEqual(describeFiles(await listRemoteTree(gitDir, 'main')), describeFiles(await listVfsFiles(subject.fs)));
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('records versions with the injected clock\'s times', async () => {
            const { gitDir, url } = await createSyncRemote();
            let time = 1700000000000;
            const subject = makeSubject(url, { options: { now: () => time } });

            const clone = await subject.sync();
            assertEqual(JSON.stringify([ { commit: clone.commit, syncedAt: time, supersededAt: null } ]), JSON.stringify(await subject.listVersions()));

            time += 5000;
            await subject.fs.writeFile('/a.txt', 'pushed\n');
            const pushed = await subject.sync();

            time += 7000;
            const tip = await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'b\n' }, date: FIXED_DATE });
            assertEqual(tip, (await subject.sync()).commit);

            assertEqual(JSON.stringify([
                { commit: tip, syncedAt: 1700000012000, supersededAt: null },
                { commit: pushed.commit, syncedAt: 1700000005000, supersededAt: 1700000012000 },
                { commit: clone.commit, syncedAt: 1700000000000, supersededAt: 1700000005000 },
            ]), JSON.stringify(await subject.listVersions()));
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('rolls back the VFS, the synced state and the versions together when recording fails', async () => {
            const { gitDir, url } = await createSyncRemote();
            const storage = makeFailingStorage(createFakeDurableObjectStorage(), 'INSERT INTO ws_versions');
            const subject = makeSubject(url, { storage });
            const clone = await subject.sync();
            const filesBefore = describeFiles(await listVfsFiles(subject.fs));
            const versionsBefore = JSON.stringify(await subject.listVersions());

            const tip = await pushOtherWriterCommit(gitDir, { files: { 'b.txt': 'b\n' }, deletes: [ 'src/util.js' ], date: FIXED_DATE });
            storage.arm();
            const error = await catchAsyncError(() => subject.sync());

            assertEqual('injected statement failure', error?.message);
            assertEqual(filesBefore, describeFiles(await listVfsFiles(subject.fs)));
            assertEqual(clone.commit, (await subject.status()).commit);
            assertEqual(versionsBefore, JSON.stringify(await subject.listVersions()));
            assertEqual('', (await subject.check()).join('\n'));

            assertEqual(tip, (await subject.sync()).commit);
            assertEqual(`${ tip },${ clone.commit }`, (await subject.listVersions()).map((version) => version.commit).join(','));
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('keeps a blob written but not yet referenced through a prune within the grace period', async () => {
            const { url } = await createSyncRemote();

            async function writeAcrossPrune(gcGraceMs, content) {
                let time = 1700000000000;
                const storage = makeDeferringStorage(createFakeDurableObjectStorage());
                const subject = makeSubject(url, { storage, options: { gcGraceMs, now: () => (time += 1) } });
                await subject.sync();

                // writeFile stores the blob (transaction 1), then references it
                // (transaction 2); prune runs between the two.
                storage.deferTransaction(2);
                await subject.fs.writeFile('/race.txt', content);
                const oid = storage.readDeferredOid();
                await subject.prune();
                storage.runDeferred();

                return { subject, storage, oid };
            }

            const kept = await writeAcrossPrune(600000, 'race\n');
            assertEqual(1, countObject(kept.storage, kept.oid));
            assertEqual('race\n', await kept.subject.fs.readFile('/race.txt', { encoding: 'utf8' }));
            assertEqual('', (await kept.subject.check()).join('\n'));

            const unreferenced = await writeAcrossPrune(0, 'race\n');
            assertEqual(0, countObject(unreferenced.storage, unreferenced.oid));

            // Content another file already holds is referenced, so it stays.
            const referenced = await writeAcrossPrune(0, 'a\n');
            assertEqual(1, countObject(referenced.storage, referenced.oid));
            assertEqual('', (await referenced.subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('never prunes a blob the VFS references (seeded writes and reverts)', async () => {
            const { gitDir, url } = await createSyncRemote();
            let time = 1700000000000;
            const subject = makeSubject(url, { options: { gcGraceMs: 0, now: () => (time += 7) } });
            await subject.sync();

            const random = createRandom(42);
            const paths = [ '/a.txt', '/src/main.js', '/src/new.txt', '/x.log', '/build/out.txt', '/deep/dir/file.txt' ];
            const contents = [ 'one\n', 'two\n', 'three\n', 'a\n', 'main\n' ];

            for (let round = 0; round < 8; round += 1) {
                for (let step = 0; step < 4; step += 1) {
                    const filePath = paths[Math.floor(random() * paths.length)];
                    if (random() < 0.25) {
                        await catchAsyncError(() => subject.fs.rm(filePath));
                    } else {
                        await subject.fs.mkdir(filePath.slice(0, filePath.lastIndexOf('/')) || '/', { recursive: true });
                        await subject.fs.writeFile(filePath, contents[Math.floor(random() * contents.length)]);
                    }
                }

                if (round % 3 === 2) {
                    await pushOtherWriterCommit(gitDir, { files: { [`other-${ round }.txt`]: contents[round % contents.length] }, date: FIXED_DATE });
                }
                await subject.sync();
                if (round % 2 === 1) {
                    await subject.prune();
                }

                for (const filePath of (await listVfsFiles(subject.fs)).keys()) {
                    await subject.fs.readFile(filePath);
                }
                assertEqual('', (await subject.check()).join('\n'), `round ${ round }`);
                assertEqual(0, (await subject.status()).changes.length, `round ${ round }`);
            }

            await fsckStrict(gitDir);
        }, { timeout: 30000 });

        it('keeps exactly the live objects, the VFS blobs and the boundary {S}, and fetches incrementally', async () => {
            const { gitDir, url } = await createSyncRemote();
            let time = 1700000000000;
            const storage = makeObservedStorage(createFakeDurableObjectStorage());
            const subject = makeSubject(url, { storage, options: { gcGraceMs: 0, now: () => (time += 1) } });
            await subject.sync();

            await subject.fs.writeFile('/a.txt', 'local\n');
            await subject.fs.writeFile('/notes.log', 'only in the VFS\n');
            await subject.sync();
            await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote 1\n' }, date: FIXED_DATE });
            await subject.sync();
            await subject.fs.rm('/a.txt');
            const last = await subject.sync();

            const objects = createSqliteObjectStore(storage);
            const live = await collectLiveObjects(objects, [ last.commit ]);
            const vfsOids = new Set(storage.sql.exec('SELECT oid FROM vfs_nodes WHERE oid IS NOT NULL').toArray().map((row) => row.oid));
            const expected = new Set([ ...live, ...vfsOids ]);
            const stored = storage.sql.exec('SELECT oid FROM git_objects').toArray().map((row) => row.oid);

            assertEqual(Array.from(expected).sort().join(','), stored.sort().join(','));
            assertEqual(`shallow/${ last.commit }`, storage.sql.exec('SELECT name FROM git_refs WHERE substr(name, 1, 8) = \'shallow/\'').toArray().map((row) => row.name).join(','));
            assertEqual(0, storage.sql.exec('SELECT id FROM vfs_changes WHERE rev <= ?', readSyncedRev(storage)).toArray().length);

            // A one-file change in src/ after the prune: commit, root tree,
            // src tree and blob.
            await pushOtherWriterCommit(gitDir, { files: { 'src/main.js': 'remote 2\n' }, date: FIXED_DATE });
            storage.startCounting('INSERT INTO git_objects');
            await subject.sync();
            assertEqual(4, storage.stopCounting());
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('runs two concurrent syncs one after the other', async () => {
            const { url } = await createSyncRemote();
            const subject = makeSubject(url);
            await subject.sync();
            await subject.fs.writeFile('/a.txt', 'local\n');
            const order = [];

            const first = subject.sync({}, [ {
                when: 'receive-pack-post',
                nth: 1,
                run: async () => {
                    order.push('push');
                },
            } ]).then((result) => {
                order.push('first');
                return result;
            });
            const second = subject.workspace.sync().then((result) => {
                order.push('second');
                return result;
            });

            const [ firstResult, secondResult ] = await Promise.all([ first, second ]);
            assertEqual('push,first,second', order.join(','));
            assertEqual(true, firstResult.isPushed);
            assertEqual(firstResult.commit, secondResult.previousCommit);
            assertEqual(false, secondResult.isPushed);
        }, { timeout: 20000 });
    });

    describe('backoff on the fake', ({ it }) => {
        // Records each wait instead of sleeping.
        function makeWait() {
            const waits = [];
            return {
                waits,
                wait: async (milliseconds) => {
                    waits.push(milliseconds);
                },
            };
        }

        function rateLimited(status, retryAfter) {
            const headers = retryAfter === undefined ? {} : { 'Retry-After': retryAfter };
            return () => new Response('slow down', { status, headers });
        }

        it('retries a clone whose discovery is answered 429 once', async () => {
            const { url } = await createRemote({ 'a.txt': 'a\n' });
            const { wait, waits } = makeWait();
            const subject = makeSubject(url, { options: { wait } });

            const result = await subject.sync({}, [ { when: 'upload-pack-discovery', nth: 1, run: rateLimited(429, '1') } ]);

            assertEqual(true, result.isCloned);
            assertEqual(JSON.stringify([ 1000 ]), JSON.stringify(waits));
            assertEqual('a\n', await subject.fs.readFile('/a.txt', { encoding: 'utf8' }));
        }, { timeout: 20000 });

        it('retries a clone answered 503 without Retry-After, with jitter', async () => {
            const { url } = await createRemote({ 'a.txt': 'a\n' });
            const { wait, waits } = makeWait();
            const subject = makeSubject(url, { options: { wait } });

            const result = await subject.sync({}, [ { when: 'upload-pack-post', nth: 1, run: rateLimited(503) } ]);

            assertEqual(true, result.isCloned);
            assertEqual(1, waits.length);
            assert(waits[0] >= 1000 && waits[0] <= 1250, `first backoff ${ waits[0] }`);
        }, { timeout: 20000 });

        it('gives up after 3 retries with the hint, changing nothing', async () => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n' });
            const { wait, waits } = makeWait();
            const subject = makeSubject(url, { options: { wait } });
            await subject.sync();

            await subject.fs.writeFile('/local.txt', 'local\n');
            await pushOtherWriterCommit(gitDir, { files: { 'a.txt': 'remote\n' }, date: FIXED_DATE });
            const statusBefore = await subject.status();
            const filesBefore = describeFiles(await listVfsFiles(subject.fs));

            const caught = await catchAsyncError(() => subject.sync({}, [ {
                when: 'upload-pack-discovery',
                nth: 'every',
                run: rateLimited(429, '1'),
            } ]));

            assertEqual('GitError', caught?.name);
            assertEqual('HttpError', caught.code);
            assertEqual(429, caught.data.status);
            assertEqual(1, caught.data.retryAfterSeconds);
            assertEqual(JSON.stringify([ 1000, 1000, 1000 ]), JSON.stringify(waits));

            const converted = toKixxError(caught);
            assertEqual('ServiceUnavailableError', converted.name);
            assertEqual(1, converted.retryAfterSeconds);

            assertEqual(JSON.stringify(statusBefore), JSON.stringify(await subject.status()));
            assertEqual(filesBefore, describeFiles(await listVfsFiles(subject.fs)));

            // The budget is per sync: the next one starts fresh and succeeds.
            const result = await subject.sync({}, [ { when: 'upload-pack-discovery', nth: 1, run: rateLimited(503, '2') } ]);
            assertEqual(true, result.isPushed);
            assertEqual(JSON.stringify([ 1000, 1000, 1000, 2000 ]), JSON.stringify(waits));
            assertEqual('remote\n', await subject.fs.readFile('/a.txt', { encoding: 'utf8' }));
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('shares one budget across every request of a sync', async () => {
            const { gitDir, url } = await createRemote({ 'a.txt': 'a\n' });
            const { wait, waits } = makeWait();
            const subject = makeSubject(url, { options: { wait } });
            await subject.sync();

            await subject.fs.writeFile('/local.txt', 'local\n');
            await pushOtherWriterCommit(gitDir, { files: { 'a.txt': 'remote\n' }, date: FIXED_DATE });
            const tipBefore = await revParse(gitDir, 'main');

            const caught = await catchAsyncError(() => subject.sync({}, [
                { when: 'upload-pack-discovery', nth: 1, run: rateLimited(429, '1') },
                { when: 'upload-pack-post', nth: 1, run: rateLimited(503, '1') },
                { when: 'receive-pack-discovery', nth: 'every', run: rateLimited(429, '5') },
            ]));

            assertEqual('HttpError', caught?.code);
            assertEqual(429, caught.data.status);
            assertEqual(5, caught.data.retryAfterSeconds);
            assertEqual(JSON.stringify([ 1000, 1000, 5000 ]), JSON.stringify(waits));
            assertEqual(tipBefore, await revParse(gitDir, 'main'));
            assertEqual(1, (await subject.status()).changes.length);
        }, { timeout: 20000 });

        it('gives up at once when Retry-After asks for more than 60 seconds', async () => {
            const { url } = await createRemote({ 'a.txt': 'a\n' });
            const { wait, waits } = makeWait();
            const subject = makeSubject(url, { options: { wait } });

            const caught = await catchAsyncError(() => subject.sync({}, [ {
                when: 'upload-pack-discovery',
                nth: 'every',
                run: rateLimited(503, '61'),
            } ]));

            assertEqual('HttpError', caught?.code);
            assertEqual(503, caught.data.status);
            assertEqual(61, caught.data.retryAfterSeconds);
            assertEqual(0, waits.length);
            assertEqual(false, await subject.workspace.isCloned());
        }, { timeout: 20000 });
    });

    describe('commit reads on the fake', ({ it }) => {
        const OID = 'a'.repeat(40);
        const BAD_OIDS = [ undefined, 42, 'a'.repeat(39), 'A'.repeat(40), [ 'a'.repeat(40) ] ];

        // One entry per method and argument position, with the label its
        // TypeError names.
        const CALLS = [
            { label: 'readCommitInfo oid', call: (ws, bad) => ws.readCommitInfo(bad) },
            { label: 'listFilesAt commitOid', call: (ws, bad) => ws.listFilesAt(bad) },
            { label: 'readBlob oid', call: (ws, bad) => ws.readBlob(bad) },
            { label: 'diffCommits oldCommitOid', call: (ws, bad) => ws.diffCommits(bad, OID) },
            { label: 'diffCommits newCommitOid', call: (ws, bad) => ws.diffCommits(OID, bad) },
        ];

        async function cloneSubject() {
            const { url } = await createRemote({ 'README.md': 'base\n', 'src/a.js': 'a\n' });
            const subject = makeSubject(url);
            const { commit } = await subject.sync();
            return { subject, commit };
        }

        it('rejects a malformed oid with TypeError before checking the clone', async () => {
            const { workspace } = makeSubject('http://127.0.0.1:1/x.git');

            for (const { label, call } of CALLS) {
                for (const bad of BAD_OIDS) {
                    const description = `${ label } ${ JSON.stringify(bad) }`;
                    let promise;
                    const thrown = catchError(() => {
                        promise = call(workspace, bad);
                    });

                    assertEqual(null, thrown, `${ description } throws synchronously`);
                    assert(promise instanceof Promise, `${ description } returns a promise`);

                    const error = await catchAsyncError(() => promise);
                    assertEqual('TypeError', error?.name, description);
                    assertEqual(`${ label } must be 40 lowercase hex characters`, error.message, description);
                }
            }
        });

        it('rejects an object of the wrong type with ParseError type-mismatch', async () => {
            const { subject, commit } = await cloneSubject();
            const { workspace } = subject;
            const { tree } = await workspace.readCommitInfo(commit);
            const [ file ] = await workspace.listFilesAt(commit);

            const blobError = await catchAsyncError(() => workspace.readBlob(tree));
            assertEqual('GitError', blobError?.name);
            assertEqual('ParseError', blobError.code);
            assertEqual(JSON.stringify({ reason: 'type-mismatch', oid: tree, expected: 'blob', actual: 'tree' }), JSON.stringify(blobError.data));

            const commitError = await catchAsyncError(() => workspace.readCommitInfo(file.oid));
            assertEqual('ParseError', commitError?.code);
            assertEqual('type-mismatch', commitError.data.reason);
            assertEqual('commit', commitError.data.expected);
        }, { timeout: 20000 });

        it('returns a new array from every readBlob call', async () => {
            const { subject, commit } = await cloneSubject();
            const { workspace } = subject;
            const file = (await workspace.listFilesAt(commit)).find((entry) => entry.path === '/README.md');

            const first = await workspace.readBlob(file.oid);
            const second = await workspace.readBlob(file.oid);
            assert(first.buffer !== second.buffer, 'the two arrays have different buffers');

            first.fill(0);
            assertEqual('base\n', new TextDecoder().decode(await workspace.readBlob(file.oid)));
        }, { timeout: 20000 });

        it('resolves results with exactly the documented keys', async () => {
            const { subject, commit } = await cloneSubject();
            const { workspace } = subject;

            await subject.fs.writeFile('/README.md', 'changed\n');
            await subject.fs.writeFile('/b.txt', 'b\n');
            await subject.fs.setExecutable('/src/a.js', true);
            const next = (await subject.sync()).commit;

            const info = await workspace.readCommitInfo(next);
            assertEqual('author,committer,message,oid,parents,tree', Object.keys(info).sort().join(','));
            assertEqual(next, info.oid);

            const files = await workspace.listFilesAt(next);
            assertEqual(3, files.length);
            for (const file of files) {
                assertEqual('mode,oid,path', Object.keys(file).sort().join(','));
            }

            const changes = await workspace.diffCommits(commit, next);
            assertEqual('/README.md,/b.txt,/src/a.js', changes.map((change) => change.path).join(','));
            for (const change of changes) {
                assertEqual('newMode,newOid,oldMode,oldOid,path,status', Object.keys(change).sort().join(','));
            }

            assertEqual('[]', JSON.stringify(await workspace.diffCommits(next, next)));

            const versions = await workspace.listVersions();
            assertEqual(2, versions.length);
            for (const version of versions) {
                assertEqual('commit,supersededAt,syncedAt', Object.keys(version).sort().join(','));
            }
        }, { timeout: 20000 });
    });

    describe('retainCommits on the fake', ({ it }) => {
        const START = 1700000000000;
        const GRACE = 600000;

        // A base remote, then C1, C2 and C3 with unique contents: C1 adds a
        // docs tree, C2 drops it and adds c2.txt, C3 drops c2.txt.
        async function syncHistory(subject, onCommit) {
            const commits = {};

            await subject.fs.writeFile('/README.md', 'v1\n');
            await subject.fs.mkdir('/docs');
            await subject.fs.writeFile('/docs/c1.md', 'c1 doc\n');
            commits.c1 = (await subject.sync()).commit;
            onCommit?.(commits);

            await subject.fs.writeFile('/README.md', 'v2\n');
            await subject.fs.rm('/docs', { recursive: true });
            await subject.fs.writeFile('/c2.txt', 'c2 only\n');
            commits.c2 = (await subject.sync()).commit;
            onCommit?.(commits);

            await subject.fs.writeFile('/README.md', 'v3\n');
            await subject.fs.rm('/c2.txt');
            commits.c3 = (await subject.sync()).commit;
            onCommit?.(commits);

            return commits;
        }

        function createRetainRemote() {
            return createRemote({ 'README.md': 'base\n', 'src/keep.js': 'keep\n' });
        }

        // Reads a commit and its whole tree through a store, returning
        // { mode, oid } by path; fails when anything is missing.
        async function readCommitFiles(objects, commitOid) {
            const files = new Map();
            const { tree } = await readCommit(objects, commitOid);

            async function walk(treeOid, prefix) {
                for (const entry of await readTree(objects, treeOid)) {
                    if (entry.mode === '40000') {
                        await walk(entry.oid, `${ prefix }${ entry.name }/`);
                    } else {
                        assert(await objects.read(entry.oid), `blob ${ prefix }${ entry.name } is readable`);
                        files.set(`${ prefix }${ entry.name }`, { mode: entry.mode, oid: entry.oid });
                    }
                }
            }

            await walk(tree, '/');
            return files;
        }

        function listStoredOids(storage) {
            return storage.sql.exec('SELECT oid FROM git_objects').toArray().map((row) => row.oid).sort();
        }

        function listShallowRefs(storage) {
            return storage.sql.exec('SELECT name FROM git_refs WHERE substr(name, 1, 8) = \'shallow/\'')
                .toArray().map((row) => row.name).sort();
        }

        it('throws TypeError from createWorkspace for a retainCommits that is not a function', () => {
            const storage = createFakeDurableObjectStorage();

            for (const retainCommits of [ 'x', [], null, 5, {} ]) {
                const error = catchError(() => createWorkspace(storage, makeOptions({ retainCommits })));
                assertEqual('TypeError', error?.name, JSON.stringify(retainCommits));
                assertMatches('retainCommits', error.message);
            }

            assertEqual(null, catchError(() => createWorkspace(storage, makeOptions({ retainCommits: () => [] }))));
            assertEqual(null, catchError(() => createWorkspace(storage, makeOptions({ retainCommits: undefined }))));
        });

        it('keeps a retained commit and its full tree past gcGraceMs, and deletes the rest', async () => {
            const { gitDir, url } = await createRetainRemote();
            let time = START;
            let retained = [];
            const subject = makeSubject(url, { options: { now: () => time, retainCommits: () => retained } });
            await subject.sync();

            const commits = await syncHistory(subject, () => {
                time += 10;
            });
            const objects = createSqliteObjectStore(subject.storage);
            const c2Readme = await revParse(gitDir, `${ commits.c2 }:README.md`);
            const c2Only = await revParse(gitDir, `${ commits.c2 }:c2.txt`);

            retained = [ commits.c1 ];
            time += GRACE + 1;
            const result = await subject.prune();

            assertEqual(0, result.retainSkipped.length);
            assert(result.objects > 0, 'expected deletions');
            assertEqual(describeFiles(await listRemoteTree(gitDir, commits.c1)), describeFiles(await readCommitFiles(objects, commits.c1)));
            assertEqual(0, countObject(subject.storage, commits.c2));
            assertEqual(0, countObject(subject.storage, c2Readme));
            assertEqual(0, countObject(subject.storage, c2Only));
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('still applies the grace period to objects no retained commit keeps', async () => {
            const { gitDir, url } = await createRetainRemote();
            let time = START;
            let commits = {};
            const subject = makeSubject(url, { options: { now: () => time, retainCommits: () => [ commits.c1 ].filter(Boolean) } });
            await subject.sync();

            commits = await syncHistory(subject, () => {
                time += 10;
            });
            const c2Only = await revParse(gitDir, `${ commits.c2 }:c2.txt`);

            time += 1000;
            await subject.prune();
            assertEqual(1, countObject(subject.storage, c2Only));
            assertEqual(1, countObject(subject.storage, commits.c2));

            time += GRACE;
            await subject.prune();
            assertEqual(0, countObject(subject.storage, c2Only));
            assertEqual(0, countObject(subject.storage, commits.c2));
            assertEqual(1, countObject(subject.storage, commits.c1));
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('skips a retained commit whose tree is partly gone, and deletes what is left of it', async () => {
            const { gitDir, url } = await createRetainRemote();
            let time = START;
            let retained = [];
            const subject = makeSubject(url, { options: { gcGraceMs: 0, now: () => (time += 1), retainCommits: () => retained } });
            await subject.sync();

            const commits = await syncHistory(subject, (known) => {
                retained = [ known.c1 ];
            });
            const docBlob = await revParse(gitDir, `${ commits.c1 }:docs/c1.md`);
            const docsTree = await revParse(gitDir, `${ commits.c1 }:docs`);
            const readme = await revParse(gitDir, `${ commits.c1 }:README.md`);
            assertEqual(1, countObject(subject.storage, docsTree));

            subject.storage.sql.exec('DELETE FROM git_objects WHERE oid = ?', docBlob);
            subject.storage.sql.exec('DELETE FROM git_object_chunks WHERE oid = ?', docBlob);
            const result = await subject.prune();

            assertEqual(commits.c1, result.retainSkipped.join(','));
            assertEqual(0, countObject(subject.storage, commits.c1));
            assertEqual(0, countObject(subject.storage, docsTree));
            assertEqual(0, countObject(subject.storage, readme));
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('keeps exactly the live set of roots and retained commits, with their shallow boundaries', async () => {
            const { url } = await createRetainRemote();
            let time = START;
            let retained = [];
            const subject = makeSubject(url, { options: { gcGraceMs: 0, now: () => (time += 1), retainCommits: () => retained } });
            await subject.sync();

            const commits = await syncHistory(subject, (known) => {
                retained = [ known.c2, known.c1 ].filter(Boolean);
            });
            const result = await subject.prune();

            const { storage } = subject;
            const live = await collectLiveObjects(createSqliteObjectStore(storage), [ commits.c3, commits.c2, commits.c1 ]);
            const vfsOids = storage.sql.exec('SELECT oid FROM vfs_nodes WHERE oid IS NOT NULL').toArray().map((row) => row.oid);
            const expected = new Set([ ...live, ...vfsOids ]);

            assertEqual(0, result.retainSkipped.length);
            assertEqual(Array.from(expected).sort().join(','), listStoredOids(storage).join(','));

            // C1's parent (the clone) is gone, so C1 is the only boundary.
            assertEqual(`shallow/${ commits.c1 }`, listShallowRefs(storage).join(','));
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('rejects a malformed retainCommits value with TypeError, deleting nothing', async () => {
            const { url } = await createRetainRemote();
            let time = START;
            let value = [];
            const subject = makeSubject(url, { options: { gcGraceMs: 0, now: () => (time += 1), retainCommits: () => value } });
            const { commit } = await subject.sync();

            // Garbage: the first content becomes unreferenced.
            await subject.fs.writeFile('/g.txt', 'garbage 1\n');
            await subject.fs.writeFile('/g.txt', 'garbage 2\n');
            const objectsBefore = listStoredOids(subject.storage).join(',');
            const shallowBefore = listShallowRefs(subject.storage).join(',');

            const badValues = [
                'abc',
                null,
                undefined,
                new Set([ commit ]),
                [ commit.toUpperCase() ],
                [ commit.slice(0, 39) ],
                [ 42 ],
                [ commit, null ],
                { length: 1, 0: commit },
                new Array(2),
            ];

            for (const bad of badValues) {
                value = bad;
                const error = await catchAsyncError(() => subject.prune());
                assertEqual('TypeError', error?.name, String(bad));
                assertMatches('retainCommits', error.message);
                assertEqual(objectsBefore, listStoredOids(subject.storage).join(','));
                assertEqual(shallowBefore, listShallowRefs(subject.storage).join(','));
            }

            value = [ commit ];
            assert((await subject.prune()).objects > 0, 'expected the garbage to be deleted');
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('rethrows a throwing retainCommits from prune and sync, after the sync pushed', async () => {
            const { gitDir, url } = await createRetainRemote();
            let time = START;
            let behavior = () => [];
            const subject = makeSubject(url, { options: { gcGraceMs: 0, now: () => (time += 1), retainCommits: () => behavior() } });
            const clone = await subject.sync();

            await subject.fs.writeFile('/g.txt', 'garbage 1\n');
            await subject.fs.writeFile('/g.txt', 'garbage 2\n');
            const objectsBefore = listStoredOids(subject.storage).join(',');
            const failure = new Error('retain failed');
            behavior = () => {
                throw failure;
            };

            assertEqual(failure, await catchAsyncError(() => subject.prune()));
            assertEqual(objectsBefore, listStoredOids(subject.storage).join(','));

            await subject.fs.writeFile('/README.md', 'pushed despite the prune\n');
            assertEqual(failure, await catchAsyncError(() => subject.sync()));

            const tip = await revParse(gitDir, 'main');
            const status = await subject.status();
            assert(tip !== clone.commit, 'expected a push');
            assertEqual(tip, status.commit);
            assertEqual(0, status.changes.length);
            assertEqual('pushed despite the prune\n', await readRemoteText(gitDir, tip, '/README.md'));
            assertEqual('pushed despite the prune\n', await subject.fs.readFile('/README.md', { encoding: 'utf8' }));
            assertEqual('', (await subject.check()).join('\n'));

            behavior = () => [];
            assert((await subject.prune()).objects > 0, 'expected the garbage to be deleted');

            // A bad value through sync behaves the same way, and the next sync recovers.
            behavior = () => 'not an array';
            await subject.fs.writeFile('/README.md', 'second push\n');
            const error = await catchAsyncError(() => subject.sync());
            assertEqual('TypeError', error?.name);
            assertEqual('second push\n', await readRemoteText(gitDir, 'main', '/README.md'));
            assertEqual(0, (await subject.status()).changes.length);

            await subject.fs.writeFile('/g.txt', 'garbage 3\n');
            await subject.fs.writeFile('/g.txt', 'garbage 4\n');
            behavior = () => [];
            const result = await subject.sync();
            assert(result.pruned.objects > 0, 'expected the garbage to be deleted');
            assertEqual(0, result.pruned.retainSkipped.length);
            assertEqual('', (await subject.check()).join('\n'));
        }, { timeout: 20000 });

        it('calls retainCommits once per prune and per sync, never on create or clone', async () => {
            const { gitDir, url } = await createRetainRemote();
            let calls = 0;
            const subject = makeSubject(url, { options: { retainCommits: () => {
                calls += 1;
                return [];
            } } });
            assertEqual(0, calls);

            await subject.sync();
            assertEqual(0, calls);

            await subject.prune();
            assertEqual(1, calls);

            await subject.sync();
            assertEqual(2, calls);

            await subject.fs.writeFile('/local.txt', 'local\n');
            const retried = await subject.sync({}, [ {
                when: 'receive-pack-discovery',
                nth: 1,
                run: () => pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'other\n' }, date: FIXED_DATE }),
            } ]);
            assertEqual(2, retried.attempts);
            assertEqual(3, calls);

            await pushOtherWriterCommit(gitDir, { files: { 'other.txt': 'again\n' }, date: FIXED_DATE });
            const error = await catchAsyncError(() => subject.sync({}, [ {
                when: 'upload-pack-post',
                nth: 1,
                run: () => {
                    throw new Error('injected network failure');
                },
            } ]));
            assert(error?.message.includes('injected network failure'), error?.message);
            assertEqual(3, calls);
        }, { timeout: 20000 });

        it('gives the same results and storage with an empty list as without the option', async () => {
            const files = { 'README.md': 'base\n', 'src/keep.js': 'keep\n' };

            async function run(options) {
                const { url } = await createRemote(files);
                let time = START;
                const subject = makeSubject(url, { options: { gcGraceMs: 0, now: () => (time += 1), ...options } });
                const results = [ await subject.sync() ];

                await subject.fs.writeFile('/a.txt', 'a\n');
                results.push(await subject.sync());
                await subject.fs.writeFile('/a.txt', 'a2\n');
                await subject.fs.writeFile('/src/keep.js', 'kept\n');
                results.push(await subject.sync());
                await subject.fs.writeFile('/g.txt', 'garbage 1\n');
                await subject.fs.writeFile('/g.txt', 'garbage 2\n');
                results.push(await subject.prune());

                return { results, oids: listStoredOids(subject.storage), shallow: listShallowRefs(subject.storage) };
            }

            const without = await run({});
            const withEmpty = await run({ retainCommits: () => [] });

            assertEqual(JSON.stringify(without.results), JSON.stringify(withEmpty.results));
            assertEqual(without.oids.join(','), withEmpty.oids.join(','));
            assertEqual(without.shallow.join(','), withEmpty.shallow.join(','));

            const [ clone, ...rest ] = without.results;
            assertEqual('[]', JSON.stringify(clone.pruned.retainSkipped));
            for (const result of rest) {
                const pruned = result.pruned ?? result;
                assertEqual('[]', JSON.stringify(pruned.retainSkipped));
            }
        }, { timeout: 20000 });
    });
});
