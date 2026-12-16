Studio library
==============

The platform-neutral code of the studio plugin: the workspace engine, which keeps a virtual file system in sync with a git branch, and the small modules that connect it to Kixx.

The engine is three libraries:

- [git](git/README.md): a dependency-free git client core. Shallow clone, fetch, fetching one commit by oid, commits built from path edits, and push over smart HTTP, including a branch's first commit on an empty remote; in-memory and SQLite stores; a `fetch` wrapper that backs off on HTTP 429 and 503.
- [vfs](vfs/README.md): a virtual file system on SQLite whose file bytes are git blobs, with capped `glob` and `grep` over its files.
- [workspace](workspace/README.md): one VFS joined to one git branch. `sync()` commits, pulls and pushes, and stops on a conflict. The first sync clones, or pushes the draft as the first commit of an empty remote. A sync retries HTTP 429 and 503 within a fixed budget. The workspace records every commit it syncs to and keeps the recent ones readable, stores checkpoints of the draft that are never pushed, restores the draft to any commit or discards it, and writes the reversal of an earlier commit into the draft.

Most callers need only `workspace`.

Beside them:

- `workspace-storage-interface.js`: the storage port, JSDoc only. See "Storage" below.
- `engine-errors.js`: `toKixxError(error)` converts a `GitError` or `VfsError` to the matching Kixx error, with the engine error as its `cause`, and returns anything else unchanged. The table of classes is in the module. A `ServiceUnavailableError` (from `HttpError` 429 or 503) carries the engine's `retryAfterSeconds`. Convert at the edge, where a caller hands an error to Kixx; inside the engine, errors stay engine errors.
- `commit-code-fingerprint.js`: `computeCommitCodeFingerprint({ objects, commitOid, contentRoots })` reads a commit's tree from an object store and returns its code fingerprint, the same value `kixx-dev` computes from `git ls-tree`.

Dependencies
------------

```
workspace ──> git/index.js, git/commands/prune.js, git/protocol/backoff.js (internal modules)
          ──> vfs/index.js, vfs/tree.js, vfs/paths.js, vfs/glob.js, vfs/search.js (internal modules)
vfs       ──> (nothing at runtime; JSDoc types from git/stores/store-types.js)
git       ──> (nothing)
```

`workspace` uses internal `git` and `vfs` modules, so the three change together. The engine imports nothing outside `git/`, `vfs/` and `workspace/`: no core, no other plugin module, no `node:*` or `cloudflare:*` module, no package. The modules beside it may import core by relative path; no engine file imports them.

The engine keeps the factory-function style it was written in and is not restyled. New modules beside it follow the code style guide (`docs/code-style-guide.md` at the repository root).

The examples in these READMEs import as a module in `plugins/studio/` would, from `./lib/<library>/index.js`. Adjust the relative path to where your module lives.

Runtime requirements
--------------------

- Node.js 24, Deno, or Cloudflare Workers. On Cloudflare the engine runs inside a Durable Object whose class is declared with `new_sqlite_classes`, so `ctx.storage.sql` exists. The memory stores need no storage at all.
- Web-platform globals only: `fetch`, `Headers`, `crypto.subtle` (SHA-1), `CompressionStream` (`deflate`), Web Streams, `TextEncoder` and `TextDecoder`. Inflate is implemented in JavaScript. No `nodejs_compat`.
- Outbound `fetch` to the git remote (smart HTTP).

Storage and schema upgrades
---------------------------

The engine takes one `storage` object with two members: `sql.exec(query, ...bindings)` and `transactionSync(callback)`. `workspace-storage-interface.js` documents that port: what a cursor returns, which bindings are allowed, the limits, and what `exec` refuses.

- On Cloudflare the port is a SQLite Durable Object's own `ctx.storage`, passed to the engine as it is. No adapter wraps it.
- On Node.js and Deno it is `WorkspaceStorage` (`plugins/studio/adapters/node/lib/workspace-storage.js`), over a `node:sqlite` file. It keeps the same rules as the fake Durable Object storage the unit tests use, including the 2,000,000-byte limit on one statement's bindings, so code that passes on Node.js passes on Cloudflare.
- One conformance suite, `test/fakes/durable-object-storage-conformance.js`, runs against the fake and the Node.js adapter.

All three libraries share the one SQLite database. Each owns tables under its own prefix and versions them separately:

| Library | Tables | Version stored in | Current version |
| --- | --- | --- | --- |
| git | `git_meta`, `git_objects`, `git_object_chunks`, `git_refs` | `git_meta.schema_version` | 2 |
| vfs | `vfs_meta`, `vfs_nodes`, `vfs_dirents`, `vfs_changes` | `vfs_meta.schema_version` | 2 |
| workspace | `ws_meta`, `ws_deferred`, `ws_versions`, `ws_checkpoints` | `ws_meta.schema_version` | 2 |

- Migrations are append-only. They run automatically and synchronously, each library's in one transaction, when its store is created: `createSqliteObjectStore` or `createSqliteRefStore` (git), `createVirtualFileSystem` (vfs), `createWorkspace` (all three). A newer engine therefore upgrades the database the first time it opens it.
- A database written by a newer version is refused: `GitError` `Unsupported` for git and workspace, `VfsError` `ENOTSUP` for vfs, each with `data.reason` `'schema-too-new'` and `data.found` / `data.supported`. So rolling the engine back after a newer one has opened the storage fails; roll forward instead.
- Keep other tables off the `git_`, `vfs_` and `ws_` prefixes.

Operating rules
---------------

- One workspace instance per storage, and one branch per storage. `createWorkspace` refuses storage recorded for another branch.
- Match engine errors by `error.name` (`'GitError'`, `'VfsError'`), `error.code` and `error.data.reason`, never with `instanceof`. After `toKixxError()`, read the same fields on `error.cause`. Programmer errors, such as a missing option, are `TypeError`.
- Do not change the tables directly.

Tests
-----

The tests mirror this directory under `test/plugins/studio/lib/`, with the git server and git fixtures they use in `test/plugins/studio/helpers/`. Run them all from the repository root with `node run-tests.js test/plugins/studio` (or `deno run -A run-tests.js test/plugins/studio`). They need `git`, with `git-http-backend` in `git --exec-path`. The workspace scenarios (`workspace/workspace.slow.test.js`, about 55 seconds) are left out of a run with no arguments; `--all` and a named path include them.
