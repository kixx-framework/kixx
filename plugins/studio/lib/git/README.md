git
===

A dependency-free git client core over smart HTTP (protocol v1). It shallow-clones one branch at depth 1, fetches new remote tips or one commit by oid, builds commits from path edits without an index or working tree, and pushes them back. A push the remote refuses throws a typed error, so a caller can fetch, rebuild its edits on the new tip and push again.

Storage is pluggable: every command takes a `repo` of an object store and a ref store. In-memory and SQLite stores are included; the SQLite stores take the storage port described in [the library overview](../README.md).

See [the library overview](../README.md) for runtime requirements and storage. Import everything from `git/index.js`; other modules are internal.

Examples
--------

Clone, commit and push with in-memory stores:

```js
import {
    cloneRepo,
    commitEdits,
    createMemoryObjectStore,
    createMemoryRefStore,
    pushBranch,
} from './lib/git/index.js';

const url = 'https://example.com/owner/repo.git';
const headers = { authorization: `Basic ${ btoa(`x-access-token:${ token }`) }` };

const repo = { objects: createMemoryObjectStore(), refs: createMemoryRefStore() };
const { branch, oid } = await cloneRepo(repo, { url, headers });

await commitEdits(repo, {
    branch,
    author: { name: 'Agent', email: 'agent@example.com' },
    message: 'Edit files',
    edits: [
        { path: 'a.txt', content: 'hello\n' },
        { path: 'bin/run.sh', content: '#!/bin/sh\n', mode: '100755' },
        { path: 'old', isDelete: true },
    ],
});

await pushBranch(repo, { url, headers, branch });
```

Recover from a remote that moved, then push again:

```js
import { diffTrees, fetchBranch, readCommit, writeCommit, writeTreeWithEdits } from './lib/git/index.js';

try {
    await pushBranch(repo, { url, branch: 'main' });
} catch (error) {
    if (error.name !== 'GitError' || error.code !== 'PushRejected' || error.data.reason !== 'remote-moved') {
        throw error;
    }

    const localOid = await repo.refs.read('refs/heads/main');
    const { oldOid: baseOid, newOid: remoteOid } = await fetchBranch(repo, { url, branch: 'main' });

    // Replay the local changes (base -> local) onto the new remote tip.
    const base = await readCommit(repo.objects, baseOid);
    const local = await readCommit(repo.objects, localOid);
    const remote = await readCommit(repo.objects, remoteOid);
    const edits = (await diffTrees(repo.objects, base.tree, local.tree)).map((change) => (
        change.status === 'deleted'
            ? { path: change.path, isDelete: true }
            : { path: change.path, oid: change.newOid, mode: change.newMode }
    ));

    const tree = await writeTreeWithEdits(repo.objects, remote.tree, edits);
    const replayed = await writeCommit(repo.objects, {
        tree,
        parents: [ remoteOid ],
        author: local.author,
        message: local.message,
    });

    await repo.refs.update('refs/heads/main', replayed, localOid);
    await pushBranch(repo, { url, branch: 'main' });
}
```

Durable Object SQLite stores, with a prune that keeps only the branch tips:

```js
import {
    cloneRepo,
    collectLiveObjects,
    createSqliteObjectStore,
    createSqliteRefStore,
    pruneShallowRecord,
    pruneSqliteObjects,
    resolveRef,
} from './lib/git/index.js';

// Inside a Durable Object; `ctx` is its state.
const repo = {
    objects: createSqliteObjectStore(ctx.storage),
    refs: createSqliteRefStore(ctx.storage),
};

if (await resolveRef(repo.refs, 'HEAD') === null) {
    await cloneRepo(repo, { url, branch: 'main' });
}

const tips = [
    await resolveRef(repo.refs, 'refs/heads/main'),
    await resolveRef(repo.refs, 'refs/remotes/origin/main'),
];
const live = await collectLiveObjects(repo.objects, tips);

await pruneSqliteObjects(ctx.storage, {
    isLive: (oid) => live.has(oid),
    olderThan: Date.now() - 10 * 60 * 1000,
});
await pruneShallowRecord(repo, tips);
```

Repositories and refs
---------------------

A command's `repo` is a plain object `{ objects, refs }` (`Repo`). The ref store holds:

| Name | Value |
| --- | --- |
| `HEAD` | `ref: refs/heads/<branch>` after a clone |
| `refs/heads/<branch>` | The local branch tip; `commitEdits` advances it |
| `refs/remotes/origin/<branch>` | The remote tip as of the last clone, fetch or push. The remote is always named `origin`; there is no config file |
| `shallow/<oid>` | The shallow record: commits whose parents are not stored. Not refs, so list refs with the `refs/` prefix |

Every ref write is a compare-and-swap. A lost race is a `GitError` `Conflict` in the commands, and `false` from the store's own `update` and `delete`.

Network
-------

`cloneRepo`, `fetchBranch`, `fetchCommit`, `pushBranch` and `pushInitialCommit` take:

| Option | Meaning |
| --- | --- |
| `url` | Repository URL; trailing slashes are ignored. Requests go to `<url>/info/refs?service=...` and `<url>/git-upload-pack` or `<url>/git-receive-pack` |
| `headers` | Optional `HeadersInit`, sent unchanged with every request (for example `Authorization`). Never copied into errors or results |
| `fetch` | Optional; defaults to `globalThis.fetch` |

Every request sends `User-Agent: git/lean-git-core`. Only smart HTTP protocol v1 with SHA-1 objects is spoken. Fetch requires the `side-band-64k` and `shallow` capabilities, and requests `ofs-delta` when advertised; push requires `report-status` and `side-band-64k`. A dumb HTTP server is refused. An `HttpError` message includes the request URL and up to 200 bytes of the response body. The commands never retry: a 429 or 503 is an `HttpError` with `retryAfterSeconds` from `Retry-After`. The workspace wraps `fetch` with `git/protocol/backoff.js` to retry those (see the workspace README).

Commands
--------

### `cloneRepo(repo, options)`

Clones one branch at depth 1 into empty stores. Refs and the shallow record are written only after the pack is verified and the tip's whole tree is present.

- `options`: `url`, `branch` (optional; defaults to the remote's `HEAD` branch), `headers`, `fetch`.
- Resolves `{ branch, oid, objectCount }`. Afterwards `HEAD` is `ref: refs/heads/<branch>` and both branch refs point at the tip.
- Errors: `AlreadyExists` when the ref store has `HEAD` or any `refs/` entry; `NotFound` with `'empty-repository'`, `'branch-not-found'` or `'no-default-branch'` (no `branch` given and the remote's `HEAD` is not advertised as a branch: pass `branch`); `ProtocolError` `'incomplete-pack'`; `Conflict` when another writer created the refs first; any network error.

### `fetchBranch(repo, options)`

Fetches the remote tip into the object store and advances `refs/remotes/origin/<branch>`. Never touches `refs/heads/<branch>` or `HEAD`. When the remote is unchanged, only the discovery request is made.

- `options`: `url`, `branch`, `depth` (default `1`; a positive integer, or `null` to send every object new since the old remote tip, which after a force-push can be the whole history), `headers`, `fetch`.
- Resolves `{ oldOid, newOid, objectCount, isUpToDate }`.
- Errors: `NotFound` when the remote-tracking ref (clone first) or the remote branch (`'branch-not-found'`) is missing; `InvalidArgument` for a bad depth or branch; `ProtocolError` `'incomplete-pack'`; `Conflict` when the remote-tracking ref moved meanwhile; any network error.

### `fetchCommit(repo, options)`

Leaves one commit and its whole tree in the object store, downloading them at depth 1 when any of it is missing. Writes no ref but the shallow record, so it works in a repository with any refs or none. When the commit and its tree are already stored, no request is made.

- `options`: `url`, `oid` (40 lowercase hex characters), `headers`, `fetch`.
- Resolves `{ oid, objectCount, isFetched }`; `isFetched` is `false` (and `objectCount` 0) when nothing was downloaded.
- Sends no `have` lines: at depth 1 the server sends the commit's whole tree either way, so a download costs about as much as a clone. Each `shallow` the server sends is added to the shallow record (the fetched commit becomes a boundary, a root commit included, as after `cloneRepo`) and each `unshallow` removed; later incremental fetches and pushes stay correct.
- A server serves only commits some ref reaches. The command does not require `allow-reachable-sha1-in-want` in the advertisement: `git-http-backend` serves reachable commits without advertising it, and github.com advertises it.
- Errors: `InvalidArgument` (`oid`) for a malformed oid; `ParseError` `'type-mismatch'` when a stored object with that oid is not a commit; `NotFound` `'commit-unavailable'` (`oid`, `url`, `message`) when the remote has no refs or refuses the request with a remote error, such as `ERR upload-pack: not our ref` for an unknown oid or a commit no ref reaches (the `ProtocolError` `'remote-error'` is the `cause`), with nothing recorded; `ProtocolError` `'incomplete-pack'`; any other network error.

### `pushBranch(repo, options)`

Pushes `refs/heads/<branch>`, expecting the remote branch to still equal `refs/remotes/origin/<branch>`, and on success advances the remote-tracking ref. The local branch must descend from the remote-tracking ref through a linear first-parent chain; objects are chosen by tree diff per commit and sent as an undeltified pack. Nothing is uploaded when the remote has moved.

- `options`: `url`, `branch`, `headers`, `fetch`.
- Resolves `{ ref, oldOid, newOid, objectCount, isUpToDate }`.
- Errors: `PushRejected` with `'remote-moved'` (`data.expected`, `data.actual`; fetch, rebuild and push again), `'non-fast-forward'`, `'unpack-failed'` or `'rejected'` (a hook, a protected branch or a race; `data.message`, `data.remoteMessage`); `Unsupported` `'non-linear-push'` (a merge commit) or `'missing-capability'`; `NotFound` or `InvalidRef` for the local refs; `Conflict` when the remote-tracking ref moved locally meanwhile; any network error.

### `pushInitialCommit(repo, options)`

Pushes `refs/heads/<branch>`, a root commit, to a remote with no refs at all (a new, empty repository), creating the branch with an all-zero old oid. On success creates `refs/remotes/origin/<branch>`. The pack holds the commit, its root tree (the empty tree included), and every tree and blob below it. Build the commit with `writeTreeWithEdits(objects, null, edits)` and `writeCommit` with `parents: []`, and set the branch ref yourself.

- `options`: `url`, `branch`, `headers`, `fetch`.
- Resolves `{ ref, newOid, objectCount }`.
- Errors: `PushRejected` with `'remote-not-empty'` (`data.url`, `data.ref`, `data.actual`: the advertised oid of the branch, or `null`) when the remote advertises any ref, detected before anything is uploaded; `'unpack-failed'` or `'rejected'` (a hook, or another writer created the branch after discovery); `InvalidArgument` `'invalid-parents'` (`data.oid`) when the commit has a parent; `Unsupported` `'missing-capability'`; `NotFound` or `InvalidRef` for the local branch; `Conflict` when the remote-tracking ref was created locally meanwhile; any network error.

### `commitEdits(repo, options)`

Commits path edits on the tip of a local branch and advances the branch with a compare-and-swap. Root commits are not supported (clone first).

- `options`: `branch`, `edits` (an array of edits, below), `author` (`IdentityInput`), `committer` (default: the author), `message`.
- Resolves `{ commitOid, treeOid, parentOid }`.
- Errors: `NotFound` when the branch is missing; `InvalidRef` when it is not a direct oid; `Conflict` when it moved during the commit; any `writeTreeWithEdits` or `writeCommit` error.

Low-level
---------

### `writeTreeWithEdits(objects, baseTreeOid, edits)`

Applies edits to a tree and resolves the new root tree oid. `baseTreeOid` is a tree oid, or `null` / `EMPTY_TREE_OID` for none.

Edits apply in order; a later edit to the same path wins. A write creates missing directories and sets its `mode` whatever the replaced entry had, so an executable must be written with `'100755'` again to stay executable. Deleting a missing path does nothing; deleting a directory removes its subtree. Directories left empty are removed. Only trees on changed paths are rewritten.

Edits (defined in `git/object/commit-builder.js`):

| Type | Shape |
| --- | --- |
| `WriteEdit` | `{ path, content, mode }`: `content` is a `Uint8Array` or a string (UTF-8) |
| `OidEdit` | `{ path, oid, mode }`: an existing blob, not read or re-hashed |
| `DeleteEdit` | `{ path, isDelete: true }`: a file or directory |

`path` is `/`-separated with no leading or trailing `/` (`src/a.txt`). `mode` is `'100644'` (default) or `'100755'`.

Errors: `InvalidArgument` with `data.reason` `'invalid-path'` (an empty segment, `.`, `..`, NUL, a leading or trailing `/`, or a name git treats as `.git`, including case variants, the NTFS `git~1` and trailing-dot forms and HFS+ ignorable code points), `'invalid-mode'`, `'invalid-oid'`, `'invalid-edit'` (not exactly one of `content`, `oid` or `isDelete`), `'path-conflict'` (a write below a file, or a file over a directory) or `'gitlink-path'` (a path through a submodule); `NotFound` (`data.oid`) for a missing tree or `OidEdit` blob.

### `writeCommit(objects, options)`

Writes a commit and resolves its oid.

- `options`: `tree`, `parents` (default `[]`), `author` (`IdentityInput`), `committer` (default: the author), `message` (a trailing newline is added when missing, as `git commit-tree -m` does).
- Errors: `InvalidArgument` with `'invalid-oid'`, `'invalid-parents'`, `'invalid-identity'` or `'invalid-message'`.

`IdentityInput` (`git/object/commit-builder.js`): `{ name, email, timestamp, timezone }`. `name` and `email` must not contain `<`, `>` or a newline; `timestamp` is seconds since the epoch (default: now); `timezone` is `+hhmm` or `-hhmm` (default `'+0000'`).

### `diffTrees(objects, oldTreeOid, newTreeOid)`

Lists leaf changes between two trees, like `git diff-tree -r`, in git's order. Either oid may be `null` or `EMPTY_TREE_OID`. Only subtrees whose oids differ are read. A path that changes between a file and a directory is a deleted file plus added entries (or the reverse); a mode-only change is `modified`.

Resolves `TreeChange[]` (`git/object/tree-diff.js`): `{ path, status, oldOid, newOid, oldMode, newMode }`, where `status` is `'added' | 'modified' | 'deleted'` and the old or new fields are `null` for an added or deleted path.

### `readCommit(objects, oid)`

Resolves a `Commit` (`git/object/commit.js`): `{ tree, parents, author, committer, message }`. `author` and `committer` are `Identity` objects `{ name, email, timestamp, timezone }`, with `timezone` kept as stored (`-0000` survives). `message` is everything after the header, verbatim. Errors: `NotFound`; `ParseError` `'type-mismatch'` or `'invalid-commit'`.

### `readTree(objects, oid)`

Resolves `TreeEntry[]` (`git/object/tree.js`): `{ mode, name, oid }` in stored order. `null` and `EMPTY_TREE_OID` resolve `[]` without a read. Errors: `NotFound`; `ParseError` `'type-mismatch'` or `'invalid-tree'`; `Unsupported` `'non-utf8-name'`.

### `resolveRef(refs, name)`

Resolves a ref name (`HEAD`, `refs/heads/main`) to an oid, following `ref: <name>` values; `null` when any ref on the way is missing. Errors: `InvalidRef` for a malformed value or more than 5 levels of symbolic refs.

Prune
-----

A clone or fetch only adds objects. To reclaim space, decide which commits to keep, collect their objects, delete the rest, and rewrite the shallow record.

### `collectLiveObjects(objects, commitOids)`

Resolves a `Set` of the given commits plus every tree and blob of their trees. Parents and submodule targets are not followed. Errors: `NotFound` (`data.oid`); `ParseError`.

### `pruneSqliteObjects(storage, options)`

Deletes, in one transaction, every SQLite-stored object last written before `options.olderThan` (milliseconds since the epoch) for which `options.isLive(oid)` returns false. `isLive` is called synchronously inside the transaction; a throw rolls everything back. Keep `olderThan` a grace period behind now, so an object written moments ago and not yet referenced survives. Resolves `{ deletedObjects, deletedChunks }`. Throws `TypeError` for a bad option.

### `pruneShallowRecord(repo, keptCommits, options)`

Sets the shallow record to the kept commits whose parents are not all kept. New entries are added before old ones are removed, so an interrupted call leaves a valid superset. Resolves `{ added, removed }` (sorted oids).

- `options.parents`: a `Map` from kept commit oid to its parent oids, for commits the caller already read; those are not read again.
- Errors: `NotFound` for a missing kept commit; `TypeError` when `options.parents` is not a `Map`.

Stores
------

### `createMemoryObjectStore()` and `createMemoryRefStore()`

Empty in-memory stores. Bytes are kept and returned without copying. They run anywhere, including Node.js 24.

### `createSqliteObjectStore(storage, options)`

An `ObjectStore` on SQLite. `storage` is the storage port: a Durable Object's `ctx.storage`, or `WorkspaceStorage` on Node.js and Deno. Objects are stored inflated, split into rows of at most `chunkSize` bytes under the 2 MB row limit. A write is one transaction and stamps the object's `touched_at` with `now()`, even when the object was already stored; `pruneSqliteObjects` uses it as the grace period. Reads return new arrays.

- `options.chunkSize`: default and maximum 1048576 (1 MiB); at least 1.
- `options.now`: milliseconds since the epoch; default `Date.now`.
- Creates or upgrades the `git_` tables on creation (see [schema upgrades](../README.md#storage-and-schema-upgrades)).
- Errors: `TypeError` for a bad storage or option, or non-`Uint8Array` data; `GitError` `Unsupported` `'schema-too-new'`; `read` rejects with `ParseError` `'stored-object-corrupt'` when the chunks disagree with the object row.

### `createSqliteRefStore(storage)`

A `RefStore` on the same database (`git_refs`). Same schema handling and errors as the object store.

### `readSqliteObjectInfo(storage, oid)`

Synchronously returns `{ type, size }` of a stored object, or `null`, without reading its content. Usable inside another `transactionSync` callback.

Tables: `git_meta` (`schema_version`), `git_objects (oid, type, size, chunk_count, data, touched_at)`, `git_object_chunks (oid, seq, data)` and `git_refs (name, value)`.

Store contracts
---------------

Another backend can replace the included stores by meeting these contracts (`git/stores/store-types.js`):

`ObjectStore`:

- `has(oid)`: resolves `true` when stored.
- `read(oid)`: resolves a `StoredObject` `{ type, data }` (`type` is `'blob' | 'tree' | 'commit' | 'tag'`; `data` is the content without the git header), or `null`.
- `write(type, data)`: stores the object and resolves its oid, as `git hash-object` computes it. Idempotent. Rejects with `GitError` `InvalidArgument` for an unknown type.
- Objects are immutable: callers must not mutate bytes passed to `write` or received from `read`. Not found is a value, never an error.

`RefStore` (values are raw: a 40-hex oid or `ref: <name>`; the store validates nothing):

- `read(name)`: resolves the value or `null`.
- `list(prefix)`: resolves `RefEntry[]` (`{ name, value }`) whose names start with `prefix`, sorted by the UTF-8 bytes of the name. Plain string prefix: pass a trailing `/`.
- `update(name, value, expected)`: sets the value only when the current value equals `expected` (`null`: must not exist). Resolves `false` when the comparison fails.
- `delete(name, expected)`: removes the entry; unconditional when `expected` is `undefined`. Resolves `false` when missing or different.
- Compare and set must be atomic with respect to every other caller of the same store. A lost race resolves `false`, never throws.

The shared conformance suites in `test/plugins/studio/lib/git/stores/` are the executable form of these contracts.

Constants
---------

- `EMPTY_TREE_OID`: `'4b825dc642cb6eb9a060e54bf8d69288fbee4904'`, the tree with no entries.
- `MODES`: tree entry modes as git stores them: `FILE` `'100644'`, `EXECUTABLE` `'100755'`, `SYMLINK` `'120000'`, `TREE` `'40000'` (never zero-padded), `GITLINK` `'160000'` (a submodule commit, never stored here). Edits write only `FILE` and `EXECUTABLE`.

Errors
------

Failures caused by input, remote data or stored state throw `GitError`: `name` `'GitError'`, a string `code`, a plain-object `data` and, when it wraps another error, `cause`. Branch on `code` and `data.reason`, not on the message or `instanceof`.

| `code` | `data.reason` (other `data`) |
| --- | --- |
| `NotFound` | `'empty-repository'` (`url`), `'branch-not-found'` (`branch`), `'no-default-branch'`, `'commit-unavailable'` (`oid`, `url`, `message`; `cause`) from `fetchCommit`; without a reason, a missing object (`oid`, maybe `path`) or ref (`ref`). The workspace adds `'not-cloned'` |
| `AlreadyExists` | none: a clone into a ref store that has refs |
| `InvalidArgument` | `'invalid-path'` (`path`), `'invalid-mode'`, `'invalid-oid'`, `'invalid-edit'`, `'path-conflict'` (`path`), `'gitlink-path'` (`path`), `'invalid-identity'`, `'invalid-message'`, `'invalid-parents'`; other bad input has no reason and carries the value (`name`, `oid`, `depth`, `type`, `service`, `url` or `length`). The workspace adds `'branch-mismatch'` (`expected`, `actual`), `'stale-onto'` (`expected`, `actual`) from `sync({ onto })`, and `'base-required'` (`oid`, `parents`) from `revert()` of a merge commit without `base` |
| `InvalidRef` | none (`name` or `ref`, `value`): a malformed value, symbolic refs nested too deeply, or a symbolic ref where an oid is needed |
| `Conflict` | none (`ref`, `expected`, `actual`): a local compare-and-swap lost a race. The workspace adds `'workspace-not-empty'`; `'diverged'` (`baseCommit`, `localCommit`, `remoteCommit`, `conflicts`) from `sync()` when a local change conflicts; `'draft-changed'` (`rev`) from `restore()`, `discard()` and `revert()` when a write landed during the call; `'draft-not-clean'` (`changes`, `deferred`) and `'revert-conflict'` (`commit`, `base`, `currentCommit`, `conflicts`, `changes`) from `revert()` |
| `PushRejected` | `'remote-moved'` (`ref`, `expected`, `actual`), `'remote-not-empty'` (`url`, `ref`, `actual`), `'non-fast-forward'` (`expected`, `actual`, `oid`), `'rejected'` and `'unpack-failed'` (`ref`, `message`, `remoteMessage`). The workspace adds `'retries-exhausted'` (`attempts`) |
| `HttpError` | none (`status`, `url`): a non-2xx response, or `status` `null` when the request failed (`cause`). A 429 or 503 adds `retryAfterSeconds`: `Retry-After` in whole seconds, rounded up, or `null` when absent or unparseable |
| `ProtocolError` | `'remote-error'` (`message`), `'bad-advertisement'`, `'bad-pkt-length'`, `'truncated-pkt'`, `'bad-sideband'` (`channel`), `'unexpected-line'`, `'bad-report-status'`, `'incomplete-pack'` (`oid`) |
| `ParseError` | Inflate: `'bad-header'`, `'preset-dictionary'`, `'invalid-block-type'`, `'stored-length-mismatch'`, `'invalid-code-lengths'`, `'invalid-symbol'`, `'distance-too-far'`, `'adler32-mismatch'`. Pack: `'bad-pack-header'`, `'truncated'`, `'pack-checksum'`, `'trailing-data'`, `'size-mismatch'`, `'invalid-entry-type'`, `'missing-delta-base'`, `'bad-delta'`. Objects: `'invalid-commit'`, `'invalid-tree'`, `'invalid-hex'`, `'type-mismatch'` (`oid`, `expected`, `actual`), `'stored-object-corrupt'` (`oid`) |
| `Unsupported` | `'dumb-http-or-wrong-service'` (`contentType`, `url`), `'object-format'` (`objectFormat`), `'missing-capability'` (`capability`), `'non-linear-push'` (`oid`), `'non-utf8-name'`, `'schema-too-new'` (`found`, `supported`). The workspace adds `'symlink'`, `'submodule'`, `'invalid-path'` (`path`, `vfsReason`) |

Programmer errors (a missing option, a wrong argument type) throw `TypeError`.

Limits and defaults
-------------------

| Item | Value | Where |
| --- | --- | --- |
| Clone depth | 1 | `cloneRepo` |
| Fetch `depth` | 1 (or `null`) | `fetchBranch` |
| Fetch by oid | depth 1, no `have` lines: the whole tree | `fetchCommit` |
| SQLite `chunkSize` | 1048576 bytes default and maximum | `createSqliteObjectStore` |
| Symbolic ref depth | 5 | `resolveRef` |
| pkt-line payload | 65516 bytes | protocol |
| `HttpError` body snippet | 200 bytes | protocol |
| Default `mode` | `'100644'` | edits |
| Default `timezone` | `'+0000'` | `IdentityInput` |
