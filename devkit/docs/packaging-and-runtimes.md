Packaging and Runtimes
======================

`kixx-dev` ships to two registries and runs on two runtimes from one source tree:

- npm as `kixx-dev` (`package.json`), on Node.js 24+.
- JSR as `@kixx/dev` (`deno.json`), on Deno 2.8+.

Both install the `kixx-dev` executable from `kixx-dev.js`. A third package, `create-kixx`, lets `npm create kixx` run `kixx-dev new` (see "The create-kixx Package").

Stand-alone Package
-------------------

- **No imports outside `devkit/`.** The published package contains only `devkit/`. `test/conformance/` is the one exception, and tests are never published. `test/import-hygiene.test.js` checks every static import of the entry files (`kixx-dev.js` and `cli.js`), `commands/`, and `lib/`: a relative one stays inside `devkit/`, and a bare one is a `node:` built-in.
- **Framework logic is loaded from the project at run time.** `lib/project/load-project-tooling.js` imports three modules of the project's own `kixx/` by file URL, and six more, each only when a command asks: the project's `virtual-hosts.js`, `node-registry.generated.js`, and `app/app.js`, and core's build step, for `routes` and `render`; core's deploy key module, for `deploy-key generate`; and core's build id module, for `publish --build-id`. It is the only module with a dynamic `import()`. See "Framework Logic Comes From the Project" in `docs/architecture.md`.
- **No runtime dependencies.** Only `node:` built-ins and vendored code. `kixx-test` and `kixx-linting` are dev dependencies.
- **Vendored code** lives in `lib/vendor/` (`acorn`, `kixx-assert`), unmodified, with its license. The version and digest of each copy are recorded in the repository's `vendored-code.json`, and upgrades follow `docs/vendored-code.md` at the repository root. The Kixx-written acorn wrapper is `lib/parse-javascript.js`. The linter skips `lib/vendor/`.
- **The project skeleton** lives in `templates/project/` and is data: nothing in the devkit imports it. A package ships it staged in `payload/skeleton/`, never from `templates/` (see "The Payload"). Its files import core as `./kixx/...`, which only a built project has. The linter skips `templates/`. Its `.gitignore` is stored as `gitignore`, because npm leaves `.gitignore` files out of a package and a real one would act on this repository. See "The project skeleton" in `README.md`.
- **Static command imports.** `commands/index.js` imports every command so the module graph is complete when loaded from a JSR URL, where there is no directory to read. See `commands/README.md`.

The Two Manifests
-----------------

`package.json` and `deno.json` must agree. `test/manifests.test.js` checks that they:

- are named `kixx-dev` and `@kixx/dev`.
- have the same `version`; `kixx-dev --version` reads it from `deno.json`, so npm's `files` lists `deno.json`.
- map the executable to the entry point: `bin["kixx-dev"]` in `package.json` and `exports["."]` in `deno.json` are both `./kixx-dev.js`. The default export is what lets `deno run jsr:@kixx/dev` resolve.
- export the CLI runner to npm only: `package.json` `exports["./cli"]` is `./cli.js`, and `deno.json` `exports` has only `"."`. `cli.js` exports `main(argv)`, which runs the CLI against the process and resolves the exit code; `kixx-dev.js` is a shebang, a call to `main()`, and setting `process.exitCode`. Importing `kixx-dev.js` would run the CLI, so `create-kixx` imports `kixx-dev/cli` instead. `bin` is unaffected by `exports`.
- list `kixx-dev.js` and `cli.js` in the published files.
- declare no runtime dependencies (`dependencies` / `imports`).
- leave `test/` out of the published files.
- ship the staged `payload/` (see "The Payload"), and never `templates/`.

When you add a top-level file or directory that must ship, add it to both `package.json` `files` and `deno.json` `publish.include`.

Core, plugins, and the CLI share one version. Its source is core's `kixx/plugin.json`. Change it only with `node tools/set-version.js <version>` from the repository root: it writes the version into `kixx/plugin.json`, `devkit/package.json`, `devkit/deno.json`, `create-kixx/package.json` (its `version` and its exact `kixx-dev` pin), and each `plugins/<name>/plugin.json`, changing no other byte. It refuses anything but `MAJOR.MINOR.PATCH` with an optional prerelease (`7.0.0-alpha.1`), and writes nothing when it refuses. It never touches `OLDEST_SUPPORTED_PROJECT_VERSION` (`lib/project/project-version.js`), which `test/conformance/project-tooling.test.js` ties to core's version: when MAJOR.MINOR.PATCH changes it prints a note, and that decision is made by hand.

`test/conformance/versions.test.js` fails when any of those manifests holds another version. It also checks that each devkit `devDependencies` version equals the root `package.json`'s: the devkit has no `node_modules/` of its own, and its runners resolve `kixx-test` and `kixx-linting` from the root's.

The create-kixx Package
-----------------------

`create-kixx/` at the repository root is the npm package `npm create kixx` runs. Its bin, `create-kixx.js`, calls `kixx-dev/cli`'s `main()` with `new` prepended to its arguments, so it behaves exactly like `kixx-dev new` with the same arguments: help, `--json`, and exit codes included. Under `npm create`, flags go after `--`. On exit code 0 in text mode it prints the command that installs the `kixx-dev` of its own version (`install-hint.js`), because `new` ends with "Next: kixx-dev dev" and an `npm create` user doesn't have that command yet.

It depends on `kixx-dev` at exactly its own version: the one recorded exception to "no runtime dependencies" (TECH-2), so `npm create` installs both in one step. `kixx-dev` itself stays dependency-free. It runs only on Node.js, because `npm create` launches its bin with Node. The root linter covers it, and its tests are in `test/conformance/create-kixx.test.js`, which may read outside `devkit/`.

The Payload
-----------

`kixx-dev` carries the source of core, first-party plugins, starter themes, and the project skeleton for its own version (CLI-4). `new` and `add` copy from it, and `upgrade` will. All of it is read through one reader, `lib/payload/`, addressed by logical POSIX paths under four roots:

- `kixx/...`: core.
- `plugins/<name>/...`: each directory directly under the repository's `plugins/` that holds a `plugin.json`.
- `themes/<name>/...`: each directory under `themes/`.
- `skeleton/...`: the files of `templates/project/`.

A reader has `version` (core's, from `kixx/plugin.json`), `listFiles(prefix)` (sorted logical paths that start with `prefix`, so pass `plugins/doc-store/` with its trailing slash), `readFile(path)` (exact bytes as a `Uint8Array`), `listThemes()`, and `listPlugins()` (the sorted names of the plugins it carries: each `<name>` with a `plugins/<name>/plugin.json`). `locatePayload()` in `lib/payload/locate-payload.js` finds it from the devkit's own `import.meta.url`, trying in order:

1. **Source.** The devkit's parent directory holds `kixx/plugin.json`, `devkit/templates/project/`, and a `devkit/` whose real path is this devkit's: the monorepo. The roots are the monorepo's `kixx/`, `plugins/`, `themes/`, and `devkit/templates/project/`. The real-path check keeps an npm install (`node_modules/kixx-dev/`) from being taken for the monorepo. Source wins over a stale staged `payload/` in a checkout.
2. **Packed on disk.** `payload/index.json` exists beside `lib/`: an npm install. The reader walks `payload/kixx/`, `payload/plugins/`, `payload/themes/`, and `payload/skeleton/`, takes the `.payload` suffix off each file's name, and refuses a file without it. It doesn't read the index. CI's `packed-scaffold` job takes this branch on every push: it installs the packed tarballs outside the checkout and scaffolds from them.
3. **Packed remote.** The devkit was loaded from an `https:` URL: JSR, which serves every published file at its path under `https://jsr.io/@kixx/dev/<version>/`. A URL can't be listed, so the reader fetches `payload/index.json`, then each file at its staged path, and checks each one's SHA-256 against the index. `fetch` is injectable and needs only `-N`. Raw imports aren't used: `with { type: 'bytes' }` is unstable in Deno.

Anything else is a packaging defect: `locatePayload()` throws an `Error` naming what it looked for, and the command exits 1.

The directory reader skips every file or directory whose name starts with `.`, at any depth, and the plain files directly under `plugins/` and `themes/` (such as `plugins/README.md`). Everything else is copied byte for byte. It refuses a symbolic link.

**Staging.** Before a pack or publish, run `node tools/stage-devkit-payload.js` from the repository root. It replaces `devkit/payload/` with core, plugins, themes, and the skeleton read through the source reader, so filtering is identical, and writes `payload/index.json`. `packagePathFor()` in `lib/payload/payload-index.js` maps a logical path to its staged path: under `payload/`, with `.payload` (`PAYLOAD_FILE_SUFFIX`) added to the file's name, so `skeleton/run-linter.js` is staged as `payload/skeleton/run-linter.js.payload`.

**Why the suffix.** JSR rewrites the import specifiers of every JavaScript and TypeScript file it publishes, and it finds them in comments too: `'kixx-test'` became `'npm:kixx-test@3.0.0'`, `'kixx-assert'` became `'./kixx-assert'`, and a JSDoc `import('stream')` in core became `import('./stream')`. `deno publish` has no setting that stops it. A rewritten file no longer matches its digest, so `new` fails (7.0.0-alpha.1 did, issue #194). JSR leaves a file with another extension alone, so no payload file ships under a name JSR reads as a module, and `templates/` isn't published at all. Never add a payload file to a package under its own name.

`devkit/payload/` is git-ignored, and both manifests list it: `package.json` `files` has `payload/` (npm's `files` overrides `.gitignore`), and `deno.json` has `payload/` in `publish.include` and `!payload/` in `publish.exclude` (JSR's documented way to publish a git-ignored path). The devkit linter skips it.

The index, `payload/index.json`, is `{ "payloadVersion": 1, "kixxVersion": "<version>", "files": { "<logical path>": "<sha256 hex>" } }`, with the file keys sorted, in 4-space JSON with a trailing newline. It lists every logical path. `sha256HexBytes()` in `lib/canonical-hash.js` computes the digests, and the project lockfile uses the same function.

Releases are published by the operator with the tag-triggered release workflow; the runbook is `PUBLISHING.md` at the repository root. Agents never publish.

To check what the JSR package ships, run from the repository root (it publishes nothing):

```
node tools/stage-devkit-payload.js
mkdir -p tmp
NO_COLOR=1 deno publish --dry-run --allow-dirty --config devkit/deno.json 2> tmp/kixx-dev-jsr.txt
node tools/check-package-contents.js tmp/kixx-dev-jsr.txt
```

`check-package-contents` reads the dry run's file list and fails, naming each problem, when the package would miss `kixx-dev.js`, `cli.js`, `README.md`, `LICENSE`, `payload/index.json`, the staged skeleton's `package.json` or `gitignore`, or any file the staged `payload/index.json` lists; would ship anything under `test/` or `templates/`, or a file under `payload/` that isn't the staged copy of an indexed file; or would break JSR's limits (4 MB per file, 20 MB per package, a path under 155 characters, a file name under 95). CI's `package` job runs the same sequence. It never runs `deno` itself, and its parser is pinned to the dry run's output format, which Deno doesn't document. JSR publishes a nested `package.json` and a file named `gitignore`, and never a `.gitignore`.

The dry run can't show the bytes JSR will serve. After a publish, `node tools/check-published-payload.js <version>` can: it fetches JSR's version manifest (`https://jsr.io/@kixx/dev/<version>_meta.json`) and the published `payload/index.json`, and fails, naming each file, when a payload file is missing or its checksum differs from the index. Run it from a checkout of that version, because it maps paths with this tree's `packagePathFor()`. The release workflow runs it right after the JSR publish and before the npm ones.

The npm package is proven by installing it: CI's `packed-scaffold` job packs `./devkit` and `./create-kixx`, installs the tarballs with no registry, and scaffolds a project through them, through `create-kixx` on Node.js and through the installed `kixx-dev` on Deno; the project's `kixx/` must equal the repository's, and the project passes its own tests and lint. The packed `kixx-dev` then adds the doc-store plugin to that project, on Deno under the installed permissions: the project's `plugins/doc-store/` must equal the repository's, which proves the suffixed payload files reach `add` under their own names, and the project passes its tests and `kixx-dev check` with the plugin. To see npm's file list, run `npm pack ./devkit --dry-run`. Pass `npm pack` a path that starts with `./`: `devkit` alone names a package on the npm registry.

Node.js and Deno Differences
----------------------------

Write to the `node:` APIs; Deno supports them. Branch on the runtime only where behavior really differs, and detect it with `process.versions.deno`. Known differences:

- `lib/devserver/app-process.js` spawns the app with `deno run -A` under Deno.
- `lib/devserver/dev-server.js` deduplicates Deno's multiple watch events per save.

CI runs the suite on both runtimes on every push (`devkit-test-node`, `devkit-test-deno`). To run it yourself:

```
node devkit/run-tests.js
deno run -A devkit/run-tests.js
```

Deno Permissions
----------------

The JSR install grants `-RWNE --allow-sys=homedir --allow-run`. The README explains each flag. If a change needs a new permission (a new environment variable is fine under `-E`; FFI or broader `--allow-sys` is not), update the install and upgrade commands in `README.md`, the `kixx-dev` task in `deno.json`, and the permission list in the README. Prefer designs that need no new permission.

`test/kixx-dev.test.js` runs the entry point on Deno with exactly these permissions, so it fails if the CLI needs more.

The CLI runs project code in three ways, and no other:

- `kixx-dev dev` and `kixx-dev local start` run the app's `node-server.js` in a child process.
- A command that declares `requiresTooling` (today `kixx-dev add`, `kixx-dev remove`, `kixx-dev generate`, `kixx-dev check`, `kixx-dev routes`, `kixx-dev render`, `kixx-dev dev`, `kixx-dev local create`, `kixx-dev local start`, `kixx-dev env create`, `kixx-dev deploy-key generate`, `kixx-dev deploy-key rotate`, `kixx-dev cloudflare provision`, `kixx-dev secrets`, `kixx-dev publish`, `kixx-dev deploy`, `kixx-dev release list`, and `kixx-dev release assign`) imports the project's own Kixx tooling into the CLI's process: `kixx/tooling/mod.js` and two adapter modules under `kixx/adapters/node/`.
- A command that calls the loader's `loadVirtualHosts()` or `loadApplication()` imports the project's app modules into the CLI's process, under the CLI's own permissions: `virtual-hosts.js` and the routes modules it imports, or `node-registry.generated.js`, `app/app.js`, and core's `build-node-application.js`. These are for `routes` and `render`. Nothing is imported until the command calls one, and no entry point is ever imported. On Deno that code gets the CLI's permissions, not the `-A` the `dev` child gets, so app or plugin code that needs more fails under `routes` or `render`. That is by design: don't widen the install permissions to make a project's code load.

Everything else in a project is read as data: `kixx/plugin.json` for discovery and the version gate, the `.kixx/` settings, and files such as `cloudflare-config.jsonc`. Keep it that way.

The dynamic import of a local file needs only `-R`, which the install already grants. `test/kixx-dev.test.js` proves it: under Deno it runs `generate`, `check`, `routes`, and `render` against a real project, each in a child process with exactly the installed permissions. The `render` case also proves the booted app leaves no handle open: the child must exit by itself.

`--allow-run` covers three things: that app child process; the local `git` binary, which `kixx-dev new` runs to create the repository, commit, and push, and which `lib/git/repository.js` runs to inspect a project's repository and to fetch (git is a documented prerequisite of the CLI, version 2.28 or later for `git init --initial-branch`); and the package installer `new` runs, `npm install` under Node.js or the Deno binary's `deno install` under Deno. `node:child_process` is imported only by `lib/devserver/app-process.js` and `lib/run-process.js`, and `test/import-hygiene.test.js` pins the list. A new module that starts a process must be added there on purpose. Code that runs git or the installer (`lib/scaffold/git.js`, `lib/git/repository.js`, `lib/scaffold/install-dependencies.js`) takes `runProcess` as an argument, and its tests pass the fake in `test/helpers/fake-run-process.js`.

Test Seams
----------

Code that touches the outside world takes the dependency as an injectable argument with a real default, so tests never patch globals:

- `output` (default `process.stdout`) for command output.
- `fileSystem` (default `lib/file-system.js`) for disk access.
- `fetch` (default `globalThis.fetch`) for API clients.
- `runProcess` (default `lib/run-process.js`) for git and the package installer, and `spawn` (default `node:child_process`) inside `run-process.js` and `app-process.js`.
- `now`, `wait`, `random`, and API client factories where timing or remote calls matter.

Follow the same pattern for new collaborators. `test/helpers/` holds the matching stand-ins; see `test/README.md`.
