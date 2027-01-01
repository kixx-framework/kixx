@README.md

---

Kixx Core
---------

Notes for developers and agents working on Kixx core (`kixx/`, usually just "Kixx"). The layout is in README.md.

**Read the docs first.** Before changing core, read `docs/doc-index.md`. It lists every guide and reference with a summary. Read the ones relevant to your task.

**Run tests and lint** from the repo root, after a one-time `npm install`:

```
node run-tests.js                  # every test but *.slow.test.js files, on Node.js
deno run -A run-tests.js           # the same on Deno
node run-tests.js --all            # every test, slow ones included; what CI runs
deno run -A run-tests.js --all     # the same on Deno
node run-tests.js test/kixx/logger # a subtree (must be inside test/); runs slow files too
node run-tests.js --list           # print the selected files; run nothing
node run-linter.js                 # lint everything the root config covers
node run-linter.js kixx test       # lint a subset (pass only paths that exist)
node run-linter.js test-app        # lint the integration suite
```

**Read the Testing Guide before you write a test:** `test/README.md`. It says which suite a test belongs in, how a module gets its platform services, how to keep a Durable Object thin, how to write a fake, and how to write a conformance suite.

- `run-tests.js` runs the unit suite only: Kixx code against fakes, with no network and no credentials.
- A run with no pathname argument leaves `*.slow.test.js` files out and ends by naming them and the `--all` command. A pathname argument always runs everything under it.
- The integration suite lives in `test-app/` and runs against a real target. Agents write its tests. CI runs them against a test app on the runner (`test-app/run-local.js`), and the operator runs them locally and against deployed targets. Never run `test-app/run-tests.js` or `test-app/run-local.js` yourself, and never deploy: push, then read the `integration-local` CI job. See `test-app/README.md`.
- `test-app/deploy-cloudflare.js` deploys the test app to Cloudflare and `test-app/clear-cloudflare.js` deletes its Worker and KV keys. They are the operator's. Never run either, with any argument. Their logic is in `test-app/lib/`, and a unit test of it never starts `kixx-dev` and never makes a Cloudflare client that can send a request.

**Keep the layers apart.**

- Core under `kixx/` never imports outside `kixx/`.
- Core outside `kixx/adapters/` never imports an adapter. Adapters are reached through generated registries and entry points.
- `node:*` modules appear only in `kixx/adapters/`.
- `cloudflare:*` modules appear only in the Durable Object shells and the Cloudflare-only modules listed in `test/kixx/import-hygiene.test.js`. A shell passes `ctx` and `env` to a plain class that holds all the behavior, delegates each RPC method in one line, and does nothing else. List a new shell there.
- A module takes every platform service it uses from its caller: bindings, storage handles, `fetch`, clocks, and output sinks. A unit test hands it a fake from `test/fakes/`.
- Unit tests never import a Durable Object shell, an entry point, or a `cloudflare:*` module.
- `test/kixx/import-hygiene.test.js` enforces the import rules above.
- The plugin guide is `plugins/README.md`: manifests, lifecycle modules, generated registries, entry points, and the ports-and-adapters rules.
- Files named `*.generated.js` and `example.env.secrets` are generated from the plugin manifests. Never edit one. Change a manifest, then regenerate: `node tools/generate-registries.js test/fixtures/project --core ../../../kixx`. A test fails on drift. A real project regenerates with `kixx-dev generate`; the fixture can't, because its core lives outside it. A generated JavaScript file turns lint off for itself.
- `node tools/build-project.js <directory>` builds a project with no plugins from the skeleton (`devkit/templates/project/`), core, and the 2027 Theme (`themes/2027/`), with the same writer `kixx-dev new` uses (`devkit/lib/scaffold/write-project.js`), and runs the generator. Build one under `tmp/` to try a change in a real project. It replaces a directory it built before and refuses any other directory that isn't empty.
- `node tools/build-test-app.js` builds the integration suite's test app into `test-app/build/` (git-ignored): the skeleton, core, the admin, doc-store, job-queue, and object-store plugins, installed by that writer from the payload, and the test-only plugin in `test-app/integration-probe/`. Building it runs nothing. Never edit, lint, or commit the build, or `test-app/deployed/`, the operator's copy of it.
- `themes/` holds the starter themes; a theme's `pages/`, `templates/`, `static-assets/`, and `public/` are copied into new projects.
- Every change must work on Node.js, Deno, and Cloudflare.
- Vendored code (`kixx/vendor/`, `kixx/errors/`, `kixx/assertions/`, `devkit/lib/vendor/`) is never edited in place. It changes only by following `docs/vendored-code.md`.
- The workspace engine (`plugins/studio/lib/git/`, `vfs/`, `workspace/`) is web-platform-only and self-contained: it imports nothing outside those three directories. Don't restyle it; it keeps its factory functions. Convert its errors with `toKixxError()` (`plugins/studio/lib/engine-errors.js`) at the edge. See `plugins/studio/README.md`.

**v6 material.**

- `reference-app/` and `test-v6/` aren't maintained and may be broken. Don't run, lint, or fix them.
- When you change, move, or keep a module, bring its tests back from `test-v6/` with `git mv` (never copy), fix their imports, and make them pass. Tests must not read files by cwd-relative path or from `reference-app/`.
- When a `test-v6/` file mixes cases for the current work with cases for code a later section reworks, split it. `git mv` the file into the active suite in a commit that holds only renames. Then trim the moved copy to the cases that cover the current work, and restore the rest at the old path unchanged. Delete cases that cover removed code. The parked rest waits for its own section.
- The devkit ports no core module. It takes `parseJsonc()`, `parseSecretsManifest()`, `compileProjectContent()`, `serializeContentObject()`, `describeVirtualHosts()`, `readInstallation()`, `listPluginContentRoots()`, `createPathClassifier()`, `writeProjectFiles()`, `renderProjectFiles()`, `parseGitLsTree()`, `computeCodeFingerprint()`, `isValidGitObjectId()`, and the constants `CONTENT_CONTRACT_VERSION` and `ADDRESSING_FORMAT` from the project's tooling (`kixx/tooling/mod.js`), `buildNodeApplication()` from `kixx/adapters/node/server/lib/build-node-application.js`, `generateDeployKey()` from `kixx/deploy-key/mod.js`, `isValidBuildId()` from `kixx/utils/build-id.js`, `readConfig()` from `kixx/config/read-config.js`, and `compareSecretNames()` from `kixx/config/secrets-manifest.js`, so don't remove or rename one of them. Its publishing code sends the compiler's manifest as it is. Its one pin, `BUILD_ASSIGNMENT_PROTOCOL_VERSION` in `devkit/lib/publishing/negotiate-capabilities.js`, must equal `kixx/publishing-api/constants.js`'s; `devkit/test/conformance/publish-pipeline.test.js` fails when they differ.
- The v6 integration suites wait in `test-v6/test-app/` until they are rewritten for v7. Their runner moved to `test-app/`.
- When public behavior changes, update `usage-docs/kixx-app/`.

Kixx Devkit
-----------

Notes for developers and agents working on the Kixx Devkit (`devkit/`, the `kixx-dev` CLI).

**Read the docs first.** Before changing code in `devkit/`, read `devkit/docs/doc-index.md`. It lists every guide and reference with a summary. Read the ones relevant to your task.

**Run tests and lint** from the repo root:

```
node devkit/run-tests.js                     # full suite on Node.js
deno run -A devkit/run-tests.js              # full suite on Deno
node devkit/run-tests.js devkit/test/lib     # a subtree (must be inside devkit/test/)
node devkit/run-linter.js devkit             # lint
node devkit/kixx-dev.js <command>            # run the CLI from source
```

Every kept devkit module's tests are in `devkit/test/`. What is left in `test-v6/devkit/` is six tests of removed command modules, parked for the sections that rebuild those commands. CI lints the devkit and runs its suite on Node.js and Deno (`devkit-lint`, `devkit-test-node`, `devkit-test-deno`).

**Keep it stand-alone.** The devkit ships to npm and JSR on its own.

- Never import from outside `devkit/`. Only `devkit/test/conformance/` may read core (`kixx/`).
- At run time the devkit takes framework logic from the project it runs in, never from a copy of its own. `devkit/lib/project/load-project-tooling.js` imports the project's `kixx/tooling/mod.js` and two adapter modules, and is the only module with a dynamic `import()`. A command declares `requiresTooling` and takes the result as its `tooling` argument. That result also holds `loadVirtualHosts()` and `loadApplication()`, which import the project's app modules (`virtual-hosts.js`, `node-registry.generated.js`, `app/app.js`, and core's build step) only when a command calls one, and `loadDeployKey()`, `loadBuildId()`, `loadConfigReader()`, and `loadSecretNames()`, which import core's `kixx/deploy-key/mod.js`, `kixx/utils/build-id.js`, `kixx/config/read-config.js`, and `kixx/config/secrets-manifest.js` the same way. Never use `instanceof` on something project code made or threw: match `error.name`.
- A command may require only what 7.0.0-alpha.2 exported, until `kixx-dev upgrade` exists: a project scaffolded from that version can't take a new core export. `devkit/test/conformance/project-tooling.test.js` fails when `REQUIRED_TOOLING_EXPORTS` names anything else.
- `devkit/test/import-hygiene.test.js` enforces both rules.
- No agent calls the Cloudflare API. The devkit's tests use the fake account in `devkit/test/helpers/fake-cloudflare-account.js`. Run `cloudflare provision`, `secrets`, `deploy`, and `deploy-key rotate` only with `--help`. The tests that run them against Cloudflare (`test-app/test/cloudflare/kixx-dev-provision.test.js` and `kixx-dev-deploy.test.js`) are the operator's to run.
- `kixx-dev routes` and `kixx-dev render` import a project's app code into the CLI's process, so try them only against a built project (`tmp/core-only`).
- This repository's root holds `kixx/plugin.json`, so from inside it `kixx-dev` finds the repository root as the project. Never run `kixx-dev generate`, `kixx-dev env create`, `kixx-dev add`, or `kixx-dev remove` here outside a built project (`tmp/core-only`, for example): `generate` would write five generated files at the repository root, and `env create` edits the project it finds. `add` and `remove` refuse here only because the root has no `kixx.lock.json`; keep it that way. Always pass the project directory.
- No runtime dependencies. Use `node:` built-ins, or vendor the code into `devkit/lib/vendor/` by following `docs/vendored-code.md` (and never edit vendored code in place).
- It must run on Node.js and Deno.
- Keep `package.json` and `deno.json` in sync. The version equals `kixx/plugin.json`'s and is changed only with `node tools/set-version.js <version>`, which writes every manifest that holds it (`devkit/test/conformance/versions.test.js` fails on drift). It never changes `OLDEST_SUPPORTED_PROJECT_VERSION`; decide that by hand. See `devkit/docs/packaging-and-runtimes.md`.
- Before a pack or publish dry run, stage the payload with `node tools/stage-devkit-payload.js`; `devkit/payload/` is git-ignored and never committed. Pack with `npm pack ./devkit`, never `npm pack devkit`.
- `node:child_process` is imported only by the modules listed in `devkit/test/import-hygiene.test.js`.
- Agents never publish or push tags: no `npm publish`, `npm dist-tag`, `npm trust`, or `deno publish` without `--dry-run`. `PUBLISHING.md` is the operator's runbook. The release workflow (`.github/workflows/release.yml`) calls `ci.yml` as its gate, so a new CI job is part of every release.
- `create-kixx/` is the `npm create kixx` wrapper. It depends on `kixx-dev` at exactly the same version, is linted by the root linter, and is tested in `devkit/test/conformance/create-kixx.test.js`.

**The project skeleton** is `devkit/templates/project/`: the hand-written files a new project is copied from. It is data to the devkit.

- Its files import core as `./kixx/...`. Never import, run, or lint one in place.
- It holds no `*.generated.js` file, no `example.env.secrets`, and no `kixx/` directory.
- Code in its `app/` and its `virtual-hosts.js` imports no `node:*` or `cloudflare:*` module and no adapter. Its entry points import exactly what `plugins/README.md` lists.
- Its config files hold only what has no default.
- `test/kixx/import-hygiene.test.js` enforces the import rules. List a new entry point there.

**Keep commands thin.** A command in `commands/` wires options and settings to one call into `devkit/lib/`, where the logic lives. Add a command by following `devkit/commands/README.md`. A command returns data and writes human text to its injected `output`; it never picks an exit code. Throw `UsageError` for anything the user can fix (see `devkit/docs/error-handling.md`). The `--json` envelope and the exit-code table are a stable interface: change them by addition only.

**Update what depends on the devkit.**

- When core's tooling entry or the Publishing API protocol changes, run `node devkit/run-tests.js devkit/test/conformance`.
- When a command's behavior or options change, update its page in `usage-docs/kixx-dev/`. When a command is added or becomes available, also update `usage-docs/kixx-dev/commands.md`, the command list in `devkit/README.md`, and `devkit/test/commands/tree.test.js`.
- The exit-code table is in three places that must agree: `devkit/lib/exit-codes.js`, `devkit/commands/README.md`, and `usage-docs/kixx-dev/commands.md`. Tests compare each of the two documents with the first.
- A change needing a new Deno permission must update the install commands in `devkit/README.md` and `usage-docs/README.md`, and the `kixx-dev` task in `devkit/deno.json`.

Commit Messages
---------------

When you write a commit message, follow these rules:

- Separate the subject line from the body with a single blank line.
- Limit the subject line to 50 characters (72 is the absolute hard limit).
- Capitalize the first letter of the subject line.
- Do not end the subject line with a period.
- Use the imperative mood in the subject line (e.g., "Fix bug," "Add feature," not "Fixed" or "Adds"). Test formula: It must complete the sentence: "If applied, this commit will [your subject line here]".
- Wrap the body text manually at 72 characters to prevent Git formatting issues.
- Use the body to explain what and why vs. how. Assume the code explains the how; the message must explain the context and reasoning.

Temporary Scratchpad
--------------------

Use the `tmp/` directory as a temporary scratchpad to:

- Download assets to disk
- Write temporary Python, Bash, or Node.js scripts
- Jot down ephemeral notes or anything you might want to persist for later.

Don't worry about cleaning up the `tmp/` directory. We periodically sweep it to clear out old files and sub-directories when it is not in use.

Helpful Tips
------------

When writing something intended for human consumption, (comment, commit message, reply to prompt) use as few words as possible. Get to the point. Less is more.

Let the reader of the code breathe. Add empty lines between logical blocks of code.

When working on a task, exploring local files, or experimenting with a proof-of-concept, lean toward writing Python, Bash, and Node.js scripts in the tmp/ directory to make your work more efficient. These scripts can be throwaway code and will often be more efficient than chaining tool calls.
