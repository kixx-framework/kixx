/**
 * The workspace: one VFS joined to one git branch on the same Durable Object
 * SQLite database.
 * @module workspace/workspace
 */

import {
    GitError,
    createSqliteObjectStore,
    createSqliteRefStore,
    diffTrees,
    readCommit,
} from '../git/index.js';
import { createBackoffFetch } from '../git/protocol/backoff.js';
import { checkVfsInvariants, createVirtualFileSystem } from '../vfs/index.js';
import { canonicalizePath } from '../vfs/paths.js';
import { listChanges, listFilesAt, pruneTombstones } from '../vfs/tree.js';
import {
    buildLocalChanges,
    fromTreeChange,
    listTreeFilesAt,
    loadIgnoreMatcher,
    selectChangesAt,
    takeSnapshot,
} from './local-changes.js';
import { compareUtf8, getParentPath, isAtOrBelow, toGitPath } from './paths.js';
import { createCheckpoint } from './checkpoint.js';
import { pruneWorkspace } from './prune.js';
import { discardUnsyncedDraft, restoreDraft } from './restore.js';
import { revertCommit } from './revert.js';
import {
    deleteCheckpoint,
    openWorkspaceSchema,
    readCheckpoints,
    readDeferredPaths,
    readVersions,
    readWorkspaceMeta,
} from './schema.js';
import { cloneWorkspace, syncWorkspace } from './sync.js';
import { formatUnifiedDiff } from './unified-diff.js';


/**
 * @typedef {Object} Identity
 * @property {string} name - Must not contain `<`, `>` or a newline
 * @property {string} email - Must not contain `<`, `>` or a newline
 */

/**
 * @typedef {Object} SyncResult
 * @property {boolean} isCloned - True when this sync was the first: it
 *   cloned the branch, or created it on an empty remote
 * @property {string} commit - The commit the VFS now matches (the new last
 *   synced commit)
 * @property {string|null} previousCommit - The last synced commit before the
 *   sync; `null` for a first sync
 * @property {boolean} isPushed - True when a commit was pushed; on a first
 *   sync, true when it created the branch on an empty remote, or pushed a
 *   child of an adopted lost-response commit
 * @property {Array<{path: string, status: string}>} committed - Local
 *   changes pushed (on a first sync to an empty remote, every committed
 *   file as `'added'`, or, for a child of an adopted commit, the changes
 *   from that commit); `status` is `'added' | 'modified' | 'deleted'`
 * @property {Array<{path: string, status: string}>} pulled - Remote changes
 *   brought into the VFS (every file for a clone); `status` as in
 *   `committed`
 * @property {string[]} deferred - Remote changes skipped because a local
 *   write landed on the path during the sync
 * @property {string[]} replacedUntracked - Untracked VFS entries replaced by
 *   remote files
 * @property {number} attempts - Push attempts made; 0 for a clone, 1 for
 *   a first sync to an empty remote
 * @property {{objects: number, shallowAdded: number, shallowRemoved: number, versionsDropped: number, tombstones: number}} pruned -
 *   The prune that ends the sync; every count but `tombstones` is 0 for a
 *   first sync
 */

/**
 * @typedef {Object} WorkspaceStatus
 * @property {string} branch
 * @property {string} commit - The last synced commit
 * @property {number} rev - The current VFS rev
 * @property {Array<{path: string, status: string}>} changes - Local changes
 *   a sync would commit, sorted by path; `status` is `'added' | 'modified'
 *   | 'deleted'`
 * @property {string[]} deferred
 */

/**
 * @typedef {Object} CommitInfo
 * @property {string} oid - The commit oid
 * @property {string} tree - The root tree oid
 * @property {string[]} parents - Parent oids in order
 * @property {import('../git/object/commit.js').Identity} author - `{ name,
 *   email, timestamp, timezone }`; `timestamp` in seconds
 * @property {import('../git/object/commit.js').Identity} committer
 * @property {string} message - Verbatim, including its trailing newline
 */

/**
 * @typedef {Object} CommitFile
 * @property {string} path - The VFS path, such as `/src/a.txt`
 * @property {string} oid - The blob oid (a commit oid for a gitlink)
 * @property {string} mode - `'100644' | '100755'`; `'120000'` (symlink) or
 *   `'160000'` (gitlink) only in commits the workspace did not make
 */

/**
 * @typedef {Object} CommitChange
 * @property {string} path - The VFS path
 * @property {string} status - `'added' | 'modified' | 'deleted'`; a
 *   mode-only change is `'modified'` with equal oids
 * @property {string|null} oldOid - `null` when added
 * @property {string|null} newOid - `null` when deleted
 * @property {string|null} oldMode - `null` when added
 * @property {string|null} newMode - `null` when deleted
 */

/**
 * @typedef {Object} Workspace
 * @property {import('../vfs/file-system.js').VirtualFileSystem} fs - The
 *   VFS; its methods never wait for a sync
 * @property {function(Object=): Promise<SyncResult>} sync -
 *   `sync({ message, identity, onto })`: the first call clones the
 *   branch into an empty VFS, or, when the remote has no refs at all,
 *   pushes the VFS files (minus ignored ones) as the branch's first, root
 *   commit (default message `Initial commit` and the `A <path>` lines;
 *   see `cloneWorkspace` in `workspace/sync.js`). It rejects any `onto`
 *   with `InvalidArgument` `'stale-onto'`, `data.expected` `null`, before
 *   cloning;
 *   later calls commit the local changes, pull and push (see
 *   `syncWorkspace` in `workspace/sync.js`). `message` defaults to
 *   `Update <n> files` followed by one `A|M|D <path>` line per change (at
 *   most 20); `identity` defaults to the workspace identity. A local change
 *   that conflicts with a remote one (the same path changed differently, a
 *   file against a directory, or a path a previous sync deferred) stops the
 *   sync: it pushes nothing, changes nothing and rejects with `GitError`
 *   `Conflict` (`'diverged'`, with `data.baseCommit`, `localCommit`,
 *   `remoteCommit` and `conflicts`). `onto`, the `remoteCommit` of a
 *   stopped sync, commits the caller's resolution on that commit instead of the last synced one:
 *   paths the VFS changed win, the rest keep `onto`'s version, and only
 *   remote changes after `onto` can conflict; paths a previous sync
 *   deferred no longer count as remote changes. It must be 40 lowercase hex
 *   characters (else `TypeError`) and equal `refs/remotes/origin/<branch>`
 *   (else `InvalidArgument` `'stale-onto'`, with `data.expected` and
 *   `data.actual`, changing nothing); an unstored `onto` is `NotFound`
 *   (`data.oid`). Rejects with `GitError` `Conflict`
 *   (`'workspace-not-empty'`, with the `PushRejected` `'remote-not-empty'`
 *   as `cause`) when the VFS is not empty and the remote has refs on the
 *   first sync; `PushRejected` (`'remote-not-empty'`) when the VFS is empty
 *   and another writer created a ref after the clone found none;
 *   `Unsupported` (`'symlink'`, `'submodule'`, `'invalid-path'`,
 *   with `data.path`) when the branch has content the VFS cannot hold (a
 *   clone leaves no refs; a pull keeps the last synced state);
 *   `PushRejected` (`'retries-exhausted'`) after 5 rejected pushes; or any
 *   clone, fetch or push error. A failed sync leaves the VFS and the local
 *   changes as they were, except for a failure of the final prune: the
 *   push, the VFS apply and the synced state are then already done, and
 *   the next `sync()` or `prune()` retries the prune.
 *   A remote answering HTTP 429 or 503 is retried after `Retry-After`
 *   (delta-seconds or an HTTP-date), or after 1, 2, then 4 seconds plus up
 *   to 25% jitter without it: at most 3 retries and 60 seconds of waiting
 *   per sync, across all its requests. When `Retry-After` asks for more
 *   than is left, or the retries are spent, the sync rejects with
 *   `HttpError` (`data.status`, `data.retryAfterSeconds`).
 * @property {function(): Promise<import('./schema.js').WorkspaceVersion[]>} listVersions -
 *   Every commit the workspace synced to (cloned, pulled, pushed or
 *   adopted), newest first, as `{ commit, syncedAt, supersededAt }`; the
 *   first is the current version (the last synced commit, `supersededAt`
 *   `null`). Resolves `[]` before the first sync. Does not wait for a
 *   running sync. Prune keeps each listed commit with its full tree until
 *   the retention rule drops it, and drops the row of any it cannot read.
 * @property {function(): Promise<import('./schema.js').WorkspaceCheckpoint>} createCheckpoint -
 *   Stores the draft (the tracked and unignored files a sync would commit,
 *   at one VFS rev) as a commit whose only parent is the last synced
 *   commit, with the message `Checkpoint` and the workspace identity as
 *   author, and records it; resolves `{ commit, createdAt }`. The commit is
 *   never pushed and no ref names it. Beyond `maxCheckpoints` the oldest is
 *   deleted. A sync that moves the synced commit deletes every checkpoint.
 *   Rejects as `status`.
 * @property {function(): Promise<import('./schema.js').WorkspaceCheckpoint[]>} listCheckpoints -
 *   The checkpoints, newest first, as `{ commit, createdAt }`; `[]` before
 *   the first sync. Does not wait for a running sync. Prune keeps each
 *   listed commit with its full tree and drops the row of any it cannot
 *   keep.
 * @property {function(string[]): Promise<number>} deleteCheckpoints -
 *   `deleteCheckpoints(commitOids)`: deletes the named checkpoints and
 *   resolves how many it deleted; unknown oids are ignored. Their objects go
 *   at a later prune. Rejects with `TypeError` unless `commitOids` is an array of
 *   40 lowercase hex characters each.
 * @property {function(string): Promise<import('./restore.js').RestoreResult>} restore -
 *   `restore(commitOid)`: sets the draft's tracked and unignored files to
 *   the commit's tree in one transaction and resolves `{ commit, changes,
 *   replacedUntracked, removedUntracked }`. Fetches the commit by oid
 *   (depth 1) only when it is not stored with its full tree, so a
 *   checkpoint, a recorded version or the synced commit needs no request.
 *   Untracked files the commit's `.gitignore` files still ignore stay
 *   unless they block a target file; the others are removed and listed in
 *   `removedUntracked`. The synced commit, refs, versions,
 *   checkpoints and deferred paths are unchanged; the next `sync()` commits
 *   the difference. Rejects with `TypeError` for a bad oid; rejects as `status`,
 *   with `NotFound` (`'commit-unavailable'`) for a commit the remote will
 *   not serve, `ParseError` (`'type-mismatch'`) for a non-commit,
 *   `Unsupported` (`'symlink'`, `'submodule'`, `'invalid-path'`) for
 *   content the VFS cannot hold, `Conflict` (`'draft-changed'`, `data.rev`)
 *   when a write landed during the call, or any fetch error; a rejection
 *   changes nothing.
 * @property {function(): Promise<import('./restore.js').RestoreResult>} discard -
 *   Restores the draft to the last synced commit with no request and
 *   clears the deferred paths; checkpoints are kept. Before the first sync
 *   it removes every VFS entry (ignored files and empty directories
 *   included), resolves `commit` `null` and `removedUntracked` `[]`, and
 *   the next `sync()` clones.
 *   Rejects with `Conflict` (`'draft-changed'`) when a write landed during
 *   the call.
 * @property {function(string, Object=): Promise<import('./revert.js').RevertResult>} revert -
 *   `revert(commitOid, { base })`: writes into a clean draft the changes
 *   that take the commit back to `base` (default: its only parent; the
 *   empty tree for a root commit) and resolves `{ commit, base, changes,
 *   replacedUntracked, removedUntracked }`; the next `sync()` commits them as one linear
 *   commit. Per path, against the last synced commit: equal to the
 *   commit's version, it is reversed; equal to `base`'s, nothing is done;
 *   otherwise it conflicts. Any conflict rejects `GitError` `Conflict`
 *   (`'revert-conflict'`, `data.commit`, `base`, `currentCommit`,
 *   `conflicts`: `{ path, commitOid, commitMode, baseOid, baseMode,
 *   currentOid, currentMode }[]`, and `changes`: the clean reversals, not
 *   applied, as `{ path, status, oldOid, newOid, oldMode, newMode }[]`).
 *   Fetches the commit and `base` by oid
 *   when not stored. Rejects with `TypeError` for a bad oid or options; rejects
 *   as `status`, with `Conflict` (`'draft-not-clean'`, `data.changes`,
 *   `data.deferred`) before any request when the draft has a local change
 *   or a deferred path, `InvalidArgument` (`'base-required'`, `data.oid`,
 *   `data.parents`) for a merge commit without `base`, and as `restore`
 *   otherwise. A rejection changes nothing.
 * @property {function(): Promise<boolean>} isCloned - Resolves `true` once
 *   the first sync has cloned the branch; `false` before and during it. Does
 *   not wait for a running sync.
 * @property {function(): Promise<WorkspaceStatus>} status - Rejects with
 *   `GitError` `NotFound` (`'not-cloned'`) before the first clone
 * @property {function(string=): Promise<string>} diff - `diff(path)`: a
 *   git-style unified diff of the local changes at or below `path` (all
 *   changes when omitted), in path order; `''` when nothing changed.
 *   Rejects as `status`, or with `VfsError` `EINVAL` for a bad path.
 * @property {function(): Promise<{objects: number, shallowAdded: number, shallowRemoved: number, versionsDropped: number, tombstones: number}>} prune -
 *   Deletes unreachable objects untouched for `gcGraceMs` and VFS
 *   tombstones at or below the synced rev, and resets the shallow record;
 *   every sync also runs it. First drops the versions outside the
 *   retention rule (`versionRetentionMs`, `maxVersions`); the remaining
 *   versions and every checkpoint are kept with the roots, and `versionsDropped` counts the
 *   version rows deleted (aged out, over the cap, or unreadable). Rejects
 *   as `status`.
 * @property {function(): Promise<string[]>} checkInvariants - Resolves one
 *   description per violated invariant; empty when the workspace is sound
 * @property {function(string): Promise<CommitInfo>} readCommitInfo -
 *   `readCommitInfo(oid)`: a stored commit, parsed. Does not wait for a
 *   running sync. Rejects with `TypeError` when `oid` is not 40 lowercase
 *   hex characters (checked first); `GitError` `NotFound` (`'not-cloned'`)
 *   before the first clone; `NotFound` with `data.oid` for a missing
 *   object; `ParseError` (`'type-mismatch'`) for an object of another type.
 *   Only the last synced commit, `refs/heads/<branch>`,
 *   `refs/remotes/origin/<branch>` and the commits `listVersions` and
 *   `listCheckpoints` list are guaranteed readable; prune may delete
 *   anything else.
 * @property {function(string): Promise<CommitFile[]>} listFilesAt -
 *   `listFilesAt(commitOid)`: every file in the commit's tree, sorted by
 *   the UTF-8 bytes of the path. Reads the commit and its trees, not the
 *   blobs. Does not wait for a running sync; rejects as `readCommitInfo`
 *   (`data.oid` may name a tree of the commit).
 * @property {function(string): Promise<Uint8Array>} readBlob -
 *   `readBlob(oid)`: a blob's bytes, in a new array on every call. Does not
 *   wait for a running sync; rejects as `readCommitInfo`.
 * @property {function(string, string): Promise<CommitChange[]>} diffCommits -
 *   `diffCommits(oldCommitOid, newCommitOid)`: the file changes between the
 *   two commits' trees, like `git diff-tree -r`, sorted by the UTF-8 bytes
 *   of the path; `[]` for equal trees. Reads the commits and the trees on
 *   changed paths, not the blobs. Does not wait for a running sync; rejects
 *   as `readCommitInfo`.
 */

const DEFAULT_GC_GRACE_MS = 10 * 60 * 1000;

const DEFAULT_VERSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const DEFAULT_MAX_VERSIONS = 500;

const DEFAULT_MAX_CHECKPOINTS = 500;

const HEX_OID_PATTERN = /^[0-9a-f]{40}$/;

const FORBIDDEN_IDENTITY_CHARACTERS = /[<>\n]/;

// git check-ref-format rules for the branch part of refs/heads/<branch>.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_REF_CHARACTERS = /[\x00-\x20\x7f~^:?*[\\]/;


/**
 * Creates a workspace over a Durable Object's storage, creating or upgrading
 * the `git_`, `vfs_` and `ws_` tables. Keep one instance per Durable Object:
 * `sync`, `status`, `diff`, `prune`, `createCheckpoint`,
 * `deleteCheckpoints`, `restore`, `discard`, `revert` and `checkInvariants`
 * run one at a time within an instance, and a second instance over the
 * same storage has its own lock.
 * `isCloned`, `listVersions`, `listCheckpoints`, `readCommitInfo`,
 * `listFilesAt`, `readBlob`, `diffCommits` and `fs` never wait.
 * @param {import('../vfs/file-system.js').SqliteStorage} storage - The
 *   Durable Object's `ctx.storage`
 * @param {Object} options
 * @param {Object} options.remote
 * @param {string} options.remote.url - The repository URL
 * @param {HeadersInit} [options.remote.headers] - Sent unchanged with every
 *   request; never included in errors or results
 * @param {Function} [options.remote.fetch=globalThis.fetch]
 * @param {string} options.branch - A short branch name, such as `main`
 * @param {Identity} options.identity - The commit author and committer
 * @param {function(): number} [options.now] - Milliseconds since the epoch;
 *   defaults to `Date.now()`
 * @param {function(number): Promise<void>} [options.wait] - Waits the given
 *   milliseconds before a retry after HTTP 429 or 503; defaults, when
 *   called, to `scheduler.wait` where that exists and to `setTimeout`
 *   otherwise
 * @param {number} [options.gcGraceMs=600000] - How long an unreferenced
 *   object survives prune after its last write
 * @param {number} [options.maxFileSize=16777216] - Passed to the VFS (16 MiB
 *   is the VFS default); an HTTP layer must cap request bodies at the same
 *   value
 * @param {number} [options.versionRetentionMs=2592000000] - How long
 *   prune keeps a version after the next sync replaced it (30 days); the
 *   current version is always kept
 * @param {number} [options.maxVersions=500] - The most versions prune
 *   keeps, newest first; at least 1
 * @param {number} [options.maxCheckpoints=500] - The most checkpoints kept;
 *   creating one beyond it deletes the oldest; at least 1
 * @returns {Workspace}
 * @throws {TypeError} For a bad storage or option
 * @throws {GitError} `Unsupported` (`'schema-too-new'`) when newer code
 *   wrote the database; `InvalidArgument` (`'branch-mismatch'`) when it
 *   belongs to another branch
 */
export function createWorkspace(storage, options) {
    const {
        remote,
        branch,
        identity,
        now = () => Date.now(),
        wait,
        gcGraceMs = DEFAULT_GC_GRACE_MS,
        maxFileSize,
        versionRetentionMs = DEFAULT_VERSION_RETENTION_MS,
        maxVersions = DEFAULT_MAX_VERSIONS,
        maxCheckpoints = DEFAULT_MAX_CHECKPOINTS,
    } = options ?? {};

    assertRemote(remote);
    assertBranch(branch);
    assertIdentity(identity, 'options.identity');
    if (typeof now !== 'function') {
        throw new TypeError('options.now must be a function');
    }
    if (wait !== undefined && typeof wait !== 'function') {
        throw new TypeError('options.wait must be a function');
    }
    if (!Number.isInteger(gcGraceMs) || gcGraceMs < 0) {
        throw new TypeError('options.gcGraceMs must be a non-negative integer');
    }
    if (!Number.isInteger(versionRetentionMs) || versionRetentionMs < 0) {
        throw new TypeError('options.versionRetentionMs must be a non-negative integer');
    }
    if (!Number.isInteger(maxVersions) || maxVersions < 1) {
        throw new TypeError('options.maxVersions must be an integer of at least 1');
    }
    if (!Number.isInteger(maxCheckpoints) || maxCheckpoints < 1) {
        throw new TypeError('options.maxCheckpoints must be an integer of at least 1');
    }

    const objects = createSqliteObjectStore(storage, { now });
    const refs = createSqliteRefStore(storage);
    const fs = createVirtualFileSystem(storage, maxFileSize === undefined ? { objects, now } : { objects, now, maxFileSize });
    openWorkspaceSchema(storage, { branch });

    const { sql } = storage;
    const repo = { objects, refs };
    const network = { url: remote.url, headers: remote.headers, fetch: remote.fetch };
    const context = {
        storage,
        repo,
        network,
        branch,
        identity,
        now,
        gcGraceMs,
        versionRetentionMs,
        maxVersions,
        maxCheckpoints,
    };

    let lockTail = Promise.resolve();

    function withLock(fn) {
        const result = lockTail.then(fn);
        lockTail = result.catch(() => {});
        return result;
    }

    // One backoff budget per call: the lock is held throughout.
    function createCallContext() {
        return {
            ...context,
            network: { ...network, fetch: createBackoffFetch(remote.fetch, { wait, now }) },
        };
    }

    function assertCloned() {
        if (readWorkspaceMeta(sql).syncedCommit === null) {
            throw new GitError('NotFound', 'The workspace has not been cloned yet', { data: { reason: 'not-cloned' } });
        }
    }

    async function readLocalChanges() {
        assertCloned();
        const snapshot = takeSnapshot(storage);
        const deferred = readDeferredPaths(sql);
        const changes = await buildLocalChanges(objects, snapshot);

        return { snapshot, deferred, changes };
    }

    // Returns the store's array: a new one on every read, so the caller owns it.
    async function readBlobData(oid) {
        const object = await objects.read(oid);
        if (object === null) {
            throw new GitError('NotFound', `Blob ${ oid } not found`, { data: { oid } });
        }
        if (object.type !== 'blob') {
            throw new GitError('ParseError', `Object ${ oid } is a ${ object.type }, expected a blob`, {
                data: { reason: 'type-mismatch', oid, expected: 'blob', actual: object.type },
            });
        }
        return object.data;
    }

    async function formatChangeDiff(change) {
        return formatUnifiedDiff({
            path: toGitPath(change.path),
            oldBytes: change.oldOid === null ? null : await readBlobData(change.oldOid),
            newBytes: change.newOid === null ? null : await readBlobData(change.newOid),
            oldOid: change.oldOid,
            newOid: change.newOid,
            oldMode: change.oldMode,
            newMode: change.newMode,
        });
    }

    return {
        fs,

        // No lock: one row read, so a caller is never queued behind a sync.
        // The clone sets synced_commit last, so this stays false during it.
        async isCloned() {
            return readWorkspaceMeta(sql).syncedCommit !== null;
        },

        // No lock: one statement, so it describes one moment.
        async listVersions() {
            return readVersions(sql);
        },

        // No lock: one statement, so it describes one moment.
        async listCheckpoints() {
            return readCheckpoints(sql);
        },

        createCheckpoint() {
            return withLock(async () => {
                assertCloned();
                return await createCheckpoint(context);
            });
        },

        async deleteCheckpoints(commitOids) {
            if (!Array.isArray(commitOids)) {
                throw new TypeError('deleteCheckpoints commitOids must be an array');
            }
            for (const oid of commitOids) {
                assertOid(oid, 'deleteCheckpoints commitOids entry');
            }

            return await withLock(async () => storage.transactionSync(() => {
                let deleted = 0;
                for (const oid of commitOids) {
                    deleted += deleteCheckpoint(sql, oid);
                }
                return deleted;
            }));
        },

        // The read methods take no lock: objects are immutable and content
        // addressed, so a concurrent sync can only make a read fail with
        // NotFound (its prune deleted the object).
        async readCommitInfo(oid) {
            assertOid(oid, 'readCommitInfo oid');
            assertCloned();

            const { tree, parents, author, committer, message } = await readCommit(objects, oid);
            return { oid, tree, parents, author, committer, message };
        },

        async listFilesAt(commitOid) {
            assertOid(commitOid, 'listFilesAt commitOid');
            assertCloned();

            const { tree } = await readCommit(objects, commitOid);
            const files = await listTreeFilesAt(objects, tree, '/');

            return Array.from(files, ([ path, { oid, mode } ]) => ({ path, oid, mode }))
                .sort((a, b) => compareUtf8(a.path, b.path));
        },

        async readBlob(oid) {
            assertOid(oid, 'readBlob oid');
            assertCloned();

            // No copy: the SQLite store resolves a new array on every read.
            return await readBlobData(oid);
        },

        async diffCommits(oldCommitOid, newCommitOid) {
            assertOid(oldCommitOid, 'diffCommits oldCommitOid');
            assertOid(newCommitOid, 'diffCommits newCommitOid');
            assertCloned();

            // In order, so a missing old commit is the one reported.
            const oldCommit = await readCommit(objects, oldCommitOid);
            const newCommit = await readCommit(objects, newCommitOid);
            const changes = await diffTrees(objects, oldCommit.tree, newCommit.tree);

            return changes
                .map((change) => {
                    const { path, status, oldOid, newOid, oldMode, newMode } = fromTreeChange(change);
                    return { path, status, oldOid, newOid, oldMode, newMode };
                })
                .sort((a, b) => compareUtf8(a.path, b.path));
        },

        async sync(syncOptions) {
            assertSyncOptions(syncOptions);

            return await withLock(async () => {
                const syncContext = createCallContext();

                if (readWorkspaceMeta(sql).syncedCommit === null) {
                    return await cloneWorkspace(syncContext, syncOptions);
                }
                return await syncWorkspace(syncContext, syncOptions);
            });
        },

        async restore(commitOid) {
            assertOid(commitOid, 'restore commitOid');

            return await withLock(async () => {
                assertCloned();
                return await restoreDraft(createCallContext(), commitOid);
            });
        },

        discard() {
            return withLock(async () => {
                const { syncedCommit } = readWorkspaceMeta(sql);
                if (syncedCommit === null) {
                    return discardUnsyncedDraft(context);
                }
                return await restoreDraft(createCallContext(), syncedCommit, { clearDeferred: true });
            });
        },

        async revert(commitOid, revertOptions) {
            assertOid(commitOid, 'revert commitOid');
            if (revertOptions !== undefined && (revertOptions === null || typeof revertOptions !== 'object')) {
                throw new TypeError('revert options must be an object');
            }
            const base = revertOptions?.base;
            if (base !== undefined) {
                assertOid(base, 'revert options.base');
            }

            return await withLock(async () => {
                assertCloned();
                return await revertCommit(createCallContext(), commitOid, base);
            });
        },

        status() {
            return withLock(async () => {
                const { snapshot, deferred, changes } = await readLocalChanges();

                return {
                    branch,
                    commit: snapshot.syncedCommit,
                    rev: snapshot.rev,
                    changes: changes.map(toPathStatus),
                    deferred,
                };
            });
        },

        async diff(path) {
            const root = path === undefined ? '/' : canonicalizePath(path, 'diff').path;

            return await withLock(async () => {
                const { changes } = await readLocalChanges();

                let text = '';
                for (const change of selectChangesAt(changes, root)) {
                    text += await formatChangeDiff(change);
                }
                return text;
            });
        },

        prune() {
            return withLock(async () => {
                assertCloned();
                const pruned = await pruneWorkspace(context);

                // The apply already deletes these; this only catches leftovers.
                const tombstones = storage.transactionSync(() => pruneTombstones(sql, readWorkspaceMeta(sql).syncedRev));

                return { ...pruned, tombstones };
            });
        },

        checkInvariants() {
            return withLock(async () => await checkWorkspaceInvariants(storage, objects));
        },
    };
}


// Checks the VFS invariants and the workspace invariant that lets a sync
// compare only the paths changed since the last sync: every tracked path
// outside those affected roots has the same oid and mode in the VFS as in
// the last synced commit's tree, and every VFS file outside them is tracked
// or ignored. Also checks that the synced commit is the one current
// version and that every checkpoint is a stored child of it.
async function checkWorkspaceInvariants(storage, objects) {
    const { sql } = storage;
    const violations = await checkVfsInvariants(storage, { objects });

    const meta = readWorkspaceMeta(sql);
    const deferred = readDeferredPaths(sql);
    const versions = readVersions(sql);
    const checkpoints = readCheckpoints(sql);

    if (meta.syncedCommit === null) {
        if (meta.syncedRev !== null) {
            violations.push('synced_rev is set without synced_commit');
        }
        if (deferred.length > 0) {
            violations.push('ws_deferred has rows before the first clone');
        }
        if (versions.length > 0) {
            violations.push('ws_versions has rows before the first clone');
        }
        if (checkpoints.length > 0) {
            violations.push('ws_checkpoints has rows before the first clone');
        }
        return violations;
    }

    const currentVersions = versions.filter((version) => version.supersededAt === null);
    if (currentVersions.length !== 1 || currentVersions[0].commit !== meta.syncedCommit) {
        const listed = currentVersions.map((version) => version.commit).join(', ') || 'none';
        violations.push(`the current versions (${ listed }) are not exactly the synced commit ${ meta.syncedCommit }`);
    }

    for (const { commit } of checkpoints) {
        try {
            const { parents } = await readCommit(objects, commit);
            if (parents.length !== 1 || parents[0] !== meta.syncedCommit) {
                violations.push(`checkpoint ${ commit } has parents (${ parents.join(', ') }), not the synced commit ${ meta.syncedCommit }`);
            }
        } catch (error) {
            violations.push(`checkpoint ${ commit } is unreadable: ${ error.message }`);
        }
    }

    // Everything from here to the first await describes one rev.
    const snapshot = takeSnapshot(storage);
    const files = listFilesAt(sql, '/');
    const { removed } = listChanges(sql, 0);

    if (!Number.isInteger(meta.syncedRev) || meta.syncedRev > snapshot.rev) {
        violations.push(`synced_rev ${ meta.syncedRev } is not an integer at or below rev ${ snapshot.rev }`);
    }
    for (const tombstone of removed) {
        if (tombstone.rev <= meta.syncedRev) {
            violations.push(`tombstone ${ tombstone.path } at rev ${ tombstone.rev } is at or below synced_rev`);
        }
    }

    const ignoreFiles = new Map();
    for (const file of files) {
        if (file.path.endsWith('/.gitignore')) {
            ignoreFiles.set(getParentPath(file.path), file.oid);
        }
    }

    let tracked;
    try {
        const { tree } = await readCommit(objects, meta.syncedCommit);
        tracked = await listTreeFilesAt(objects, tree, '/');
    } catch (error) {
        violations.push(`synced commit ${ meta.syncedCommit } is unreadable: ${ error.message }`);
        return violations;
    }

    const matcher = await loadIgnoreMatcher(objects, ignoreFiles);
    const isCovered = (path) => snapshot.roots.some((root) => isAtOrBelow(path, root));
    const current = new Map(files.map((file) => [ file.path, file ]));

    for (const [ path, base ] of tracked) {
        if (base.mode !== '100644' && base.mode !== '100755') {
            violations.push(`tracked path ${ path } has unsupported mode ${ base.mode }`);
        }
        if (isCovered(path)) {
            continue;
        }

        const file = current.get(path);
        if (file === undefined) {
            violations.push(`tracked path ${ path } is missing from the VFS but not covered by a change`);
        } else if (file.oid !== base.oid || (file.isExecutable ? '100755' : '100644') !== base.mode) {
            violations.push(`tracked path ${ path } differs from the synced commit but is not covered by a change`);
        }
    }

    for (const file of files) {
        if (!isCovered(file.path) && !tracked.has(file.path) && !matcher.isIgnored(file.path, false)) {
            violations.push(`untracked file ${ file.path } is neither ignored nor covered by a change`);
        }
    }

    return violations;
}

function assertOid(value, label) {
    // RegExp.test coerces, so an array or object could otherwise pass.
    if (typeof value !== 'string' || !HEX_OID_PATTERN.test(value)) {
        throw new TypeError(`${ label } must be 40 lowercase hex characters`);
    }
}

function toPathStatus(change) {
    return { path: change.path, status: change.status };
}

function assertRemote(remote) {
    if (remote === null || typeof remote !== 'object') {
        throw new TypeError('options.remote must be an object');
    }
    if (typeof remote.url !== 'string' || remote.url === '') {
        throw new TypeError('options.remote.url must be a non-empty string');
    }
    if (remote.fetch !== undefined && typeof remote.fetch !== 'function') {
        throw new TypeError('options.remote.fetch must be a function');
    }
}

function assertBranch(branch) {
    if (typeof branch !== 'string' || branch === '') {
        throw new TypeError('options.branch must be a non-empty string');
    }

    const components = branch.split('/');
    const isValid = !FORBIDDEN_REF_CHARACTERS.test(branch)
        && !branch.includes('..')
        && !branch.includes('@{')
        && branch !== '@'
        && !branch.startsWith('-')
        && !branch.endsWith('.')
        && components.every((component) => component !== '' && !component.startsWith('.') && !component.endsWith('.lock'));

    if (!isValid) {
        throw new TypeError(`options.branch is not a valid branch name: ${ JSON.stringify(branch) }`);
    }
}

function assertIdentity(identity, label) {
    if (identity === null || typeof identity !== 'object') {
        throw new TypeError(`${ label } must be an object`);
    }
    for (const field of [ 'name', 'email' ]) {
        const value = identity[field];
        if (typeof value !== 'string' || value === '' || FORBIDDEN_IDENTITY_CHARACTERS.test(value)) {
            throw new TypeError(`${ label }.${ field } must be a non-empty string without <, > or a newline`);
        }
    }
}

function assertSyncOptions(syncOptions) {
    const { message, identity, onto } = syncOptions ?? {};

    if (message !== undefined && (typeof message !== 'string' || message === '')) {
        throw new TypeError('sync options.message must be a non-empty string');
    }
    if (identity !== undefined) {
        assertIdentity(identity, 'sync options.identity');
    }
    if (onto !== undefined) {
        assertOid(onto, 'sync options.onto');
    }
}
