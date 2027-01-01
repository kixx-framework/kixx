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
├── .github/workflows/ci.yml     # CI: lint, unit tests, the devkit, the skeleton project, local integration tests, and the packages
├── .github/workflows/release.yml # Publishes a v<version> tag to npm and JSR after CI and the operator's approval
├── kixx/                        # Core, vendored into projects as kixx/
│   ├── config/, context/, forms/, http-router/, hyperview/, logger/, ...   # Framework modules
│   ├── content-compiler/        # Compiles content into objects and a Release manifest, and checks it
│   ├── adapters/                # Platform adapters: node/, cloudflare/
│   ├── plugin.json              # Core's manifest, in the plugin manifest schema
│   ├── tooling/                 # Manifest validation, the registry generator, and the entry a CLI loads
│   └── vendor/                  # Third-party code, vendored unmodified: acorn, marked, path-to-regexp, templating
├── plugins/                     # First-party plugins, and README.md, the plugin guide
│   ├── admin/                   # Administrators, their roles and permissions, and the Admin Panel
│   ├── doc-store/               # The document store on SQLite and D1, its Collection bases, and migrations
│   ├── job-queue/               # The background job queue, on SQLite and in a Durable Object
│   ├── object-store/            # The object store on the file system and R2, and the site's media
│   └── studio/                  # The workspace engine (git, vfs, workspace); no plugin.json yet, so not shipped
├── themes/                      # Starter themes, whose content is copied into new projects
│   └── 2027/                    # The 2027 Theme: pages/, templates/, static-assets/, public/
├── test/                        # Unit tests mirroring kixx/ and plugins/
│   ├── fakes/                   # Shared fakes of platform services (KV, Durable Objects, D1, R2)
│   ├── fixtures/                # A small project that boots from generated registries
│   ├── plugins/                 # Unit tests mirroring plugins/; the studio engine's need git with git-http-backend
│   ├── skeleton/                # Assembles the skeleton, core, and theme into a project, and the test app, and boots them
│   ├── test-app/                # Unit tests for the integration runner and the probe
│   └── tools/                   # Unit tests for tools/lib/
├── test-app/                    # Integration suite, run against a real target (see test-app/README.md)
│   ├── run-tests.js             # Integration test runner (`node test-app/run-tests.js --local`)
│   ├── run-local.js             # Builds and starts the test app here, runs the suite, stops it
│   ├── deploy-cloudflare.js     # Deploys the built test app to its Cloudflare target with kixx-dev (the operator's)
│   ├── clear-cloudflare.js      # Empties that target (the operator's)
│   ├── lib/                     # The logic of those three scripts and the server process helper
│   ├── probe/                   # Runs shared test suites inside a running server
│   ├── integration-probe/       # The test app's test-only plugin: mounts the probe, adds a panel page, declares migrations and jobs
│   ├── build/                   # The built test app (git-ignored)
│   ├── deployed/                # The git repository the Cloudflare target is deployed from (git-ignored)
│   └── test/                    # Integration tests
├── docs/                        # Maintainer guides; start with doc-index.md
├── devkit/                      # The `kixx-dev` CLI, published as kixx-dev; stand-alone
│   ├── kixx-dev.js              # CLI entry point
│   ├── cli.js                   # main(argv), exported as kixx-dev/cli for create-kixx
│   ├── commands/                # The command registry and thin command wrappers
│   ├── lib/                     # The command runner and command logic; vendored code in lib/vendor/
│   ├── templates/project/       # The project skeleton a new project is copied from
│   ├── docs/                    # Developer guides; start with doc-index.md
│   ├── test/                    # Unit tests
│   ├── run-tests.js             # Test runner (`node devkit/run-tests.js [path]`)
│   └── run-linter.js            # Linter (`node devkit/run-linter.js <path>`)
├── create-kixx/                 # The `npm create kixx` wrapper; depends on kixx-dev at the same version
├── reference-app/               # What remains of the v6 starter app: source material, not runnable
├── test-v6/                     # v6 tests not yet brought back; never run or linted
├── tools/                       # Scripts for working on this repo
│   ├── build-project.js         # Builds a project with no plugins from the skeleton, core, and theme
│   ├── build-test-app.js        # Builds the integration suite's test app into test-app/build/
│   ├── check-package-contents.js # Checks a saved JSR dry run: required and payload files, no tests, JSR limits
│   ├── check-published-payload.js # Checks JSR serves a published version's payload unchanged
│   ├── check-release.js         # Checks a release tag against every manifest and derives the npm dist-tag
│   ├── generate-registries.js   # Writes a project's registries from its manifests
│   ├── set-version.js           # Sets the one Kixx version in every manifest that holds it
│   ├── stage-devkit-payload.js  # Stages core, plugins, themes, and the skeleton into devkit/payload/ for a pack
│   └── lib/                     # The scripts' shared code
├── usage-docs/                  # Public docs (see usage-docs/README.md)
├── agents/plans/                # Structured implementation plans
├── run-tests.js                 # Unit test runner (`node run-tests.js [path]`)
├── run-linter.js                # Linter (`node run-linter.js [path]`)
├── PUBLISHING.md                # The operator's release runbook; agents never publish
├── eslint.config.js             # Lint config for kixx/, plugins/, create-kixx/, test/, test-app/, and tools/
├── package.json                 # Private; dev dependencies only
├── vendored-code.json           # Version and digest of every vendored copy
└── deno.json                    # Deno lint settings
```

`reference-app/` is what remains of the v6 starter app. It is not maintained or runnable; it shrinks as code moves out of it, and is deleted at the end of the extraction. `test-v6/` holds the v6 tests (the v6 integration suites included) until each is brought back beside the code it covers.

**Continuous Integration.** GitHub Actions runs `.github/workflows/ci.yml` on every push and pull request. It runs `node run-linter.js` on Node.js 24, and the unit suite with `node run-tests.js --all` on Node.js 24 and `deno run -A run-tests.js --all` on Deno 2.8 (`--all` includes the `*.slow.test.js` files a local run with no arguments leaves out). Its `skeleton` job scaffolds a project with `kixx-dev new`, once on Node.js (with `npm install`, both targets) and once on Deno (with `deno install` under the installed permissions, the Node.js target only). Each leg checks the working tree is clean after the install, runs the project's tests on Node.js and Deno and its lint, and runs `kixx-dev check` and `kixx-dev render /` against it. It then installs the doc-store plugin with `kixx-dev add` (on the Deno leg under the installed permissions), runs the project's tests, lint, `check`, and `render` again, checks `kixx-dev routes` lists the plugin's routes, adds the plugin a second time to see nothing change, and takes it out with `kixx-dev remove`: `git status` must then show only `cloudflare-config.jsonc`, which keeps the database name `add` wrote, and nothing at all on the Deno leg, whose project has no such file. Last, it checks that the project's drift test fails on an edited generated file. `tools/build-project.js` builds the same project for local work under `tmp/`. Its `integration-local` job runs the integration suite in `test-app/` against a test app started on the runner with production settings (`test-app/run-local.js`), once on Node.js and once on Deno. There the suite also runs the real `kixx-dev` against servers of its own: `env create`, `publish`, `release list`, and `release assign` with a git repository, `admin migrations`, `admin jobs`, and `media upload`; and `add` and `remove` against a copy of the built test app. The deployed integration targets aren't in CI: the operator runs those. Its `devkit-lint`, `devkit-test-node`, and `devkit-test-deno` jobs lint the devkit (`node devkit/run-linter.js devkit`) and run its unit suite on Node.js 24 and Deno 2.8 (`node devkit/run-tests.js`, `deno run -A devkit/run-tests.js`); they install only the root's dev dependencies. Its `package` job stages the payload and checks what the JSR package would ship (`tools/check-package-contents.js` on a saved `deno publish --dry-run`). Its `packed-scaffold` job packs `kixx-dev` and `create-kixx`, installs both tarballs with no registry, scaffolds a project through `create-kixx` on Node.js and through the installed `kixx-dev` on Deno, checks the project's `kixx/` equals the repository's, and runs the project's tests, lint, and `kixx-dev check`. It then adds the doc-store plugin with the packed `kixx-dev`, checks the project's `plugins/doc-store/` equals the repository's, and runs the project's tests and `kixx-dev check` again. The release workflow calls `ci.yml` as its gate, so a new job here is part of every release.

Kixx Core
---------

Kixx core lives in `kixx/`. When we say "Kixx", we mean core (not `devkit/`). It is vendored into each project as `kixx/`, so it never imports anything outside itself.

- Modules - HTTP routing, server-rendered HTML pages and templates, HTML forms and their CSRF protection, data storage (key/value and published content), the content compiler and its pre-publish checks, the Publishing API and its deploy key, logging, and configuration.
- `adapters/` - Connectors that run the same app on Node.js (`node/`, which Deno also uses) or Cloudflare (`cloudflare/`). Your app code doesn't change between platforms.

A plugin is a directory in `plugins/` with a manifest, `plugin.json`. Core has one too (`kixx/plugin.json`). From the installed manifests a generator writes registries, which wire core and the plugins into each platform's entry point, so adding a plugin never edits an entry point. The registries are committed. See [plugins/README.md](plugins/README.md). Four plugins ship: admin (`plugins/admin/`), administrators and the Admin Panel; doc-store (`plugins/doc-store/`), the document store; object-store (`plugins/object-store/`), the store for files and the site's media; and job-queue (`plugins/job-queue/`), the background job queue. `kixx-dev add admin` installs one in a project, with doc-store, which it depends on, and `kixx-dev remove admin` takes it out. A new project installs none, and needs none: a project with no plugins boots, serves its pages, and takes a publish. `test/skeleton/` proves it on every run.

Kixx Devkit
-----------

The Kixx Devkit lives in `devkit/`. It provides the `kixx-dev` command line tool, which you install from npm or JSR and run against your project. You don't add it to your app's code.

Every command supports `--help` and `--json`, and exits with a code from one documented table (`usage-docs/kixx-dev/commands.md`). It finds your project by its `kixx/plugin.json`, and loads the framework's own logic from your project's `kixx/`, so one `kixx-dev` works across project versions. In this version you can:

- `kixx-dev new` - Create a project, commit it, and install its dev dependencies.
- `kixx-dev add` - Install a plugin, and every plugin it depends on, into your project.
- `kixx-dev remove` - Take a plugin's code out of your project, and list what it leaves behind.
- `kixx-dev generate` - Rewrite your project's generated files after you change a manifest.
- `kixx-dev dev` - Run your app locally. It restarts when you change the code.
- `kixx-dev local` - Run throwaway local instances with writable data.
- `kixx-dev check` - Check your content and list every problem and every page.
- `kixx-dev routes` - List your routes without starting your app.
- `kixx-dev render` - Print the HTML your working tree renders for one page.
- `kixx-dev env create` - Set up an environment in your project's files: its git branch, site origin, config sections, and `.env` file.
- `kixx-dev env list` - List your environments, each with its git branch and its site origin.
- `kixx-dev cloudflare provision` - Create or verify everything an environment needs on Cloudflare: its Worker, KV namespaces, D1 databases, R2 buckets, secrets, workers.dev, and custom domain.
- `kixx-dev secrets set`, `kixx-dev secrets rotate` - Add, replace, or rotate one of your app's secrets on an environment's Worker.
- `kixx-dev deploy-key generate` - Make a new deploy key and its hash.
- `kixx-dev deploy-key rotate` - Replace an environment's deploy key on Cloudflare.
- `kixx-dev publish` - Publish your content to an environment's running site, or stage it for a build.
- `kixx-dev deploy` - Deploy a commit to an environment on Cloudflare: its code and its content together.
- `kixx-dev release list` - Show what has been published to an environment and what its site is serving.
- `kixx-dev release assign` - Emergency rollback: point the running site back at a Release it served before.
- `kixx-dev media upload` - Upload images to an environment's site as its media.
- `kixx-dev admin migrations` - List an environment's migrations, and run them one batch at a time, with the deploy key.
- `kixx-dev admin jobs` - List an environment's background jobs and schedules, show one job, and retry a failed one, with the deploy key.

The rest of the command tree (`upgrade`, `local publish`, and the others `kixx-dev --help` lists) is registered but not built yet: each command has `--help` and exits `4` when run.

`devkit/templates/project/` is the project skeleton: every hand-written file of a new project with no plugins. It ships inside the devkit's payload, and holds no core and no generated file.

See [devkit/README.md](devkit/README.md) to install it, or create a project without installing it: `npm create kixx@alpha my-site`.

Releases
--------

Core, plugins, `kixx-dev` (npm), `@kixx/dev` (JSR), and `create-kixx` (npm) ship as one version, published by the operator through `.github/workflows/release.yml`. [PUBLISHING.md](PUBLISHING.md) is the runbook.

---

Copyright and License
---------------------
Copyright: (c) 2017 - 2026 by Kris Walker (www.kriswalker.me)

Unless otherwise indicated, all source code is licensed under the MIT license. See LICENSE for details.
