Studio
======

The studio plugin. Today it holds the workspace engine: a git client, a virtual file system on SQLite with `glob` and `grep`, and workspace sync, which keep a set of files in step with one git branch. A first sync can start an empty remote from the draft, and a sync backs off when the remote answers HTTP 429 or 503. The workspace keeps its recent synced versions readable, checkpoints the draft, restores or discards the draft, and reverses an earlier commit. Studio's routes, pages, and agent loop come later.

It has no `plugin.json` yet. A directory under `plugins/` without one is not a plugin, so the registry generator, the devkit payload, and `kixx-dev` all ignore it: nothing installs, registers, or ships it. It gets its manifest when Studio is wired in.

Layout
------

```
plugins/studio/
├── lib/                                 platform-neutral code; see lib/README.md
│   ├── git/, vfs/, workspace/           the workspace engine
│   ├── workspace-storage-interface.js   the storage port (JSDoc only)
│   ├── engine-errors.js                 toKixxError(): engine errors to Kixx errors
│   └── commit-code-fingerprint.js       a commit's code fingerprint, from git objects
└── adapters/node/lib/
    └── workspace-storage.js             the storage port on Node.js and Deno, over node:sqlite
```

On Cloudflare the storage port is a SQLite Durable Object's own `ctx.storage`, so there is no Cloudflare adapter.

Rules
-----

- **The engine is not restyled.** `lib/git/`, `lib/vfs/`, and `lib/workspace/` keep the factory-function style they were written in (R11; see `docs/code-style-guide.md`). Change only what a task needs there, in the style around it. New modules beside them, in `lib/` and `adapters/`, follow the code style guide.
- **The engine is web-platform-only and self-contained.** Nothing in those three directories imports a `node:*` or `cloudflare:*` module, a package, core, or a file outside the three. `test/plugins/studio/lib/web-platform-only.test.js` enforces it. Code outside `adapters/` imports no platform module or adapter (`test/kixx/import-hygiene.test.js`).
- **Convert engine errors at the edge.** The engine throws `GitError` and `VfsError`. A caller handing one to Kixx converts it with `toKixxError()` from `lib/engine-errors.js`, and reads the engine's `code`, `data.reason`, and `data` on the result's `cause`. Match engine errors by `name` and `code`, never `instanceof`.

Tests
-----

The tests mirror this directory under `test/plugins/studio/`. From the repository root:

```
node run-tests.js test/plugins/studio            # every studio test, the slow scenarios included
deno run -A run-tests.js test/plugins/studio     # the same on Deno
```

A run with no pathname argument leaves out `test/plugins/studio/lib/workspace/workspace.slow.test.js`, the workspace scenarios (about 55 seconds), and says so; `--all`, which CI runs, includes it.

The tests run real `git` against bare repositories in a temporary directory, through a local smart-HTTP server on `127.0.0.1` (`test/plugins/studio/helpers/git-server.js`). They need `git` with `git-http-backend`, which ships with git: check that `git --exec-path` holds it.
