Paths are relative to `devkit/`.

### Devkit Architecture

docs/architecture.md

How `kixx-dev.js` and `cli.js`, the runner (`lib/run-cli.js`) and its modules, `commands/`, and `lib/` divide the work; how framework logic is loaded from the project's own `kixx/` (discovery, the version gate, the tooling loader); a map of the `lib/` subsystems (admin, media, publishing, bundler, cloudflare, content, inspect, environments, jsonc, git, devserver, local, project, scaffold, plugins, lockfile, payload); the settings inputs, the tracked environment map in `.kixx/config.json`, and where the deploy key is read from; the check-before-write rule, with the order of the publish pipeline, of the rollback behind `release assign`, of a plugin install, and of a plugin removal; and how the devkit stays compatible with the Kixx Library: the parsers, the content contract, and the code fingerprint it takes from the project as arguments, and the conformance tests that prove them against core.

### Commands

commands/README.md

The command contract: one-word and two-word names, the flat registry and `groups`, how a command line is read, finding the project (`kixx/plugin.json`, the version gate, settings, and the project's tooling, with its lazy loaders and the rule that a command requires only what 7.0.0-alpha.2 exported), the static `description`, `options`, `positionals`, `requiredConfig`, `requiredSecrets`, `requiresProject`, `requiresTooling`, and `available`, constructor arguments, what `run()` returns, the `--json` envelope schema, help as data, the exit-code table and error mapping, placeholders, and the checklist for adding a command.

### Code Style Guide

docs/code-style-guide.md

JavaScript conventions: owners of responsibility, naming, formatting, imports (`node:` built-ins, vendored code, nothing outside `devkit/`), argument objects, unused variables, private class members, async code, type detection with the vendored `kixx-assert`, and inline comments. Does not apply to `lib/vendor/` or `test/fixtures/`.

### Code Documentation Guide

docs/code-documentation-guide.md

JSDoc conventions: supported tags, documenting the public contract, no JSDoc on module-private functions, and documenting events and classes.

### Error Handling

docs/error-handling.md

Operator errors (`UsageError`, printed without a stack, exit 2) versus defects (printed in full, exit 1); subclasses with their own exit code (`ProjectNotFoundError`, `UnsupportedProjectVersionError`, `CommandNotAvailableError`, the seven refusals of a publish, the four of a plugin install or removal, the one of a media upload, and the two of `admin jobs`); the five exit 2 failures of a publish or a rollback that have an `error.code` of their own, and the rule for adding another; errors from the project's own Kixx code; assertions and turning them into config errors at the boundary; the Admin, Publishing, Cloudflare, and bundle error classes; the Publishing API's one transport error and `translateApiError()`, which turns a server's answer into a refusal; Cloudflare auth guidance; retry rules for reads and writes; reporting partial success; and wrapping with `cause`.

### Packaging and Runtimes

docs/packaging-and-runtimes.md

Publishing to npm and JSR from one tree: the stand-alone and no-dependency rules, loading framework logic from the project at run time, what project code the CLI runs, vendored code, keeping `package.json` and `deno.json` in sync, the `kixx-dev/cli` export and the `create-kixx` package, the one version and `tools/set-version.js`, the payload (core, plugins, themes, and the skeleton) and its reader, locator, staging tool, index, and dry-run checks, CI's packed-scaffold check, a pointer to the release runbook (`../PUBLISHING.md`), Node.js and Deno differences, Deno install permissions, and the injectable test seams (`output`, `fileSystem`, `fetch`, `now`).

### Scaffold and Lockfile

docs/scaffold-and-lockfile.md

The one project writer (`lib/scaffold/write-project.js`) that `kixx-dev new` and the repository's builders use, and the flow of `new` (`lib/scaffold/create-project.js`): the target-directory check, the write order, the plugins it installs from the payload with their dependencies and Cloudflare resource names, presets as lists of plugins, the project name rule, the skeleton's substitution tokens, the overlays callback, and generation through the project's own tooling; and the `kixx.lock.json` schema, what it covers, and the functions that read it, compare a directory's files with it, and edit one plugin's entries without recomputing the rest.

### Unit Testing Guide

test/README.md

Running the suite on Node.js and Deno, file conventions, `kixx-test` and `kixx-assert` imports and structure, setup patterns, conformance tests against core, hook semantics, timeouts, skipping, assertions, `MockTracker`, the `test/helpers/` stand-ins and fixtures, error and rejection tests, and writing good tests.

### Devkit Usage Docs

../usage-docs/kixx-dev/

Public docs for `kixx-dev` users: `commands.md` (every command and whether it is available, `generate`, `--help`, `--json` and its envelope, and the exit-code table), `configuration.md` (how a project is found, supported project versions, the `.kixx` settings layers, their keys, and which of their files go in git, and the project files and the git repository the CLI reads), `env.md` (environments, their settings, the deploy key, `env create`, the Cloudflare resource names it writes for installed plugins, and `env list`), `deploy-key.md` (the deploy key and its hash, `deploy-key generate`, and where each goes), `publish.md` (publishing content to an environment, pre-staging a build, every refusal and what to do, `--dry-run`, `--force`, CI use, and undoing a publish), `cloudflare.md` (`cloudflare provision`: what it creates or verifies and in what order, the API token and its permissions, the account id, the deploy key, required secrets and `.env.<env>.secrets`, workers.dev and the site origin, custom domains, KV namespaces, D1 databases, R2 buckets, what it refuses, and a Node.js-only project), `admin.md` (`admin migrations`: listing migrations and running one batch with the deploy key, dry runs, `--force`, the refusals and exits 25 to 27, and `--json`; `admin jobs`: listing jobs with filters and pages, showing one, retrying one, listing schedules, and exits 33 and 34), `media.md` (`media upload`: `--file`, what it prints, a file the site refuses and exit 32, a run that stops part-way, the dev server, and `--json`), `secrets.md` (`secrets set` and `secrets rotate`: where a value comes from, which names, the version check and exit 22, and `--json`), `release.md` (reading the release history with `release list`, and the emergency rollback with `release assign`: which Releases it can go back to, which commit it records, why it can be refused, and how to make it last), `add.md` (`add`: what it checks and writes and in what order, what is left to do, dependencies, the Cloudflare resource names, running it again, the version rule and exit 28, a project whose Kixx rejects the plugin and exit 29, every other refusal, and `--json`), `remove.md` (`remove`: what it checks and deletes and in what order, what it leaves and how to clean that up, a dependent plugin and exit 30, edited files, `--force`, and exit 31, dotfiles, a plugin of the developer's own, an interrupted removal, every other refusal, and `--json`), `new.md`, `dev.md`, `local.md`, `check.md`, `routes.md`, and `render.md`. Update the matching page when a command's behavior or options change, and `commands.md` when a command is added, becomes available, or the envelope or exit codes gain something. The section that builds a command writes its page.
