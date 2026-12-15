cloudflare-workers-fs libraries
===============================

Three libraries for a virtual file system kept in sync with a git branch, on Cloudflare Durable Objects:

- [git](git/README.md): a dependency-free git client core. Shallow clone, fetch, commits built from path edits, and push over smart HTTP; in-memory and Durable Object SQLite stores.
- [vfs](vfs/README.md): a virtual file system on Durable Object SQLite whose file bytes are git blobs.
- [workspace](workspace/README.md): one VFS joined to one git branch. `sync()` commits, pulls and pushes, and stops on a conflict.

Most applications need only `workspace`.

This folder is vendored: it is copied, whole, from the source repository into each project that uses it. Do not edit a vendored copy; change the source repository and re-vendor.

Dependencies
------------

```
workspace ──> git/index.js, git/commands/prune.js (internal module)
          ──> vfs/index.js, vfs/tree.js, vfs/paths.js (internal modules)
vfs       ──> (nothing at runtime; JSDoc types from git/stores/store-types.js)
git       ──> (nothing)
```

`workspace` uses internal `git` and `vfs` modules, so the three libraries must come from the same commit. That is why the whole folder is copied together.

Vendoring
---------

In the source repository, with `lib/` committed:

```
node tools/vendor.js --dest <project>/vendor/cloudflare-workers-fs
```

The script copies every tracked file of `lib/` to the destination and writes a `VERSION` file:

```
Vendored copy of lib/ from cloudflare-workers-fs. Do not edit; re-vendor with tools/vendor.js from <source>.
commit: <40-hex commit oid>
committed: <ISO 8601 commit date>
```

`<source>` is the source repository's `origin` URL without credentials, or its path when it has no `origin`.

- It refuses when `lib/` has uncommitted or untracked files, so `commit:` is exact.
- To update, run it again with the same `--dest`. It replaces a destination only when that folder's `VERSION` starts with the marker line above; it refuses any other existing file or folder, so it never deletes something it did not create.
- Without the script: copy the whole folder and write a `VERSION` file in the format above by hand.

The examples in these READMEs import from `./vendor/cloudflare-workers-fs/<library>/index.js`, the conventional destination. Adjust the relative path to where your copy lives.

Runtime requirements
--------------------

- Cloudflare Workers (workerd), with the libraries used inside a Durable Object whose class is declared with `new_sqlite_classes` in the Wrangler migrations, so `ctx.storage.sql` exists. The memory stores also run in Node.js 24.
- No `nodejs_compat`. The code uses only Web-platform globals: `fetch`, `Headers`, `crypto.subtle` (SHA-1), `CompressionStream` (`deflate`), Web Streams, `TextEncoder` and `TextDecoder`. Inflate is implemented in JavaScript. The source repository's reference app runs with `no_nodejs_compat_v2` to prove it.
- No npm dependencies. ES modules with relative imports only; nothing imports outside this folder.
- Outbound `fetch` to the git remote (smart HTTP).

Storage and schema upgrades
---------------------------

All three libraries share the Durable Object's one SQLite database. Each owns tables under its own prefix and versions them separately:

| Library | Tables | Version stored in | Current version |
| --- | --- | --- | --- |
| git | `git_meta`, `git_objects`, `git_object_chunks`, `git_refs` | `git_meta.schema_version` | 2 |
| vfs | `vfs_meta`, `vfs_nodes`, `vfs_dirents`, `vfs_changes` | `vfs_meta.schema_version` | 2 |
| workspace | `ws_meta`, `ws_deferred` | `ws_meta.schema_version` | 1 |

- Migrations are append-only. They run automatically and synchronously, each library's in one transaction, when its store is created: `createSqliteObjectStore` or `createSqliteRefStore` (git), `createVirtualFileSystem` (vfs), `createWorkspace` (all three). A newer vendored copy therefore upgrades the database the first time a Durable Object constructs it.
- A database written by a newer version is refused: `GitError` `Unsupported` for git and workspace, `VfsError` `ENOTSUP` for vfs, each with `data.reason` `'schema-too-new'` and `data.found` / `data.supported`. So rolling a vendored copy back after a newer one has opened the storage fails; roll forward instead.
- Keep your own tables off the `git_`, `vfs_` and `ws_` prefixes.

Operating rules
---------------

- One workspace per Durable Object, and one branch per storage. `createWorkspace` refuses storage recorded for another branch.
- Match errors by `error.name` (`'GitError'`, `'VfsError'`), `error.code` and `error.data.reason`, never with `instanceof`: two copies of the libraries (for example two bundles) have distinct classes. Programmer errors, such as a missing option, are `TypeError`.
- Do not change the tables directly.

Not included
------------

The HTTP API (`worker/http/`), the reference Worker (`worker/`) and every test (`test/`) live in the source repository. Its reference app shows how to wire a workspace into a Durable Object and serve it over HTTP.
