Workspace
=========

One [VFS](../vfs/README.md) joined to one branch of a git remote, on the same SQLite database. Applications read and write files through `workspace.fs` at any time; `sync()` commits the local changes, pulls the remote's and pushes. A conflicting sync stops: it rejects with the details and changes nothing, and the caller resolves the conflict itself and commits it on the remote tip with `sync({ onto })`.

See [the library overview](../README.md) for runtime requirements and storage. Import everything from `workspace/index.js`; other modules are internal.

Examples
--------

On Cloudflare, a Durable Object that owns one workspace. In Kixx this code belongs in the plain class a Durable Object shell delegates to (see `plugins/README.md` at the repository root):

```js
import { DurableObject } from 'cloudflare:workers';
import { createWorkspace } from './lib/workspace/index.js';

export class WorkspaceObject extends DurableObject {
    #workspace = null;

    // Keep one instance per Durable Object: its methods share one lock.
    getWorkspace() {
        this.#workspace ??= createWorkspace(this.ctx.storage, {
            remote: {
                url: this.env.REMOTE_URL,
                headers: { authorization: `Basic ${ btoa(`x-access-token:${ this.env.GIT_TOKEN }`) }` },
            },
            branch: 'main',
            identity: { name: 'Agent', email: 'agent@example.com' },
        });
        return this.#workspace;
    }
}
```

On Node.js and Deno, the same workspace over a SQLite file:

```js
import WorkspaceStorage from './adapters/node/lib/workspace-storage.js';
import { createWorkspace } from './lib/workspace/index.js';

const storage = new WorkspaceStorage({ path: 'data/workspace.sqlite' });
const ws = createWorkspace(storage, { remote: { url, headers }, branch: 'main', identity });
// storage.close() when the workspace is no longer used.
```

Clone, edit, inspect and sync:

```js
const ws = this.getWorkspace();            // inside the Durable Object

if (!await ws.isCloned()) {
    await ws.sync();                        // the first sync clones into the empty VFS
}

await ws.fs.mkdir('/notes', { recursive: true });
await ws.fs.writeFile('/notes/a.txt', 'hello\n');
await ws.fs.rm('/README.md');

const { changes } = await ws.status();      // [ { path: '/README.md', status: 'deleted' }, { path: '/notes/a.txt', status: 'added' } ]
const patch = await ws.diff('/notes');      // 'diff --git a/notes/a.txt b/notes/a.txt\nnew file mode 100644\n...'

const result = await ws.sync({ message: 'Add notes' });
// result.isPushed === true; result.committed lists both changes
```

Handle a conflict: read the three versions, and commit a resolution on the remote tip (see [stopping on a conflict](#stopping-on-a-conflict) and [resolving a conflict](#resolving-a-conflict-onto)):

```js
await ws.fs.writeFile('/src/main.js', 'local\n');
// ...meanwhile someone else pushes a different /src/main.js...

try {
    await ws.sync();
} catch (error) {
    if (error.name !== 'GitError' || error.code !== 'Conflict' || error.data.reason !== 'diverged') {
        throw error;
    }

    const read = (oid) => (oid === null ? null : ws.readBlob(oid));

    for (const { path, baseOid, localOid, remoteOid } of error.data.conflicts) {
        const [ base, local, remote ] = await Promise.all([ read(baseOid), read(localOid), read(remoteOid) ]);
        // base, local, remote: Uint8Array; null where that side has no file at path
        await ws.fs.writeFile(path, merge(base, local, remote));   // merge: your own resolution
    }

    await ws.sync({ onto: error.data.remoteCommit });
}
```

Undo a publish: revert its commits against the previous Release's commit, then sync (see [reverting a commit](#reverting-a-commit)). On a conflict `revert` writes nothing, so apply its clean reversals (`error.data.changes`) and resolve the conflicting paths yourself:

```js
// Puts one version at a path: a blob and its mode, or nothing when oid is null.
async function put(path, oid, mode) {
    const existing = await ws.fs.stat(path).catch(() => null);
    if (existing !== null) {
        await ws.fs.rm(path, { recursive: true });
    }
    if (oid !== null) {
        await ws.fs.mkdir(path.slice(0, path.lastIndexOf('/')) || '/', { recursive: true });
        await ws.fs.writeFile(path, await ws.readBlob(oid));
        await ws.fs.setExecutable(path, mode === '100755');
    }
}

try {
    await ws.revert(published.commit, { base: previous.commit });
} catch (error) {
    if (error.name !== 'GitError' || error.code !== 'Conflict' || error.data.reason !== 'revert-conflict') {
        throw error;
    }
    const { changes, conflicts } = error.data;

    // The clean reversals, deletions first, so a file can replace a directory they empty.
    for (const { path, newOid, newMode } of changes.filter((change) => change.newOid === null)) {
        await put(path, newOid, newMode);
    }
    for (const { path, newOid, newMode } of changes.filter((change) => change.newOid !== null)) {
        await put(path, newOid, newMode);
    }

    for (const conflict of conflicts) {
        // undoByHand: your own resolution from the three versions (readBlob),
        // returning { oid, mode }, or { oid: null } to delete the path.
        const { oid, mode } = await undoByHand(conflict);
        await put(conflict.path, oid, mode);
    }
}

await ws.sync({ message: 'Undo the last publish' });
```

`createWorkspace(storage, options)`
-----------------------------------

Creates a workspace over the storage port (a Durable Object's `ctx.storage`, or `WorkspaceStorage` on Node.js and Deno). Synchronously creates or upgrades the `git_`, `vfs_` and `ws_` tables (see [schema upgrades](../README.md#storage-and-schema-upgrades)) and records the branch on first use. Nothing touches the network until `sync()`.

| Option | Default | Meaning |
| --- | --- | --- |
| `remote.url` | required | The repository URL (see [network](../git/README.md#network)) |
| `remote.headers` | none | `HeadersInit` sent with every request, such as `Authorization`. Never included in errors or results |
| `remote.fetch` | `globalThis.fetch` | |
| `branch` | required | A short branch name, such as `main`, valid for `git check-ref-format` |
| `identity` | required | `{ name, email }`, the commit author and committer. Non-empty, without `<`, `>` or a newline |
| `now` | `Date.now()` | Returns milliseconds since the epoch, for commit times, `mtime`, prune, and an HTTP-date `Retry-After` |
| `wait` | `scheduler.wait`, else `setTimeout` (chosen when called) | `wait(ms)` returns a promise that resolves after `ms` milliseconds; used before a retry after HTTP 429 or 503 (see [rate limits](#rate-limits)). Tests pass a fake so nothing sleeps |
| `gcGraceMs` | 600000 (10 minutes) | How long an unreferenced object survives prune after its last write. A non-negative integer |
| `maxFileSize` | 16777216 (16 MiB) | Passed to the VFS as its file size cap |
| `versionRetentionMs` | 2592000000 (30 days) | How long prune keeps a version after the next sync replaced it. A non-negative integer; see [version retention](#version-retention) |
| `maxVersions` | 500 | The most versions prune keeps, newest first. An integer of at least 1 |
| `maxCheckpoints` | 500 | The most [checkpoints](#checkpoints) kept; creating one beyond it deletes the oldest. An integer of at least 1 |

Throws `TypeError` for a bad storage or option; `GitError` `Unsupported` (`'schema-too-new'`) or `VfsError` `ENOTSUP` (`'schema-too-new'`) when newer code wrote the database; `GitError` `InvalidArgument` (`'branch-mismatch'`, `data.expected`, `data.actual`) when the storage belongs to another branch.

Workspace members
-----------------

### `fs`

The workspace's `VirtualFileSystem` (see [VFS methods](../vfs/README.md#methods)), including `glob` and `grep` to search the draft's paths and lines. Its methods never wait for a sync; a write that lands during a sync is kept (see [deferred writes](#deferred-writes)).

### `sync({ message, identity, onto })`

The first call clones the branch into the VFS, which must be empty, or creates the branch on a remote with no refs (see [first sync](#first-sync)). Later calls commit the local changes, pull and push (see [how sync works](#how-sync-works)).

- `message`: the commit message, a non-empty string. Default on a first sync to an empty remote: `Initial commit`, then the change lines below when files are committed. Otherwise: `Update 1 file` or `Update <n> files`, a blank line, then one `A|M|D <path>` line (added, modified, deleted; the path without its leading `/`) for each of the first 20 changes, `... and <k> more` when there are more, and a final newline.
- `identity`: `{ name, email }` for this commit; default the workspace identity.
- `onto`: a 40-hex lowercase commit oid that must equal `refs/remotes/origin/<branch>`, the `remoteCommit` of a stopped sync. The local changes are committed on it instead of on the last synced commit (see [resolving a conflict](#resolving-a-conflict-onto)). Any other shape is a `TypeError`, before anything runs.
- Resolves a `SyncResult` (below).
- Errors: `GitError` `Conflict` (`'workspace-not-empty'`, with the `PushRejected` `'remote-not-empty'` as `cause`) when the VFS is not empty on the first sync and the remote has refs; `PushRejected` (`'remote-not-empty'`) when the VFS is empty and another writer created a ref after the clone found none; `Conflict` (`'diverged'`) when a local change conflicts (see [stopping on a conflict](#stopping-on-a-conflict)); `InvalidArgument` (`'stale-onto'`, `data.expected` the remote-tracking commit, or `null` before the first sync, and `data.actual` the given `onto`) when `onto` is not the remote-tracking commit, changing nothing and cloning nothing; `NotFound` (`data.oid`) when `onto` is not in the object store; `Unsupported` (`'symlink'`, `'submodule'` or `'invalid-path'`, with `data.path`, and `data.vfsReason` for a path) when the branch has content the VFS cannot hold; `PushRejected` (`'retries-exhausted'`, `data.attempts`, `cause`) after 5 push attempts while the remote kept moving, or the push error itself when the remote refused without moving; any clone, fetch or push error (see [git errors](../git/README.md#errors)). `TypeError` for a bad option.
- A failed sync leaves the VFS and the local changes as they were, and the next sync starts again from the last synced commit, so retrying is safe. Only refs (such as a push whose response was lost) and unreferenced objects can be left behind.
- The exception is the prune that ends the sync. When it fails (for example a root's object is missing), the push, the VFS update and the new synced commit are already done; check `status()` or the remote. No object is deleted, and the next `sync()` or `prune()` retries the prune.
- A remote answering HTTP 429 or 503 is retried within the sync (see [rate limits](#rate-limits)). When the sync gives up, it rejects with `GitError` `HttpError` (`data.status`, `data.retryAfterSeconds`).

`SyncResult` (`workspace/workspace.js`):

| Field | Meaning |
| --- | --- |
| `isCloned` | True when this sync was the first: it cloned the branch, or created it on an empty remote |
| `commit` | The commit the VFS now matches: the new last synced commit |
| `previousCommit` | The last synced commit before the sync; `null` for a first sync. Still that commit with `onto` |
| `isPushed` | True when a commit was pushed. On a first sync, true when it created the branch on an empty remote, which is how a caller tells it from a clone, or pushed a child of an adopted lost-response commit |
| `committed` | `{ path, status }[]`: local changes pushed (on a first sync to an empty remote, every committed file as `'added'`, also when a lost-response commit is adopted unchanged; the changes from that commit when a child is pushed). `status` is `'added' \| 'modified' \| 'deleted'`. With `onto`, relative to `onto` |
| `pulled` | `{ path, status }[]`: remote changes written into the VFS (every file for a clone) |
| `deferred` | Paths whose remote change was skipped because a local write landed there during the sync |
| `replacedUntracked` | Untracked VFS entries removed or overwritten because they blocked a remote file |
| `attempts` | Push attempts made; 0 for a clone or when nothing needed pushing, 1 for a first sync to an empty remote, adopted or not |
| `pruned` | `{ objects, shallowAdded, shallowRemoved, versionsDropped, tombstones }` from the prune that ends the sync (see [`prune()`](#prune)). A first sync (a clone or an initial commit) does not prune: `objects`, `shallowAdded`, `shallowRemoved` and `versionsDropped` are 0, and `tombstones` counts those the apply removed |

Paths in results are VFS paths (`/src/a.txt`).

### `isCloned()`

Resolves `true` once the first sync has cloned the branch; `false` before and during it. Does not wait for a running sync.

### `listVersions()`

Resolves every commit the workspace has synced to, newest first, as `{ commit, syncedAt, supersededAt }[]` (`WorkspaceVersion`, `workspace/schema.js`). A version is recorded whenever a sync moves the last synced commit: a clone, a push, a pull, a first sync to an empty remote, an adopted lost-response commit (or, when the draft changed since, the child pushed on it, which alone is recorded), or a resolving `sync({ onto })`. A sync that leaves the synced commit where it was, or stops on a conflict, records nothing. A commit synced to again moves to the newest position.

- `commit`: the commit oid. The first entry is the current version, the last synced commit.
- `syncedAt`: when it became the synced commit, in milliseconds from the workspace's `now`; 0 for the version a schema upgrade recorded (the time is unknown).
- `supersededAt`: when the next synced commit replaced it; `null` for the current version.

Resolves `[]` before the first sync and never rejects `'not-cloned'`. Does not wait for a running sync. Every listed commit is kept with its full tree and readable with the [commit reads](#reading-stored-commits) until prune drops it under the [version retention](#version-retention) rule; prune also drops the row of a version it cannot read, so the list holds only readable commits.

### `createCheckpoint()`

Stores the draft as a [checkpoint](#checkpoints) and resolves `{ commit, createdAt }` (`WorkspaceCheckpoint`, `workspace/schema.js`): the commit oid and the time from the workspace's `now`. Takes no arguments. The commit's tree holds the files a sync would commit at that moment (tracked and unignored files, as `status()` sees them; writes landing during the call are left out), its only parent is the last synced commit, its message is `Checkpoint`, and its author and committer are the workspace identity. A draft with no local changes gets the last synced commit's tree. A commit already recorded moves to the newest position. Moves no ref. Waits for the lock. Errors: `GitError` `NotFound` (`'not-cloned'`) before the first sync; Studio syncs a new workspace before any checkpoint.

### `listCheckpoints()`

Resolves the checkpoints, newest first, as `{ commit, createdAt }[]`; `[]` before the first sync and when there are none. Does not wait for a running sync. Every listed commit is readable with the [commit reads](#reading-stored-commits); prune drops the row of one it cannot read.

### `deleteCheckpoints(commitOids)`

Deletes the named checkpoints in one transaction and resolves how many it deleted; unknown oids are ignored. Their objects are deleted by a later prune, once older than `gcGraceMs` and kept by nothing else. Waits for the lock. Rejects with `TypeError` unless `commitOids` is an array of 40-lowercase-hex oids.

### `restore(commitOid)`

Sets the draft to a stored commit's tree in one transaction and resolves `{ commit, changes, replacedUntracked, removedUntracked }` (`RestoreResult`, `workspace/restore.js`): `commit` the argument; `changes` the draft's files that changed, as `{ path, status }[]` sorted by path (`[]` when the draft already equals the commit); `replacedUntracked` the untracked entries removed because they blocked a file of the commit; `removedUntracked` the untracked files removed because the commit's `.gitignore` files no longer ignore them, sorted by path. See [restoring and discarding](#restoring-and-discarding). Waits for the lock. Errors, each changing nothing:

- `TypeError` when `commitOid` is not 40 lowercase hex characters, before the lock.
- `GitError` `NotFound` (`'not-cloned'`) before the first sync.
- `GitError` `NotFound` (`'commit-unavailable'`, `data.oid`, `data.url`, `data.message`) when the commit is not stored and the remote will not serve it (no ref reaches it); `ParseError` (`'type-mismatch'`) for a stored object that is not a commit; any fetch error, after the rate-limit retries of [`sync()`](#rate-limits).
- `GitError` `Unsupported` (`'symlink'`, `'submodule'`, `'invalid-path'`, `data.path`) when the commit holds content the VFS cannot store.
- `GitError` `Conflict` (`'draft-changed'`, `data.rev`, the VFS rev the call started from) when a VFS write landed during the call. Call again.

### `discard()`

Discards the draft (STU-5): restores it to the last synced commit, with no request, and clears the deferred paths, so `status().changes` and `status().deferred` are empty afterwards. Checkpoints are kept. Resolves as `restore`. Before the first sync it removes every VFS entry instead, ignored files and empty directories included, and resolves `{ commit: null, changes, replacedUntracked: [], removedUntracked: [] }` with each removed file as `'deleted'`; the next `sync()` then clones. Waits for the lock. Errors: `GitError` `Conflict` (`'draft-changed'`) when a write landed during the call.

### `revert(commitOid, { base })`

Writes into a clean draft the changes that take `commitOid` back to `base`, and resolves `{ commit, base, changes, replacedUntracked, removedUntracked }` (`RevertResult`, `workspace/revert.js`): `commit` the argument; `base` the base commit, or `null` for the empty tree; `changes` the draft's files written or deleted, as `{ path, status }[]` sorted by path (`[]` when every path was already at `base`'s version); `replacedUntracked` as for `restore`; `removedUntracked` the untracked files removed because the `.gitignore` files after the reversal no longer ignore them, sorted by path. The next `sync()` commits them as one linear commit. `base` defaults to the commit's only parent, or the empty tree for a root commit; a merge commit needs one. See [reverting a commit](#reverting-a-commit). Waits for the lock. Errors, each changing nothing:

- `TypeError` when `commitOid` or `base` is not 40 lowercase hex characters, or the options are not an object, before the lock.
- `GitError` `NotFound` (`'not-cloned'`) before the first sync.
- `GitError` `Conflict` (`'draft-not-clean'`, `data.changes` as `{ path, status }[]`, `data.deferred`) when the draft has a local change or a deferred path, before any request.
- `GitError` `InvalidArgument` (`'base-required'`, `data.oid`, `data.parents`) for a merge commit without `base`.
- As `restore` for a commit or base that is unavailable (`'commit-unavailable'`), not a commit (`'type-mismatch'`), holds content the VFS cannot store at a path the reversal writes (`Unsupported`, checked before conflicts), or for a write landing during the call (`'draft-changed'`).
- `GitError` `Conflict` (`'revert-conflict'`) when any path cannot be reversed cleanly; see the data below.

### `status()`

Resolves a `WorkspaceStatus` (`workspace/workspace.js`):

| Field | Meaning |
| --- | --- |
| `branch` | The short branch name |
| `commit` | The last synced commit |
| `rev` | The current VFS rev |
| `changes` | `{ path, status }[]`: what a sync would commit now, sorted by path |
| `deferred` | Paths deferred by the last sync, sorted |

Errors: `GitError` `NotFound` (`'not-cloned'`) before the first clone.

### `diff(path)`

Resolves a git-style unified diff of the local changes at or below `path` (every change when omitted), in path order, or `''` when nothing changed. `git apply` reproduces the new content. Errors: as `status`, and `VfsError` `EINVAL` for a bad path.

- Headers as `git diff`: `diff --git`, mode lines, `index <old7>..<new7>`, `---` / `+++`; hunks have 3 lines of context and no function-name context. Hunks for ambiguous inputs may differ from git's.
- Binary: a file with NUL in its first 8000 bytes, or larger than 1048576 bytes (1 MiB, `MAX_DIFF_BYTES`), on either side, prints `Binary files a/<path> and b/<path> differ`.
- Above an edit distance of 2000 lines the diff replaces the whole changed middle: valid, not minimal.
- A mode-only change prints only its mode lines.

### `prune()`

Reclaims storage; every sync also runs it, so calling it is rarely needed. First drops the versions outside the [version retention](#version-retention) rule. Then keeps the objects (commit and full tree, not parents) of the last synced commit, `refs/heads/<branch>`, `refs/remotes/origin/<branch>`, every remaining version and every checkpoint, plus every blob the VFS references. Deletes any other object last written more than `gcGraceMs` ago, resets the shallow record to the kept commits, and deletes VFS tombstones at or below the synced rev. Resolves `{ objects, shallowAdded, shallowRemoved, versionsDropped, tombstones }` (`objects` deleted, shallow boundaries added and removed, version rows deleted, tombstones deleted). `versionsDropped` counts versions aged out, over `maxVersions`, or unreadable (commit missing, not a commit, or tree not fully stored); such a version never fails the prune, though a stored object that fails to parse does. An unreadable checkpoint's row is deleted the same way, uncounted; a readable checkpoint is never dropped. Errors: as `status`; a missing or malformed object of a root rejects, deleting no object.

### `checkInvariants()`

Resolves one description per violated invariant, or `[]`: the VFS invariants (`checkVfsInvariants`) plus the workspace's own (the synced rev and commit are consistent; no version is recorded before the first sync, and afterwards the synced commit is the one current version; no checkpoint is recorded before the first sync, and afterwards every checkpoint is a readable commit whose only parent is the synced commit; every tracked path not changed since the last sync equals the synced commit; every untracked file is ignored or changed since the last sync). For tests and diagnostics.

### `readCommitInfo(oid)`

Resolves a stored commit as a `CommitInfo` (`workspace/workspace.js`): `{ oid, tree, parents, author, committer, message }`. `oid` is the argument; `tree` the root tree oid; `parents` the parent oids in order; `author` and `committer` are `{ name, email, timestamp, timezone }` (`timestamp` in seconds, `timezone` as stored, such as `'+0000'`); `message` verbatim, with its trailing newline. Errors: see [reading stored commits](#reading-stored-commits).

### `listFilesAt(commitOid)`

Resolves every file in the commit's tree as `{ path, oid, mode }[]` (`CommitFile`), with VFS paths sorted by their UTF-8 bytes; `[]` for an empty tree. `mode` is `'100644'` or `'100755'` for every commit the workspace made or applied. A commit it did not make (such as a remote tip whose pull failed `Unsupported`) may also list `'120000'` (symlink) and `'160000'` (submodule) entries as stored; a submodule's `oid` is a commit in another repository, never readable with `readBlob`. Reads the commit and its trees but not the blobs, so a listed blob may still be missing. Errors: see [reading stored commits](#reading-stored-commits).

### `readBlob(oid)`

Resolves a blob's bytes as a `Uint8Array`, a new array on every call that the caller may change. Errors: see [reading stored commits](#reading-stored-commits); an object that is not a blob is `ParseError` (`'type-mismatch'`, `data.expected` `'blob'`, `data.actual`).

### `diffCommits(oldCommitOid, newCommitOid)`

Resolves the file changes between the trees of two stored commits, like `git diff-tree -r`, as `{ path, status, oldOid, newOid, oldMode, newMode }[]` (`CommitChange`), with VFS paths sorted by their UTF-8 bytes (not git's order). `status` is `'added' | 'modified' | 'deleted'`; oid and mode are `null` on the side without the file. A mode-only change is `'modified'` with equal oids. A path that changes between a file and a directory is a `'deleted'` entry plus `'added'` entries below it (or the reverse). Equal trees resolve `[]`. Symlink and submodule entries appear as in `listFilesAt`. Reads both commits and the trees on changed paths, not the blobs. Errors: see [reading stored commits](#reading-stored-commits); when both commits are missing, `data.oid` names the old one.

Reading stored commits
----------------------

`readCommitInfo`, `listFilesAt`, `readBlob` and `diffCommits` read the workspace's own git objects, for showing history, checking a restore or resolving conflicts. They take no lock, so they answer while a sync runs. They are read-only: there is no way to write objects behind the workspace.

- Arguments are checked first: an oid that is not 40 lowercase hex characters rejects with `TypeError`.
- Before the first clone, and during it, every call rejects with `GitError` `NotFound` (`'not-cloned'`).
- A missing object rejects with `GitError` `NotFound` with `data.oid`, which may name a tree inside the commit; an object of another type with `ParseError` (`'type-mismatch'`, `data.oid`, `data.expected`, `data.actual`). A tree entry name that is not UTF-8 rejects with `GitError` `Unsupported` (`'non-utf8-name'`). Other parse errors of a corrupt object propagate unchanged.
- Guaranteed readable: the last synced commit, `refs/heads/<branch>`, `refs/remotes/origin/<branch>` and every commit [`listVersions()`](#listversions) or [`listCheckpoints()`](#listcheckpoints) lists, each with its full tree. A version the [retention](#version-retention) rule drops may be deleted by the same prune, once its objects are older than `gcGraceMs`. Any other object may be pruned once it is older than `gcGraceMs`, including between two reads of the same commit. Reading an object does not protect it from prune.

Restoring and discarding
------------------------

[`restore(commitOid)`](#restorecommitoid) sets the draft to any stored commit's tree; [`discard()`](#discard) sets it back to the last synced commit. Neither commits: the next `sync()` commits the difference between the last synced commit and the draft as one linear commit, as it commits any draft.

```js
await ws.discard();                                     // drop every local change

await ws.restore(checkpoint.commit);                    // return to a checkpoint (STU-6)

await ws.restore(release.commit);                       // restore an earlier Release (CONT-9)
await ws.sync({ message: 'Restore an earlier version' });
```

- **What changes.** The draft is the tracked and unignored files a sync would commit. Untracked files the target's `.gitignore` files still ignore stay, so an ignored file survives a discard. An untracked entry where the target needs a file or a directory (an ignored file named like a directory of the target, for example) is replaced and listed in `replacedUntracked`. An untracked file the target's `.gitignore` files no longer ignore (one hidden only by an ignore line the draft added, for example) is removed in the same transaction and listed in `removedUntracked`; otherwise the next sync would commit a file that was never part of the draft. Directories a deletion empties are removed. Discard on a never-synced workspace is the exception: it removes everything.
- **What stays.** The last synced commit, the refs, the versions and the checkpoints never change, so returning to a checkpoint keeps the later ones and going forward again is a `restore` of a later one. Delete them with [`deleteCheckpoints()`](#deletecheckpointscommitoids). Deferred paths stay after a restore to another commit, so the next sync still stops on a remote change a path holds; `discard()` clears them, because the last synced commit already has those remote changes.
- **All or nothing.** The changes are computed for one VFS rev and applied in one transaction that first checks no write landed after it. If one did, the call rejects `Conflict` (`'draft-changed'`) and changes nothing; call again. Nothing is ever deferred.
- **Network.** The commit is fetched by oid at depth 1 with [`fetchCommit`](../git/README.md#fetchcommitrepo-options) only when it is not stored with its full tree. A checkpoint, a recorded version and the last synced commit are always stored, so restoring one and every `discard()` make no request and work while the remote is unreachable. A commit the workspace never held (another editor's, or one older than the clone) costs about a clone. Each call has its own rate-limit budget, as a sync does.
- **Fetched commits.** A fetched commit is not recorded as a version. It is protected from prune for `gcGraceMs` only; after the restore the VFS references every blob written, which prune always keeps.
- **Refused content.** A target with a symlink, a submodule or a path the VFS cannot store is refused `Unsupported` before anything changes.

Reverting a commit
------------------

[`revert(commitOid, { base })`](#revertcommitoid--base-) undoes a commit (WFS-10, CONT-9's undo): it writes into the draft the changes from the commit's tree back to `base`'s tree, and the caller's next `sync()` commits them as one commit on the last synced commit. That sync is an ordinary sync: it replays the commit onto a moved remote, or stops on a conflict with a remote change, as for any draft. There is no merge commit and no force push. An empty reversal leaves nothing to commit, and the sync pushes nothing.

- **Clean draft.** The draft must have no local change and no deferred path (what `status()` reports), so the undo commit holds nothing else. Otherwise it rejects `'draft-not-clean'` before any request; sync or discard first.
- **Base.** `base` defaults to the commit's only parent. A root commit (no parent) reverses against the empty tree, so its files are deleted. A merge commit without `base` is refused `'base-required'`. A given `base` wins for any commit; to undo a publish that spanned several commits, pass the previous Release's commit.
- **Per path,** for each path that differs between the commit and `base`, comparing blob oid and mode with the last synced commit (the current version; none when the path is absent or a directory):
  - equal to the commit's version: reversed (`base`'s version is written, or the file deleted when `base` has none);
  - equal to `base`'s version: nothing to do;
  - otherwise: a conflict.
- **Files against directories.** A path the reversal writes conflicts when the current tree has a directory there holding a file the reversal does not delete (reported at that path, with `currentOid` `null`), or a file at an ancestor the reversal does not delete (reported at the ancestor). Otherwise writing the file would delete files neither the commit nor `base` knows about.
- **Always stops.** Any conflict rejects `GitError` `Conflict` (`'revert-conflict'`) and changes nothing; there is no way to apply part of a reversal. Build the result by hand: write every clean reversal the rejection lists in `changes`, read the three versions of each conflict with `readBlob` and write what the undo should leave with `fs`, then `sync()` (see the example in [examples](#examples)).
- **Untracked files.** As for [restore](#restoring-and-discarding): an untracked file the `.gitignore` files after the reversal no longer ignore is removed and listed in `removedUntracked`.
- **Fetching.** The commit and `base` are fetched by oid at depth 1 when they are not stored with their full trees (recorded versions are), so a revert may make two fetches.

`error.data` of a `'revert-conflict'`:

| Field | Meaning |
| --- | --- |
| `reason` | `'revert-conflict'` |
| `commit` | The commit being reverted |
| `base` | The base commit, or `null` for the empty tree |
| `currentCommit` | The last synced commit the paths were compared with |
| `conflicts` | One entry per conflicting path, sorted by the UTF-8 bytes of the path, no cap |
| `changes` | The clean reversals, not applied: `{ path, status, oldOid, newOid, oldMode, newMode }[]` sorted by the UTF-8 bytes of the path, where `old` is the commit's (and the current) version and `new` is `base`'s; `newOid` and `newMode` are `null` for a deletion |

Each `conflicts` entry is `{ path, commitOid, commitMode, baseOid, baseMode, currentOid, currentMode }`, each pair `null` where that tree has no file at `path`:

| Field | Meaning |
| --- | --- |
| `path` | The VFS path |
| `commitOid`, `commitMode` | The blob and mode at `path` in the commit |
| `baseOid`, `baseMode` | The blob and mode at `path` in `base` |
| `currentOid`, `currentMode` | The blob and mode at `path` in the last synced commit |

- **Readability.** The oids in a rejection are readable when it arrives. `currentOid`s are in the last synced commit. `commitOid`s and `baseOid`s, and the `oldOid`s and `newOid`s of `changes`, stay readable while those commits are recorded versions; a commit fetched for the revert is protected only for `gcGraceMs` and may go at a later `sync()` or `prune()`. A caller that then gets `NotFound` calls `revert` again, which fetches it again.

Version retention
-----------------

The workspace records every commit it syncs to (see [`listVersions()`](#listversions)) and keeps their full trees, so older versions stay readable for undo and restore with no help from the caller.

- **Recorded:** a version is recorded, with its time, in the transaction that moves the last synced commit: a clone, a push, a pull, a first sync to an empty remote, an adopted lost-response commit (or the child pushed on it), or a resolving `sync({ onto })`. The version it replaces gets its `supersededAt` time then. A sync that leaves the synced commit where it was records nothing.
- **Kept:** a version is kept while both hold: it is among the newest `maxVersions` (default 500), and it is the current version or was replaced no more than `versionRetentionMs` ago (default 2592000000 ms, 30 days). The 30 days run from when the next sync replaced the version, not from when it was synced, so a replaced version stays 30 days after the sync that replaced it, however old it is. A version replaced exactly `versionRetentionMs` ago is kept; one millisecond older is dropped. The current version (the last synced commit) is never dropped.
- **Dropped:** each prune first deletes the rows that fail the rule, then the rows of versions it cannot read (commit missing, not a commit, or tree not fully stored), and counts both in `versionsDropped`. A dropped version's objects are deleted by the same prune once they are older than `gcGraceMs` and nothing else keeps them. Reading it then rejects `NotFound` with `data.oid`.
- **Not kept:** a version's parents. Commits another writer pushed between two of this workspace's syncs are deleted once older than `gcGraceMs`.
- **Shallow record:** it follows the kept commits: each kept commit with a parent outside the kept set is a boundary, so later fetches and pushes stay correct.
- **Storage cost:** shared trees and blobs are stored once, so each version costs only the trees and blobs it changed. Each prune reads every recorded version once and each distinct tree at most once.

Checkpoints
-----------

A checkpoint is a snapshot of the draft (STU-6): a commit stored only in this workspace, made by [`createCheckpoint()`](#createcheckpoint).

- **Never pushed.** No ref names a checkpoint, and `sync()` still pushes exactly one commit built from the draft on the last synced commit. No checkpoint reaches the remote or becomes a parent of a pushed commit.
- **Lifetime:** a sync that moves the last synced commit (a push, a pull, or both) deletes every checkpoint, in the same transaction as the new synced state: each one's parent is the replaced commit. A sync with nothing to do, a sync stopped by a conflict, and `prune()` delete none, except that prune deletes the row of a checkpoint it cannot read. Checkpoints are never aged out; beyond `maxCheckpoints` (default 500) creating one deletes the oldest. [`deleteCheckpoints()`](#deletecheckpointscommitoids) deletes some by oid.
- **Kept:** prune keeps each checkpoint's commit and full tree, whatever its age. Its parent is the last synced commit, so it is never a shallow boundary.
- **Reading one:** pass its oid to `readCommitInfo`, `listFilesAt`, `readBlob` or `diffCommits`; `diffCommits(status().commit, checkpoint)` lists what the draft had changed then.

```js
const { commit } = await ws.createCheckpoint();        // after an agent turn
const checkpoints = await ws.listCheckpoints();         // [ { commit, createdAt }, ... ], newest first
const changes = await ws.diffCommits((await ws.status()).commit, commit);
```

How sync works
--------------

A clone (the first sync) shallow-clones the branch at depth 1 and writes every file into the empty VFS in one transaction.

### First sync

The first `sync()` depends on the VFS and on the remote:

- **Empty VFS, remote has the branch:** a clone.
- **Remote has no refs at all** (a new, empty repository), whatever the VFS holds: the branch is created from the draft. Every VFS file at the start of the sync, minus untracked files a `.gitignore` ignores, is committed as a root commit (an empty VFS gives a commit with the empty tree) and pushed with [`pushInitialCommit`](../git/README.md#pushinitialcommitrepo-options). The result has `isCloned: true`, `isPushed: true`, `attempts: 1`, and every committed file in `committed` as `'added'`. The default message is `Initial commit`, followed by a blank line and the `A <path>` lines when files are committed. `message` and `identity` apply. Ignored files stay in the VFS, untracked. Writes made during the sync are local changes for the next one.
- **Empty VFS, remote has other branches but not ours:** `NotFound` (`'branch-not-found'`). A history unrelated to the existing branches is never started.
- **Non-empty VFS, remote has refs:** `Conflict` (`'workspace-not-empty'`), after one discovery request, with the `PushRejected` `'remote-not-empty'` as `cause`.
- **Another writer creates the branch first:** the push is rejected and nothing changes. With an empty VFS the error is `PushRejected` (`'remote-not-empty'`, or `'rejected'` when it happened after discovery), and the next `sync()` clones.
- **Lost response:** when an initial push reached the remote but its response did not reach the workspace, the next `sync()` of a non-empty VFS finds the remote branch at X, a root commit it stored. Only this workspace could have built X, so the sync adopts it, whatever its tree:
  - If tree(X) equals the tree it just built from the VFS, it records X as if it had pushed it, with `isPushed: false` and every file of X in `committed` as `'added'`.
  - Otherwise (the draft changed after the lost push), it commits the VFS as a child of X and pushes it with [`pushBranch`](../git/README.md#pushbranchrepo-options), so the remote's history stays linear. The result has `isPushed: true`, `commit` the child, and the changes from X in `committed`. The default message is `Update <n> files` with the `A|M|D <path>` lines; `message` and `identity` apply. A failed push of the child (for example `'remote-moved'` when another writer built on X meanwhile) leaves no refs, and the next `sync()` meets a tip with a parent.

  A remote tip that isn't a stored root commit (another writer built on X, or a different repository) is `'workspace-not-empty'`.

A failed first sync leaves no refs and changes nothing in the VFS or the `ws_` tables. A first commit has no parent, so no shallow record is written, and later syncs and prunes work as after a clone.

A later sync:

1. Takes a snapshot of the VFS in one synchronous step and compares only the paths changed since the last sync (from `changesSince`) with the last synced commit. Untracked files that a `.gitignore` ignores are left out.
2. Commits the local changes on the last synced commit (the local commit), with the given or default message. With `onto`, on `onto` instead (see [resolving a conflict](#resolving-a-conflict-onto)).
3. Fetches the remote branch, downloading only objects new since the last fetch.
4. If the remote moved, replays the local changes onto the remote tip. A local change that conflicts with a remote one stops the sync before anything is pushed (see [conflicts](#conflicts)).
5. Pushes. If the remote moved again (or refused with `'rejected'` and then turned out to have moved), fetches and goes back to step 4, at most 5 attempts (`MAX_PUSH_ATTEMPTS`) in all.
6. Writes the remote's changes into the VFS in one transaction, skipping paths written during the sync, and records the pushed (or fetched) commit as the last synced commit.
7. Prunes.

When nothing changed on either side, nothing is committed or pushed.

Only files are tracked, as in git: an empty directory is never committed, and a directory left empty by a remote deletion is removed.

Conflicts
---------

A local change conflicts when the remote changed the same path differently, when one side has a file where the other has a directory, or when the path was deferred by the previous sync. An identical change on both sides is not a conflict. Non-conflicting local changes are replayed onto a moved remote and pushed. A conflict stops the sync; the workspace never pushes any ref but its branch.

### Stopping on a conflict

An attempt whose remote tip conflicts with any local change rejects with `GitError` `Conflict` and this `data`:

| Field | Meaning |
| --- | --- |
| `reason` | `'diverged'` |
| `baseCommit` | The last synced commit, or `onto`: the merge base |
| `localCommit` | The local changes committed on `baseCommit`. Informational: never pushed. Kept until the next sync when the stop came on the first attempt (`refs/heads/<branch>` points at it); after a stop on a retry, prune may delete it |
| `remoteCommit` | The remote tip of the attempt that stopped (on a retry, that attempt's fetch) |
| `conflicts` | `{ path, baseOid, baseMode, localOid, localMode, remoteOid, remoteMode }[]`, one per clashing path |

- `baseOid` and `baseMode`, `localOid` and `localMode`, `remoteOid` and `remoteMode`: the blob at `path` in the tree of `baseCommit`, `localCommit` and `remoteCommit`. Modes are `'100644'` or `'100755'`. Both are `null` when that tree has no entry at `path` or has a directory there. The tree of `localCommit` is the VFS's tracked and unignored files when the sync took its snapshot.
- A file against a directory is reported once, at the path where they clash, with `null` on the directory side. A local file `/a` against remote files under `/a/`: one entry at `/a`, remote fields `null`. Local files under `/a/` (`/a/x`, `/a/z`) against a remote file `/a`: one entry at `/a`, local fields `null`.
- Entries are deduplicated by path and sorted by the UTF-8 bytes of the path.
- A path the previous sync deferred conflicts even when the remote has not moved; then `remoteCommit === baseCommit`. Its remote change is already in `baseCommit`; see the warning under [resolving a conflict](#resolving-a-conflict-onto).
- `Unsupported` (`'symlink'`, `'submodule'`, `'invalid-path'`) takes precedence: it is checked first.

The sync pushes nothing, does not prune, and leaves the VFS, `ws_meta` and `ws_deferred` unchanged. `refs/remotes/origin/<branch>` is at `remoteCommit`. `refs/heads/<branch>` is left at `localCommit`, or at an earlier attempt's candidate when the conflict first appeared on a retry; the next sync starts from the last synced commit either way. Writes during the sync stay in the VFS as local changes for the next sync; `localOid` comes from the snapshot.

Every oid in `conflicts` stays readable with `ws.readBlob(oid)` (see [reading stored commits](#reading-stored-commits)) until a later sync: prune keeps the trees of the last synced commit, `refs/remotes/origin/<branch>` and `refs/heads/<branch>`, and every blob the VFS references. After a first-attempt stop `refs/heads/<branch>` is at `localCommit`, so local blobs are kept too. After a stop on a retry it is at the failed candidate, so a local blob the VFS has since overwritten has no such guarantee.

Syncing again is safe: it rejects again, with the latest remote tip as `remoteCommit`, or resolves once no conflict remains. A path stops conflicting when the local version equals the remote's. To keep a merged or local version, write it and sync with `onto: remoteCommit` (see [resolving a conflict](#resolving-a-conflict-onto)).

### Resolving a conflict (`onto`)

`sync({ onto })` commits the caller's resolution on the remote tip `onto` as one linear commit with parent `onto`: no merge commit, no force push.

- `onto` must equal `refs/remotes/origin/<branch>`, the `remoteCommit` of the latest stopped sync. Checked in this order, inside the lock and before anything is written or fetched, each changing nothing: a stale `onto` (or any `onto` on the first sync) rejects with `InvalidArgument` `'stale-onto'`; an `onto` missing from the object store with `NotFound`; content the VFS cannot hold between the last synced commit and `onto` with `Unsupported`.
- The `'stale-onto'` error's `data` has `reason`, `expected` (the remote-tracking commit, or `null` before the first sync, when nothing is cloned) and `actual` (the given `onto`).
- The local changes are still the VFS against the last synced commit. They are applied to `onto`'s tree: written paths win, untouched paths take `onto`'s version, and a change equal to `onto`'s version is a no-op. A deletion of a path `onto` lacks is dropped. A path the remote deleted and the caller kept is added back.
- File/directory clashes always give a valid tree, with the VFS side winning, never `'path-conflict'`: a kept file replaces `onto`'s directory at its path, and kept files under a path replace `onto`'s file there.
- When nothing differs from `onto`, nothing is pushed and the workspace becomes synced at `onto` (`commit === onto`, `isPushed: false`).
- Only remote changes after `onto` can conflict. A clash with one stops the sync again, with `baseCommit` `onto` and `localCommit` the local commit on `onto`. A remote change after `onto` that does not clash is replayed onto, and the resolution lands on the newer tip.
- Paths deferred by the previous sync do not count as remote changes, so the VFS's version is kept, and `ws_deferred` is cleared on success.
- Warning, deferred paths: the remote change the local write never saw is already in the last synced commit, the merge base. Unless the remote changed the path again, its entry has `baseOid === remoteOid` (and equal modes), so a three-way merge sees no remote change and keeps the local version. Committing that with `onto` silently discards the remote edit. Compare `localOid` with `remoteOid` before keeping the local version.
- `onto` equal to the last synced commit is a plain sync, except for the deferred paths above. `onto` without a prior stop (the tracking ref ahead after a failed sync) applies the local changes to the fetched tip, without conflict detection against the last synced commit.
- A sync whose response was lost may have pushed. `onto` is then stale (`'stale-onto'`) or equals the new synced commit; check `status()`.
- Limit: a resolution equal to the last synced commit's version (the same bytes and mode, or absent there too) cannot be told from an untouched path, so `onto`'s version is kept. For example, when both sides added a path and the caller deletes it, `onto`'s file stays. A caller cannot "keep base" through `onto`. Instead, sync with `onto` keeping theirs, then write the base version and sync again (two commits).

### Rate limits

Each `sync()` wraps `remote.fetch` (`git/protocol/backoff.js`) with one budget for all its requests: at most 3 retries and 60 seconds of waiting. A 429 or 503 answer waits as `Retry-After` says (delta-seconds, or an HTTP-date measured with `now`), or, without a usable header, 1, 2, then 4 seconds plus up to 25% random jitter, and sends the request again. `Retry-After: 0` retries at once but still uses a retry. When the retries are spent, or `Retry-After` asks for more than the budget has left, the sync stops at once with `GitError` `HttpError`: `data.status` is 429 or 503 and `data.retryAfterSeconds` is the header in whole seconds (rounded up), or `null`. `toKixxError()` turns it into `ServiceUnavailableError` with `retryAfterSeconds`, which the router sends as `retry-after`. A waiting sync holds the lock, so the budget keeps a workspace from stalling for long. Network failures and other statuses are not retried.

Deferred writes
---------------

Sync never clobbers a write made while it runs. When the VFS changes during a sync at a path the remote also changed (or at an ancestor or descendant of it), that remote change is skipped and the path is recorded as deferred (`ws_deferred`, `SyncResult.deferred`, `status().deferred`). The VFS keeps the local version for now.

The next sync treats a deferred path as changed on the remote, so the local write there conflicts: the sync stops and reports it. Any `onto`, including the last synced commit itself, takes the VFS's version of deferred paths and clears them: this is how a caller keeps a deferred write after a stop with `remoteCommit === baseCommit`, discarding the remote change it was written over (see the warning under [resolving a conflict](#resolving-a-conflict-onto)). Writes during a sync to paths the remote did not change are ordinary local changes for the next sync.

`.gitignore`
------------

Untracked files follow the workspace's `.gitignore` files, read from the VFS: blank lines and `#` comments; `\#` and `\!` escapes; trailing spaces trimmed unless escaped; `!` negation; a trailing `/` for directories only; a leading or middle `/` anchors to the `.gitignore`'s directory; `*`, `?` and `[...]` (ranges and `!` or `^` negation) never match `/`; `**` for any number of directories. The last matching pattern wins and a deeper `.gitignore` beats a shallower one. A path inside an ignored directory cannot be re-included. Patterns are compiled by the VFS's glob compiler (`vfs/glob.js`), which never backtracks, so a `.gitignore` in repository content can't make matching slow.

Not supported: global excludes (`core.excludesFile`), `.git/info/exclude`, `core.ignoreCase` (matching is case-sensitive) and POSIX classes such as `[[:alpha:]]`. A pattern with an unterminated `[` or a trailing lone `\` never matches.

Tracked files stay tracked when ignored, as in git. Changing a `.gitignore` re-examines its directory, so a file it stops ignoring is added by the next sync.

Executable files, symlinks and submodules
------------------------------------------

The VFS executable flag maps to git modes: `100755` when set, `100644` otherwise. Remote modes are applied on pull; `fs.setExecutable` changes are committed like content changes.

The VFS has no symlinks or submodules. A clone or pull that meets one (or a path the VFS refuses, such as a name over 255 bytes) fails with `GitError` `Unsupported` (`'symlink'`, `'submodule'` or `'invalid-path'`) and changes nothing.

Concurrency
-----------

Keep one workspace instance per Durable Object and reuse it. Within an instance `sync`, `status`, `diff`, `prune`, `createCheckpoint`, `deleteCheckpoints`, `restore`, `discard`, `revert` and `checkInvariants` run one at a time, in call order. `isCloned`, `listVersions`, `listCheckpoints`, `readCommitInfo`, `listFilesAt`, `readBlob`, `diffCommits` and `fs` never wait. A second instance over the same storage has its own lock; a sync that loses the compare-and-swap on the branch ref fails with `GitError` `Conflict`.

Serving over HTTP
-----------------

An HTTP layer that accepts file uploads must cap request bodies at the workspace's `maxFileSize`, so an over-size upload is refused before it is buffered; the VFS's `EFBIG` is the backstop. Such a layer duplicates the 16 MiB default; pass the same value to both when changing it.

Storage
-------

Tables (schema version 2, in `ws_meta.schema_version`), beside the `git_` and `vfs_` tables:

- `ws_meta (key, value)`: `schema_version`, `branch`, and once cloned `synced_commit` (the last synced commit) and `synced_rev` (the VFS rev it describes).
- `ws_deferred (path)`: paths the last sync deferred.
- `ws_versions (seq, commit_oid, synced_at, superseded_at)`: every commit the workspace synced to (see [`listVersions()`](#listversions)). `seq` orders the rows, so two versions with the same time keep their order.
- `ws_checkpoints (seq, commit_oid, created_at)`: the [checkpoints](#checkpoints). Emptied in the transaction that moves the synced commit.

The synced state, the versions and the checkpoints live here, not in git refs, so they change in the same transaction as the VFS. Upgrading a version 1 database records its synced commit, if it has one, as the current version with `synced_at` 0. Git refs: `HEAD`, `refs/heads/<branch>` and `refs/remotes/origin/<branch>` (see [repositories and refs](../git/README.md#repositories-and-refs)).

Limits and defaults
-------------------

| Item | Value | Where |
| --- | --- | --- |
| Push attempts per sync | 5 | `MAX_PUSH_ATTEMPTS`, `workspace/sync.js` |
| Retries after 429 or 503 per sync | 3 | `MAX_RETRIES`, `git/protocol/backoff.js` |
| Waiting for retries per sync | 60000 ms | `MAX_WAIT_MS`, `git/protocol/backoff.js` |
| Retry delay without `Retry-After` | 1, 2, then 4 s, each plus up to 25% jitter | `git/protocol/backoff.js` |
| `conflicts` entries in a `'diverged'` error | One per conflicting path, no cap | `workspace/sync.js` |
| `onto` resolution equal to the last synced version | Indistinguishable from untouched; `onto`'s version is kept | `workspace/sync.js` |
| Change lines in the default message | 20 | `workspace/sync.js` |
| `gcGraceMs` | 600000 ms (10 minutes) | `createWorkspace` |
| `maxFileSize` | 16777216 bytes (16 MiB) | `createWorkspace`, the VFS default |
| Diff context | 3 lines | `workspace/unified-diff.js` |
| Diff size before "binary" | 1048576 bytes | `MAX_DIFF_BYTES`, `workspace/unified-diff.js` |
| Binary probe | NUL in the first 8000 bytes | `isBinaryContent`, `vfs/search.js` |
| Diff edit distance before fallback | 2000 | `workspace/unified-diff.js` |
| Clone depth | 1 | `cloneRepo` |
| Initial push to an empty remote | Its pack holds every committed file and is built in memory, as every push's is | `pushInitialCommit` |
| Commit time zone | `+0000` (UTC) | `workspace/sync.js` |
| Schema version | 2 | `workspace/schema.js` |
| `listFilesAt` and `diffCommits` results | No cap; the whole result is built in memory | `workspace/workspace.js` |
| `readBlob` | Holds one whole blob in memory | `workspace/workspace.js` |
| `versionRetentionMs` | 2592000000 ms (30 days), counted from when a version was replaced | `createWorkspace` |
| `maxVersions` | 500 | `createWorkspace` |
| `maxCheckpoints` | 500, oldest deleted first; never aged out | `createWorkspace` |
| Fetch of a commit by oid (`restore`, `revert`) | The commit and its whole tree at depth 1, about a clone; two requests. A revert may fetch two commits | `fetchCommit`, `git/commands/fetch.js` |
| `conflicts` entries in a `'revert-conflict'` error | One per conflicting path, no cap | `workspace/revert.js` |
| Prune cost | Every recorded version and checkpoint read once, each distinct tree at most once, even when versions share a partially stored tree | `workspace/prune.js` |
