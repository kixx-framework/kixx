Kixx
====

__A web development framework for you and your clankers to build anything from a home-cooked website to the next unicorn.__

Build web applications with AI agents without generating piles of shit code you’ll need to rewrite later. Kixx is optimized for solo developers and small teams with an emphasis on productivity, craftsmanship, portability, and durability.

- Server-side JavaScript to run on Cloudflare Workers, AWS Lambda, Node.js and Deno.
- Supports hypermedia-driven applications with server-side HTML template rendering.
- Of course you can also use it to build a JSON API or single-page client application.
- Component based design so you can choose only what you need and leave the rest behind.
- Provides well worn paths for most use cases, but also includes escape hatches so you can go your own way.
- Kixx applications are easy to hack on.
- Designed for token efficiency in the agentic coding world.

Deploy on:

- [x] Node.js
- [ ] Deno
- [x] Cloudflare
- [ ] AWS Lambda

Created by [Kris Walker](https://www.kriswalker.me) 2017 - 2026.

---

Repository Layout
-----------------

This mono-repo holds every part of the Kixx framework. The important directories and files (up to 2 levels deep):

```
kixx/
├── .github/workflows/ci.yml     # CI: lint, unit tests, the devkit, the skeleton project, and local integration tests
├── kixx/                        # Core, vendored into projects as kixx/
│   ├── config/, context/, http-router/, hyperview/, logger/, ...   # Framework modules
│   ├── content-compiler/        # Compiles content into objects and a Release manifest, and checks it
│   ├── adapters/                # Platform adapters: node/, cloudflare/
│   ├── plugin.json              # Core's manifest, in the plugin manifest schema
│   ├── tooling/                 # Manifest validation, the registry generator, and the entry a CLI loads
│   ├── vendor/                  # Third-party code, vendored unmodified: acorn, marked, path-to-regexp, templating
│   └── document-store/, jobs/, object-store/, permissions/
│                                # Leaving core in later sections (see test/kixx/import-hygiene.test.js)
├── plugins/                     # First-party plugins; today only README.md, the plugin guide
├── themes/                      # Starter themes, whose content is copied into new projects
│   └── 2027/                    # The 2027 Theme: pages/, templates/, static-assets/, public/
├── test/                        # Unit tests mirroring kixx/ (and later plugins/)
│   ├── fakes/                   # Shared fakes of platform services (KV, Durable Objects)
│   ├── fixtures/                # A small project that boots from generated registries
│   ├── skeleton/                # Assembles the skeleton, core, and theme into a project, and the test app, and boots them
│   ├── test-app/                # Unit tests for the integration runner and the probe
│   ├── create-kixx/             # Tests of the create-kixx package
│   └── tools/                   # Unit tests for tools/lib/
├── test-app/                    # Integration suite, run against a real target (see test-app/README.md)
│   ├── run-tests.js             # Integration test runner (`node test-app/run-tests.js --local`)
│   ├── run-local.js             # Builds and starts the test app here, runs the suite, stops it
│   ├── lib/                     # run-local.js's logic and the server process helper
│   ├── probe/                   # Runs shared test suites inside a running server
│   ├── integration-probe/       # The test app's one plugin, which mounts the probe
│   ├── build/                   # The built test app (git-ignored)
│   └── test/                    # Integration tests
├── docs/                        # Maintainer guides; start with doc-index.md
├── devkit/                      # The `kixx-dev` CLI, published as kixx-dev; stand-alone
│   ├── kixx-dev.js              # CLI entry point
│   ├── commands/                # The command registry and thin command wrappers
│   ├── lib/                     # The command runner and command logic; vendored code in lib/vendor/
│   ├── templates/project/       # The project skeleton a new project is copied from
│   ├── docs/                    # Developer guides; start with doc-index.md
│   ├── test/                    # Unit tests
│   ├── run-tests.js             # Test runner (`node devkit/run-tests.js [path]`)
│   └── run-linter.js            # Linter (`node devkit/run-linter.js <path>`)
├── create-kixx/                 # The `create-kixx` package: `npm create kixx` runs `kixx-dev new`
├── reference-app/               # What remains of the v6 starter app: source material, not runnable
├── test-v6/                     # v6 tests not yet brought back; never run or linted
├── tools/                       # Scripts for working on this repo
│   ├── build-project.js         # Builds a project with no plugins from the skeleton, core, and theme
│   ├── build-test-app.js        # Builds the integration suite's test app into test-app/build/
│   ├── generate-registries.js   # Writes a project's registries from its manifests
│   ├── stage-devkit-payload.js  # Stages core, plugins, and themes into devkit/payload/ for a pack
│   ├── set-version.js           # Writes the one Kixx version (kixx/plugin.json) to every copy
│   ├── check-package-contents.js # Checks kixx-dev's packed files and size, for CI and releases
│   ├── check-release-version.js # Checks a release tag and prints the npm dist-tag
│   └── lib/                     # The project assembly, the import walker, the version copies, and the release checks
├── usage-docs/                  # Public docs (see usage-docs/README.md)
├── agents/plans/                # Structured implementation plans
├── run-tests.js                 # Unit test runner (`node run-tests.js [path]`)
├── run-linter.js                # Linter (`node run-linter.js [path]`)
├── eslint.config.js             # Lint config for kixx/, plugins/, test/, test-app/, tools/, and create-kixx/
├── package.json                 # Private; dev dependencies only
├── vendored-code.json           # Version and digest of every vendored copy
├── PUBLISHING.md                # How releases reach npm and JSR
└── deno.json                    # Deno lint settings
```

`reference-app/` is what remains of the v6 starter app. It is not maintained or runnable; it shrinks as code moves out of it, and is deleted at the end of the extraction. `test-v6/` holds the v6 tests (the v6 integration suites included) until each is brought back beside the code it covers.

**Continuous Integration.** GitHub Actions runs `.github/workflows/ci.yml` on every push and pull request. It runs `node run-linter.js` on Node.js 24, and the unit suite with `node run-tests.js` on Node.js 24 and `deno run -A run-tests.js` on Deno 2.8. Its `skeleton` job scaffolds a project with `kixx-dev new`, once on Node.js (with `npm install`, both targets) and once on Deno (with `deno install` under the installed permissions, the Node.js target only). Each leg checks the working tree is clean after the install, runs the project's tests on Node.js and Deno and its lint, runs `kixx-dev check` and `kixx-dev render /` against it, and checks that its drift test fails on an edited generated file. `tools/build-project.js` builds the same project for local work under `tmp/`. Its `integration-local` job runs the integration suite in `test-app/` against a test app started on the runner with production settings (`test-app/run-local.js`), once on Node.js and once on Deno. The deployed integration targets aren't in CI: the operator runs those. Its `devkit-lint`, `devkit-test-node`, and `devkit-test-deno` jobs lint the devkit (`node devkit/run-linter.js devkit`) and run its unit suite on Node.js 24 and Deno 2.8 (`node devkit/run-tests.js`, `deno run -A devkit/run-tests.js`); they install only the root's dev dependencies.

Kixx Core
---------

Kixx core lives in `kixx/`. When we say "Kixx", we mean core (not `devkit/`). It is vendored into each project as `kixx/`, so it never imports anything outside itself.

- Modules - HTTP routing, server-rendered HTML pages and templates, data storage (key/value and published content), the content compiler and its pre-publish checks, the Publishing API and its deploy key, logging, and configuration.
- `adapters/` - Connectors that run the same app on Node.js (`node/`, which Deno also uses) or Cloudflare (`cloudflare/`). Your app code doesn't change between platforms.

A plugin is a directory in `plugins/` with a manifest, `plugin.json`. Core has one too (`kixx/plugin.json`). From the installed manifests a generator writes registries, which wire core and the plugins into each platform's entry point, so adding a plugin never edits an entry point. The registries are committed. See [plugins/README.md](plugins/README.md). No plugin ships yet, and none is needed: a project with no plugins boots, serves its pages, and takes a publish. `test/skeleton/` proves it on every run.

Kixx Devkit
-----------

The Kixx Devkit lives in `devkit/`. It provides the `kixx-dev` command line tool, which you install from npm or JSR and run against your project. You don't add it to your app's code.

Every command supports `--help` and `--json`, and exits with a code from one documented table (`usage-docs/kixx-dev/commands.md`). It finds your project by its `kixx/plugin.json`, and loads the framework's own logic from your project's `kixx/`, so one `kixx-dev` works across project versions. In this version you can:

- `kixx-dev new` - Create a project, commit it, and install its dev dependencies.
- `kixx-dev generate` - Rewrite your project's generated files after you change a manifest.
- `kixx-dev dev` - Run your app locally. It restarts when you change the code.
- `kixx-dev local` - Run throwaway local instances with writable data.
- `kixx-dev check` - Check your content and list every problem and every page.
- `kixx-dev routes` - List your routes without starting your app.
- `kixx-dev render` - Print the HTML your working tree renders for one page.

The rest of the command tree (`add`, `publish`, `deploy`, and the others `kixx-dev --help` lists) is registered but not built yet: each command has `--help` and exits `4` when run.

`devkit/templates/project/` is the project skeleton: every hand-written file of a new project with no plugins. It ships inside the devkit, and holds no core and no generated file.

See [devkit/README.md](devkit/README.md) to install it.

**Releasing.** Kixx ships as `kixx-dev` (npm), `@kixx/dev` (JSR), and `create-kixx` (npm) under one version, from a pushed `v<version>` tag. See [PUBLISHING.md](PUBLISHING.md).

---

Copyright and License
---------------------
Copyright: (c) 2017 - 2026 by Kris Walker (www.kriswalker.me)

Unless otherwise indicated, all source code is licensed under the MIT license. See LICENSE for details.
