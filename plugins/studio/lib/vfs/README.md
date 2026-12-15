VFS
===

A virtual file system on SQLite. The directory tree lives in SQLite tables; file bytes are git blobs in an `ObjectStore`, normally the git library's SQLite object store on the same database, so each file's bytes are stored once and a sync can commit them without copying. Every mutation bumps a rev, and `changesSince(rev)` reports what changed, which is how the workspace library finds local changes.

See [the library overview](../README.md) for runtime requirements and storage. Import everything from `vfs/index.js`; other modules are internal (the workspace library uses some of them).

Most applications reach the VFS as `workspace.fs` (see [workspace](../workspace/README.md)) rather than creating one.

Example
-------

```js
import { createSqliteObjectStore } from './lib/git/index.js';
import { createVirtualFileSystem } from './lib/vfs/index.js';

// Inside a Durable Object; `ctx` is its state.
const objects = createSqliteObjectStore(ctx.storage);
const vfs = createVirtualFileSystem(ctx.storage, { objects });

await vfs.mkdir('/src/bin', { recursive: true });
await vfs.writeFile('/src/a.txt', 'hello\n');
await vfs.writeFile('/src/bin/run.sh', '#!/bin/sh\n');
await vfs.setExecutable('/src/bin/run.sh', true);

const text = await vfs.readFile('/src/a.txt', { encoding: 'utf8' });   // 'hello\n'
const names = await vfs.readdir('/src');                               // [ 'a.txt', 'bin' ]
const { oid, size, isExecutable } = await vfs.stat('/src/bin/run.sh');

const { rev } = await vfs.changesSince(0);

await vfs.rename('/src/a.txt', '/src/b.txt');
await vfs.rm('/src/bin', { recursive: true });

const { removed, changed } = await vfs.changesSince(rev);
// removed: [ { path: '/src/a.txt', rev }, { path: '/src/bin', rev } ]
// changed: [ { path: '/src/b.txt', type: 'file', oid, size, rev, isExecutable: false } ]

try {
    await vfs.writeFile('/src/b.txt', 'again\n', { overwrite: false });
} catch (error) {
    if (error.name !== 'VfsError' || error.code !== 'EEXIST') {
        throw error;
    }
}
```

`createVirtualFileSystem(storage, options)`
-------------------------------------------

Creates a VFS over the storage port (a Durable Object's `ctx.storage`, or `WorkspaceStorage` on Node.js and Deno), creating or upgrading the `vfs_` tables first (see [schema upgrades](../README.md#storage-and-schema-upgrades)). The VFS keeps no cache: several instances over one storage share all state.

- `options.objects` (required): the `ObjectStore` that holds file bytes (see [store contracts](../git/README.md#store-contracts)). Use the git repo's store so a sync shares the blobs.
- `options.maxFileSize`: the largest file `writeFile` accepts, in bytes; a positive integer. Default 16777216 (16 MiB).
- `options.now`: returns milliseconds since the epoch, for `mtime`; default `Date.now()`.
- Throws `TypeError` for a bad storage or option, and `VfsError` `ENOTSUP` (`'schema-too-new'`) when newer code wrote the database.

`storage` (`SqliteStorage`, `vfs/file-system.js`) needs `sql.exec(query, ...bindings)` and `transactionSync(callback)`, as Durable Object storage provides.

Paths
-----

Every method takes absolute paths and canonicalizes them: empty and `.` segments are dropped, `..` is applied, and a trailing `/` is ignored, so `/a//./b/../c/` is `/a/c`. Names are case-sensitive and not Unicode-normalized (NFC and NFD spellings are different names), as in git trees.

A path is refused with `VfsError` `EINVAL` and one of these `data.reason` values:

| Reason | Cause |
| --- | --- |
| `'not-absolute'` | Does not start with `/` |
| `'nul'` | Contains NUL |
| `'lone-surrogate'` | Contains an unpaired UTF-16 surrogate, which SQLite would store lossily |
| `'above-root'` | `..` above the root |
| `'path-too-long'` | Canonical path over 4096 UTF-8 bytes (`MAX_PATH_BYTES`), so at most 2048 levels deep |
| `'name-too-long'` | A name over 255 UTF-8 bytes (`MAX_NAME_BYTES`) |
| `'git-directory'` | A name git treats as `.git`: any case, `git~1`, trailing dots or spaces, an NTFS stream suffix (`.git:x`), or HFS+ ignorable code points. GitHub and git's `fsck` refuse such names |

A non-string path throws `TypeError`. The other name reasons (`'empty-name'`, `'dot-name'`, `'slash'`) cannot occur through a path, since canonicalization removes such segments.

Methods
-------

Every method is async. Each mutation runs in one SQLite transaction and, when it changes something, bumps the rev once; a call that changes nothing (a `mkdir` with `recursive` of an existing directory, a rename to itself, setting the current executable flag) keeps the rev.

### `readFile(path, { encoding })`

Resolves the file's bytes as a `Uint8Array`, or a string when `encoding` is `'utf8'` (invalid UTF-8 decodes to U+FFFD). Do not mutate the returned array. Errors: `ENOENT`, `ENOTDIR` through a file, `EISDIR`, `EIO` (`'missing-blob'` or `'not-a-blob'`, with `data.oid`) when the object store lost the file's blob; `TypeError` for another `encoding`.

### `writeFile(path, data, { overwrite })`

Creates or overwrites a file. `data` is a `Uint8Array` or a string (stored as UTF-8); do not mutate it afterwards, since the object store may keep it. Does not create parent directories. An overwrite keeps the inode and the executable flag; a new file is not executable.

- `overwrite`: default `true`. With `false`, an existing file rejects with `EEXIST`, checked in the same transaction as the write.
- Errors: `EFBIG` over `maxFileSize` (`data.size`, `data.maxFileSize`); `EISDIR` for the root or a directory; `ENOENT` for a missing parent; `ENOTDIR` through a file; `EEXIST` as above; `TypeError` for other data or a non-boolean `overwrite`.
- The blob is written before the transaction. If the tree changed meanwhile and the write fails, the blob stays unreferenced until an object-store prune removes it (the workspace prunes on every sync).

### `setExecutable(path, isExecutable)`

Sets a file's executable flag: git mode `100755` when true, `100644` when false. Bytes, size and `mtime` stay. Errors: `ENOENT`, `ENOTDIR`, `EISDIR` for a directory or the root; `TypeError` for a non-boolean flag.

### `mkdir(path, { recursive })`

Creates a directory.

- Without `recursive`: `EEXIST` when the path exists (the root included), `ENOENT` for a missing parent, `ENOTDIR` through a file.
- With `recursive`: creates missing ancestors and does nothing for an existing directory; `EEXIST` when the path is a file, `ENOTDIR` when an ancestor is.

### `readdir(path, { withFileTypes })`

Resolves entry names sorted by their UTF-8 bytes, or with `withFileTypes` `VfsDirent` objects `{ name, type }` (`type` is `'file' | 'directory'`). Errors: `ENOENT`, `ENOTDIR`.

### `stat(path)`

Resolves a `VfsStat` (`vfs/file-system.js`):

| Field | Meaning |
| --- | --- |
| `type` | `'file' \| 'directory'` |
| `inode` | Stable across overwrites and renames |
| `size` | Bytes for a file; 0 for a directory |
| `mtime` | Milliseconds since the epoch. A directory's changes when an entry is added, removed or moved |
| `rev` | The rev that last created, rewrote or moved the node (not a child added below a directory) |
| `oid` | The file's git blob oid; `null` for a directory |
| `isExecutable` | True for a `100755` file; false for a directory |

Errors: `ENOENT`, `ENOTDIR`.

### `rm(path, { recursive })`

Removes a file or an empty directory, or with `recursive` a whole subtree, and records one tombstone for `path`. Errors: `EINVAL` (`'root'`) for the root, `ENOENT`, `ENOTDIR` through a file, `ENOTEMPTY` for a non-empty directory without `recursive`.

### `rename(from, to)`

Moves a file or directory, keeping its inode, and records a tombstone for `from`. Only the moved node's rev changes, not its descendants'. A file replaces a file; a directory replaces an empty directory. Does not create the destination's parents. Renaming a path to itself does nothing.

Errors carry `path` (`from`) and `dest` (`to`): `EINVAL` (`'root'` when either is the root, `'into-self'` when `to` is inside `from`); `ENOENT` for a missing source or destination parent; `ENOTDIR` through a file or for a directory over a file; `EISDIR` for a file over a directory; `ENOTEMPTY` over a non-empty directory.

### `changesSince(rev)`

Resolves a `VfsChanges` (`vfs/file-system.js`) describing everything after `rev`:

- `rev`: the current rev.
- `removed`: `{ path, rev }[]`, ordered by rev. One per `rm` and one per renamed source: paths that stopped existing, with everything below them.
- `changed`: `{ path, type, oid, size, rev, isExecutable }[]`, ordered by rev then inode. Nodes created, rewritten or moved, at their current paths.

To bring a copy of the files at `rev` up to date: remove every `removed` path and everything below it, then set every `changed` file, and every file now below a `changed` directory (a changed directory was created or moved), to its current oid.

Tombstones are pruned by the workspace at its synced rev, so the report is complete only for `rev` at or above the last pruned rev. Throws `TypeError` unless `rev` is a non-negative integer.

### `glob(pattern, { maxResults })`

Resolves `{ paths, truncated }` (`GlobResult`, `vfs/search.js`): the files whose path, relative to the root, matches `pattern` over the whole path. `paths` are canonical (with the leading `/`) and sorted by their UTF-8 bytes. It returns files only, never directories, and reads no blob; the listing is one synchronous read, so the result describes one rev. At most `maxResults` paths (a positive integer, default 1,000) are returned; `truncated` is true when more matched. It searches the working files only: no history, and no `.gitignore` filtering.

The syntax is Git-style, shared with `.gitignore` (`vfs/glob.js`):

- `*` matches any run of characters but `/`, `?` matches one character but `/`, and `[...]` (ranges, `!` or `^` negation) matches one character but `/`. So `*.js` matches top-level files only.
- `**` matches any number of directories as a leading `**/`, a trailing `/**`, or a `/**/` between slashes: `**/*.js` matches at any depth, `src/**` everything below `src`, and `a/**/b` both `a/b` and `a/x/y/b`. Any other `**` acts as `*`.
- `\` escapes the next character. A leading `/` is ignored, since every pattern is anchored at the root.
- Patterns work on code points (a character outside the BMP is one `?`) and are case-sensitive. There is no brace expansion (`{a,b}` is literal) and there are no POSIX classes.

Globs are not compiled to regular expressions. `compileGlob` builds a small automaton whose matcher walks each path once, tracking every pattern position it could be at, so it never backtracks: one test takes time bounded by the pattern's length times the path's, however many wildcards the pattern has. The `.gitignore` matcher and grep's `glob` option use the same compiler.

Rejects with `TypeError` for a non-string pattern or a bad `maxResults`, and `EINVAL` `'bad-pattern'` (`syscall` `'glob'`, `path` `'/'`, `data.pattern` the caller's string) for an empty pattern (`'/'` alone counts as empty), one over 4,096 UTF-16 code units, an unterminated `[`, or a trailing lone `\`.

### `grep(pattern, options)`

Resolves `{ matches, truncated, truncatedBy }` (`GrepResult`, `vfs/search.js`): the lines that match `pattern` in the files at or below `path`. Like `glob`, it searches the working files only, with no history and no `.gitignore` filtering, and takes no lock.

`pattern` is a JavaScript `RegExp` source, compiled with the `u` flag (so `.` and classes work on code points), plus `i` with `ignoreCase`. With `fixedStrings` it is a literal: its regex syntax characters are escaped first, so case-folding works the same in both modes. Each line is tested on its own, without the `g` flag.

| Option | Default | Meaning |
| --- | --- | --- |
| `path` | `'/'` | A directory to search below, or one file |
| `glob` | none | Only files whose root-relative path matches this glob (`glob`'s syntax) |
| `ignoreCase` | `false` | Case-insensitive matching |
| `fixedStrings` | `false` | Treat `pattern` as a literal |
| `maxMatches` | 200 | Stop at this many matching lines |
| `maxBytes` | 33554432 (32 MiB) | Stop before reading more than this many bytes in total |
| `maxFileBytes` | 1048576 (1 MiB) | Skip a larger file without reading it |

How it works:

1. Lists the files at or below `path` in one synchronous read (so the listing describes one rev), in the UTF-8 byte order of their paths, and keeps those `glob` matches.
2. For each file in order: a file over `maxFileBytes` is skipped by its listed size, without reading its blob. If reading it would take the total over `maxBytes`, the search stops with `truncatedBy: 'max-bytes'`.
3. Reads the blob. A blob that is gone (the file changed after the listing) is skipped. A binary file, with a NUL in its first 8,000 bytes (git's rule), is skipped; its size still counts toward `maxBytes`, since it was read.
4. Decodes the text as UTF-8 (invalid bytes become U+FFFD), splits it on `\n`, drops a trailing `\r` from each line, and tests every line. A match past `maxMatches` stops the search with `truncatedBy: 'max-matches'` and is dropped; exactly `maxMatches` matches with nothing after them is not truncated.

Each match is `{ path, line, text, isTextTruncated }`: the canonical path, the line number from 1, and the line's first 500 UTF-16 code units, never cut inside a surrogate pair. The whole line is always searched; only `text` is cut, and `isTextTruncated` says so. `truncatedBy` is `null`, `'max-matches'` or `'max-bytes'`, and `truncated` is `truncatedBy !== null`. Skipped files are not reported.

The caps bound the files and bytes grep reads, not regex backtracking: a pathological `pattern` on one long line can still use CPU until the Durable Object's limit ends the request. The `glob` option has no backtracking cost (see `glob` above). Patterns over 4,096 code units are refused.

Rejects with `TypeError` for a non-string pattern, `path` or `glob`, a non-boolean flag, or a cap that isn't a positive integer; `EINVAL` for a bad `path`; `EINVAL` `'bad-pattern'` (`syscall` `'grep'`, `path` the canonical `path`, `data.pattern`) for an empty or overlong pattern, an invalid regex (the `SyntaxError` is the `cause`), or a bad `glob`; and `ENOENT` or `ENOTDIR` for a missing `path`.

Revs
----

The rev is a counter in `vfs_meta`, starting at 0. A mutation that changes something takes the next rev and stamps it on each node it creates, rewrites or moves; tombstones in `vfs_changes` carry the rev of the `rm` or `rename` that made them. A node's `rev` never changes because of its children, so adding a file does not report its directory as changed.

Executable files
----------------

The VFS stores one executable flag per file, mapped to git's `100755` (true) and `100644` (false). `writeFile` keeps it on overwrite, `rename` keeps it, and `setExecutable` changes it. Directories are never executable. Symlinks do not exist in the VFS.

`checkVfsInvariants(storage, options)`
--------------------------------------

Checks the `vfs_` tables and the blobs they reference, for tests and diagnostics. `options.objects` is the `ObjectStore` holding the blobs. Resolves one description per violation, or `[]` when sound. Throws `TypeError` for a bad storage or store; a violation is reported, never thrown.

It checks that `vfs_meta` holds the current schema version and a rev of at least 0; the root (inode 1) is a directory and nobody's child; every other node is exactly one entry's child and reachable from the root once; every entry's parent is a directory and its name valid; a file's `oid` names a stored blob of exactly `size` bytes; a directory has no `oid` and size 0; no rev is above the current rev; and every tombstone path is canonical and not the root.

Errors
------

Failures caused by paths or stored state throw `VfsError` (`vfs/errors.js`): `name` `'VfsError'`, a string `code`, `syscall` (the method, or `'open'` for schema errors), `path` (canonical when canonicalization succeeded), `dest` (for `rename`), a plain-object `data`, and `cause` when it wraps another error. The message is `<code>: <description>, <syscall> '<path>'`, plus ` -> '<dest>'` for a rename. Branch on `code` and `data.reason`, not on the message or `instanceof`.

| `code` | Meaning | `data` |
| --- | --- | --- |
| `ENOENT` | A path or one of its parents is missing | none |
| `EEXIST` | The path already exists | none |
| `ENOTDIR` | A non-final segment, or a directory operation's target, is a file | none |
| `EISDIR` | A file operation's target is a directory | none |
| `ENOTEMPTY` | The directory has entries | none |
| `EINVAL` | A bad path, an impossible move, or a bad search pattern | `reason`: `'not-absolute'`, `'nul'`, `'lone-surrogate'`, `'above-root'`, `'path-too-long'`, `'empty-name'`, `'dot-name'`, `'slash'`, `'name-too-long'`, `'git-directory'`, `'root'`, `'into-self'`, or `'bad-pattern'` (with `pattern`) |
| `EFBIG` | A write over `maxFileSize` | `size`, `maxFileSize` |
| `EIO` | A file's blob is missing or not a blob | `reason` `'missing-blob'` or `'not-a-blob'`, `oid` |
| `ENOTSUP` | The database schema is newer than the code | `reason` `'schema-too-new'`, `found`, `supported` |

Programmer errors (a non-string path, bad data, a bad option) throw `TypeError`.

Storage
-------

Tables (schema version 2, in `vfs_meta.schema_version`):

- `vfs_meta (key, value)`: `schema_version` and the `rev` counter.
- `vfs_nodes (inode, type, oid, size, mtime, rev, executable)`: one row per file or directory; the root is inode 1. Indexed by `rev` and `oid`.
- `vfs_dirents (parent, name, child)`: one row per directory entry.
- `vfs_changes (id, rev, path)`: tombstones for removed and renamed-away paths.

File bytes are not in these tables: `vfs_nodes.oid` names a blob in the object store. With the git SQLite object store they live in `git_objects`, shared with the repo. The VFS never deletes blobs; an object-store prune must keep every blob a node references (the workspace's prune does).

Limits and defaults
-------------------

| Item | Value | Where |
| --- | --- | --- |
| `maxFileSize` | 16777216 bytes (16 MiB) default | `createVirtualFileSystem` |
| Name length | 255 UTF-8 bytes | `MAX_NAME_BYTES`, `vfs/paths.js` |
| Path length | 4096 UTF-8 bytes | `MAX_PATH_BYTES`, `vfs/paths.js` |
| Tree depth | 2048 names (a 4096-byte path) | `vfs/tree.js` |
| `glob` results | 1000 paths default (`maxResults`) | `DEFAULT_GLOB_MAX_RESULTS`, `vfs/search.js` |
| Search pattern length | 4096 UTF-16 code units | `MAX_PATTERN_LENGTH`, `vfs/search.js` |
| Binary probe | A NUL in the first 8000 bytes | `isBinaryContent`, `vfs/search.js` |
| `grep` matches | 200 lines default (`maxMatches`) | `DEFAULT_GREP_MAX_MATCHES`, `vfs/search.js` |
| `grep` bytes read | 33554432 (32 MiB) default (`maxBytes`) | `DEFAULT_GREP_MAX_BYTES`, `vfs/search.js` |
| `grep` file size | 1048576 (1 MiB) default (`maxFileBytes`); larger files are skipped | `DEFAULT_GREP_MAX_FILE_BYTES`, `vfs/search.js` |
| `grep` match text | 500 UTF-16 code units | `GREP_MAX_TEXT_LENGTH`, `vfs/search.js` |
| Root inode | 1 | `vfs/schema.js` |
| Schema version | 2 | `vfs/schema.js` |
