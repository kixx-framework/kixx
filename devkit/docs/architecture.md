Devkit Architecture
===================

Paths are relative to `devkit/`.

Layers
------

```
kixx-dev.js   the bin: call main() from cli.js; set the exit code
cli.js        main(argv): hand argv, the process streams, the registry, and the tooling loader to runCli(); exported as kixx-dev/cli
lib/run-cli.js  dispatch, help, parse, find the project, load settings and tooling, run the command, map errors to exit codes
commands/     wiring: parsed options + settings -> one library call -> output and returned data
lib/          all real logic, grouped by subsystem
```

`cli.js` and `kixx-dev.js` are the only modules that touch the process: `cli.js` passes `process.stdout`, `process.stderr`, and `process.stdin` to the runner, and `kixx-dev.js` sets `process.exitCode`. `create-kixx` calls the same `main()` through the `kixx-dev/cli` export. The runner, `lib/run-cli.js`, takes them as arguments, so tests run it in process. It owns dispatch, the single directory positional, finding the project, settings loading, the `--json` envelope, and error printing, with these modules:

| Module | Responsibility |
|---|---|
| `commands/index.js` | The registry: one flat map from command name (`dev`, `local create`) to class, placeholders included, and the `groups` descriptions |
| `lib/command-registry.js` | Resolves the leading words of a command line to a command, lists commands, and checks a registry's and a command's shape |
| `lib/command-positionals.js` | Required positionals and the trailing directory |
| `lib/render-help.js` | Help as data (`--help --json`) and as text rendered from that data |
| `lib/exit-codes.js` | The exit-code table and the mapping from a thrown error to a row |
| `lib/placeholder-command.js` | The factory for a command that is registered but not available, and `CommandNotAvailableError` |
| `lib/project/find-project.js` | Finds the project: the nearest directory at or above the start directory that holds `kixx/plugin.json`; `ProjectNotFoundError` |
| `lib/project/project-version.js` | The version gate: `OLDEST_SUPPORTED_PROJECT_VERSION`, reading the project's version as data, and `UnsupportedProjectVersionError` |
| `lib/project/load-project-tooling.js` | Imports the project's own tooling at run time; the only module with a dynamic `import()` |
| `lib/config-loader.js` | Merges the home and project settings layers for a project directory it is given |

A command module stays thin; logic shared or worth testing on its own goes in `lib/`. See `commands/README.md` for the contract.

Framework Logic Comes From the Project
--------------------------------------

The devkit holds no copy of the registry generator, the manifest rules, or the content compiler. A command that needs them declares `requiresTooling`, and the runner loads them from the project's own `kixx/` (`lib/project/load-project-tooling.js`):

- `kixx/tooling/mod.js`, passed as `tooling`;
- `kixx/adapters/node/tooling/lib/project-file-system.js`, for `createProjectFileSystem()`;
- `kixx/adapters/node/content-compiler/lib/file-system-content-source.js`, for `createFileSystemContentSource()`.

The same loader can also load the project's app, but only when a command asks. The bag a command is given holds two async functions, and neither imports anything until it is called:

- `loadVirtualHosts()` imports `virtual-hosts.js` and resolves the virtual host specifications. `routes` passes them to the project's `describeVirtualHosts()`. Nothing is booted.
- `loadApplication()` imports `node-registry.generated.js`, `app/app.js`, and core's `kixx/adapters/node/server/lib/build-node-application.js`, and resolves `{ registry, app, buildNodeApplication }`. `render` boots the app with it, in the CLI's process, without listening.

Four more lazy functions each reach a core module that is not part of the tooling entry. `loadDeployKey()` imports `kixx/deploy-key/mod.js` and resolves `{ generateDeployKey }`, for `deploy-key generate`. `loadBuildId()` imports `kixx/utils/build-id.js` and resolves `{ isValidBuildId }`, the rule a server checks its own `BUILD_ID` with; `publish` calls it only when it is given `--build-id`, and refuses an id the project's own function refuses before it does anything else. `loadConfigReader()` imports `kixx/config/read-config.js` and resolves `{ readConfig }`, and `loadSecretNames()` imports `kixx/config/secrets-manifest.js` and resolves `{ compareSecretNames }`, for the Cloudflare commands. A core function the tooling entry doesn't export is reached this way, because a project can't take a new tooling export before it is upgraded.

So the CLI runs project code in three ways: the app as a child process (`dev`, `local start`), the project's tooling in process (every `requiresTooling` command), and the app's own modules in process (`routes`, `render`). A command that only reads content, such as `check` or `generate`, never loads app code. Nor does the CLI's own process under `dev` and `local start`: they take only the path classifier from the tooling, and read the manifests as data.

So one `kixx-dev` works with every project version the gate allows, and what it generates or compiles is what that project's Kixx would. `kixx-dev generate` is the first command built this way: it calls the project's `writeProjectFiles()`.

- A project is supported when its `kixx/plugin.json` version has the major version of `OLDEST_SUPPORTED_PROJECT_VERSION` and is at least that version. The gate reads the manifest as data and runs before anything is imported.
- The loader is the only module with a dynamic `import()`. It imports eleven project modules: the three tooling modules, and the eight the six lazy functions name. It never imports an entry point. `test/import-hygiene.test.js` pins the list.
- Classes loaded from a project are not devkit classes. Match an error project code throws by `error.name`, never with `instanceof`.
- `test/conformance/project-tooling.test.js` builds a real project from the skeleton and this repository's core and runs `generate` against it.

`lib/` Subsystems
-----------------

| Directory | Used by | Responsibility |
|---|---|---|
| `lib/` (root) | everything | The runner and its modules (above), `cloudflare-config.jsonc` loading, `.env.<env>` parsing (quietly, quoting no line, for a file of secrets), terminal prompts, reading a secret value from a dotenv file, a masked prompt, or stdin, the only way one enters the devkit (`read-secret-value.js`), text wrapping, joining names for a sentence (`join-names.js`), the names of the two app config files (`config-file-names.js`), aligned tables (`format-table.js`), quoting a value in a command to paste (`quote-shell-argument.js`), the format of a next step and the code-fingerprint note, which the commands that edit a project's files share (`next-steps.js`), the `fileSystem` seam, running a child process and capturing its output as text or bytes (`run-process.js`), `UsageError`, hashing, token generation, and JavaScript parsing over vendored `acorn` (`parse-javascript.js`) |
| `lib/admin/` | `admin migrations`, `admin jobs`, `media upload` | Admin API client (the deploy key; an invite token for invite redemption), invite redemption, and the migrations logic: listing, running one batch, and turning the server's answers into refusals; and the same for jobs: listing jobs and schedules, showing one job, and retrying one. The answers every deploy-key request can meet are turned into refusals in one place, `translate-admin-api-error.js` |
| `lib/media/` | `media upload` | The upload (`upload-media.js`): checks every file on disk, sends each one, and collects the files the site refused |
| `lib/publishing/` | `publish`, `release list`, `release assign` | The publish pipeline (`run-publish.js`): every check of a publish in order, then the uploads, the Release, and the build assignment. The text `publish` prints when it ends (`render-publish-result.js`). A commit's files and code fingerprint, read with the project's own Kixx (`commit-fingerprint.js`). The object diff, the uploads, and the Release (`publish-content.js`). The history `release list` reads and prints (`list-history.js`). The rollback behind `release assign`, its search of a build's history, and its text (`run-rollback.js`). What a build write is refused for, and what a failed one leaves behind, for both pipelines (`build-refusals.js`). The Publishing API client (`publishing-api-client.js`): discovery, object uploads, Releases, builds, and build assignment. Capability negotiation (`negotiate-capabilities.js`), and turning a server's answer into the refusal a command throws (`translate-api-error.js`) |
| `lib/bundler/` | no command in this version | Crawls an app's static ES module graph and strips comments for upload, using `parse-javascript.js`. A graph that can't be bundled throws `BundleError`, which exits 23 |
| `lib/cloudflare/` | `cloudflare provision`, `secrets set`, `secrets rotate`, `deploy`, `deploy-key rotate` | Cloudflare API client and its errors (`errors.js`), the credentials (`cloudflare-credentials.js`), the binding name rule (`binding-names.js`), one environment's resources and every local check on them (`cloudflare-environment.js`), the provisioning pipeline and its steps (`provision/`), every secret write and the check that the Worker serves its newest version first (`worker-secrets.js`), `secrets set` and `rotate` (`set-worker-secret.js`), `deploy-key rotate` (`rotate-deploy-key.js`) and the key save it shares with provisioning (`deploy-key-save.js`), auth guidance (`cloudflare-auth-guidance.js`), the read of what a Worker serves (`readServedWorker()` in `worker-secrets.js`), the deploy pipeline (`run-deploy.js`) and the text of its result (`render-deploy-result.js`), and the parts of a Worker upload it sends: the packaged modules (`worker-modules.js`), the generated config module (`generated-config.js`), the bindings (`worker-bindings.js`), the Durable Object `exports` map (`durable-object-exports.js`), the upload's metadata and modules (`worker-upload.js`), and build ids (`build-id.js`) |
| `lib/content/` | `check`, `publish`, the runner, the publish pipeline | The content check over the project's compiler (`check-content.js`), which also builds its report from a compilation a caller already has (`buildCheckReport()`), and the text formatter for the compiler's problems (`format-problems.js`) |
| `lib/inspect/` | `routes`, `render` | The text formatter for a route table (`format-routes.js`), and the in-process boot, render, and shutdown of a project's app (`render-page.js`) |
| `lib/environments/` | `env create`, `env list`, `publish`, `release list`, `release assign` | The environment model. The rules for an environment's name, git branch, and site origin (`environment-name.js`); the resolver that turns a name into its branch, origin, and deploy key from the merged settings and the process environment, and the list `env list` prints (`resolve-environment.js`); reading and writing the project's own `.kixx/config.json` and `.kixx/secrets.json` alone, never the merged view (`project-settings.js`); the `.gitignore` rule that keeps `.kixx/` private but its `config.json` (`gitignore.js`); a deploy key's SHA-256 hash, which `test/conformance/deploy-key-hash.test.js` ties to core's (`deploy-key-hash.js`); and `env create` (`create-environment.js`), which records an environment there, adds it to `node-config.jsonc` and `cloudflare-config.jsonc`, creates its `.env.<name>`, and adds the `.kixx/` ignore rule. When it adds an environment to `cloudflare-config.jsonc`, it reads the project's installation and names each KV namespace and D1 database the installed plugins declare, through `lib/plugins/resource-config.js`; an environment the file already has is left as it is. It works out every file before it writes one, runs no git command, and never overwrites a recorded value |
| `lib/jsonc/` | `env create`, provisioning, `lib/plugins/` | `insertJsoncMember()` and `replaceJsoncValue()` (`edit-jsonc.js`): add one member to an object in JSONC text, or replace one member's value, and keep every comment and every other byte. It is a scanner over strings, comments, and punctuation, not a parser. The caller parses the text before and after with the project's own `parseJsonc()` and keeps the edit only when it made exactly that change |
| `lib/git/` | `publish`, through the publish pipeline; `lib/scaffold/git.js` | What a publish asks of the project's git repository (`repository.js`): where `HEAD` is, whether the working tree is clean, whether a commit is on the environment's branch on `origin`, whether it contains another commit, and a commit's tree as bytes. It reads local refs first and fetches only when the clone cannot answer, in complete and shallow clones, and never changes the working tree, the index, or a local branch. Also the refusals (`errors.js`) and the environment for a git command that must not prompt (`no-prompt-env.js`) |
| `lib/devserver/` | `dev`, `local` | Proxy server, app child process, and the restart rule: a changed path restarts the app when the project's own path classifier calls it code (`restart-rule.js`, `restart-trigger.js`) |
| `lib/local/` | `local` | Local instance files: names, paths, generated dotenv pair, `instance.json`, credentials, listing, removal, and seeding an instance over HTTP |
| `lib/project/` | the runner | Project discovery, the version gate, and the tooling loader (above) |
| `lib/scaffold/` | `new`; `tools/` | The flow of `new` (`create-project.js`), with each preset's list of plugins, and its refusals (`errors.js`), the project writer and name rule (`write-project.js`, `project-name.js`), and git and the package installer (`git.js`, `install-dependencies.js`); see `docs/scaffold-and-lockfile.md` |
| `lib/plugins/` | `add`; `remove`; `env create`; `new`, through `lib/scaffold/` | Installing plugins from the payload: which plugins an install takes, each one asked for and everything it depends on, in the project resolver's order (`plugin-closure.js`), and a plugin's files, read with their digests and written byte for byte (`plugin-files.js`); see `docs/scaffold-and-lockfile.md`. Installing a plugin into a project that exists (`addPlugin()` in `add-plugin.js`, behind `add`) and taking one out (`removePlugin()` in `remove-plugin.js`, behind `remove`; see "Check, Then Act" below for both), the two named refusals of each (`errors.js`), the project's file access with planned plugins laid over it or installed ones hidden, so the project's own tooling validates and renders an installation that is not on disk yet (`overlay-file-system.js`), and what a regeneration would do to each generated file (`project-files.js`). And the names of the Cloudflare resources that plugins declare (`resource-config.js`): `listPluginResources()` takes the KV namespaces, D1 databases, and maps of R2 buckets of every plugin from the project's installation, and `planResourceConfig()` plans the edit of `cloudflare-config.jsonc` that adds each one's name member (`namespaceName`, `databaseName`, or `bucketName`) to an environment's block, at the resource's config path, or at each member's path of a map of buckets. It adds only that member: a binding name comes from the plugin's manifest default, and provisioning records the id. The name is `<the environment's Worker name>-<suffix>`, or `<the app's name>-<suffix>` for a bucket every environment shares, by the rule in `lib/cloudflare/resource-names.js`, which provisioning uses for the name it suggests. It writes nothing; the caller writes the text |
| `lib/lockfile/` | the project writer | `kixx.lock.json`: computing and serializing it, reading it, comparing a directory's files with it, and editing one plugin's entries |
| `lib/payload/` | `new`, through `lib/scaffold/`; `lib/lockfile/` | The payload kixx-dev carries: core, plugins, themes, and the skeleton, read from the monorepo, an npm install, or JSR (`locate-payload.js`); see "The Payload" in `docs/packaging-and-runtimes.md` |
| `lib/vendor/` | — | Unmodified third-party code; not linted |

Settings
--------

Commands read three inputs, all as data:

- `.kixx/config.json` and `.kixx/secrets.json`: home layer (`~/.kixx/`) merged under the project layer (`<project>/.kixx/`), deeply frozen. A `null` in the project layer cancels an inherited value. Commands declare required keys with `requiredConfig` / `requiredSecrets`. They are loaded only for a command that declares `requiresProject`, after the project is found by its `kixx/plugin.json`; a project needs no `.kixx/` directory. A `secrets.json` that isn't valid JSON is reported by its path alone, because `JSON.parse()`'s message quotes the text near the error. An own `__proto__` key is skipped, and an own `constructor` key reads like any other.
  - The project's `.kixx/config.json` is tracked in git, and is the only file in `.kixx/` that is. It holds the environment map: `app.environments.<env>.branch` and `app.environments.<env>.origin`. `production` maps to `main` when no branch is recorded.
  - A command resolves an environment with `resolveEnvironment()` and its deploy key with `resolveDeployKey()` (`lib/environments/resolve-environment.js`), never by reading the settings itself. The deploy key comes from the `KIXX_DEPLOY_KEY` environment variable, else `app.environments.<env>.deployKey` in the merged secrets. There is no command-line flag for it.
  - A command that records a setting writes the project's file alone, through `lib/environments/project-settings.js`: the merged view includes the home layer, which a teammate and a CI checkout don't have. `cloudflare provision` is the only writer of the project's `.kixx/secrets.json` (a deploy key it generates, at `app.environments.<env>.deployKey`), and records a workers.dev site origin in `.kixx/config.json`.
  - The Cloudflare credentials: the API token from `CLOUDFLARE_API_TOKEN`, else `cloudflare.apiToken` in the merged secrets; the account id from `CLOUDFLARE_ACCOUNT_ID`, else the top-level `accountId` of `cloudflare-config.jsonc` (`lib/cloudflare/cloudflare-credentials.js`).
  - `development` is the local environment: it has no branch, no site origin, and no deploy key, and `resolveEnvironment()` refuses it.
- `cloudflare-config.jsonc`: read by `lib/cloudflare-config-loader.js`. The runner does not load it. `cloudflare provision`, `secrets set`, and `secrets rotate` read it through `readCloudflareEnvironment()` (`lib/cloudflare/cloudflare-environment.js`), which merges `environments.<env>` over the manifests' Cloudflare defaults with the project's own `readConfig()` and checks every value it uses. Provisioning edits it in place to record KV namespace ids, D1 database ids, and the account id, keeping every comment (`lib/cloudflare/provision/cloudflare-config-edit.js`). `env create` reads it and `node-config.jsonc` as text, to add an environment's block to each (`lib/environments/create-environment.js`), and adds the names of the installed plugins' KV namespaces, D1 databases, and R2 buckets to the block it adds (`lib/plugins/resource-config.js`).
- `.env.<env>`, `.env.<env>.secrets`, and `example.env.secrets`: `example.env.secrets` names the secrets the Cloudflare commands set; `cloudflare provision` reads required secrets' values from the git-ignored `.env.<env>.secrets`, and `secrets set` and `rotate` read one from `--dotenv` (`lib/read-secret-value.js`), quietly, quoting no line. `local create` reads `example.env.secrets` and `example.env`, and `env create` copies `example.env` to a new environment's `.env.<name>`.

The registry holds the whole command tree. The commands that are not built yet are placeholders, registered from the factory with no module. The v6 `admin`, `app`, and `cloudflare` command modules, and `local seed` and `local publish`, are removed; their logic stays in `lib/` for the commands that replace them.

User-facing docs for these files are in `../usage-docs/kixx-dev/configuration.md`.

Check, Then Act
---------------

Pipelines that change remote state check every precondition before writing anything locally or remotely. `lib/cloudflare/provision/provision-environment.js` makes every local check and every Cloudflare read, and decides each change, before its first write. Keep new pipelines in that order, so a failed run leaves nothing half done.

`lib/plugins/add-plugin.js` changes only project files, and keeps the same order. `addPlugin()` reads and plans everything, and each step may refuse, before its first write:

1. The lockfile, then the version check: the payload's version must equal the version in the project's `kixx/plugin.json`, because the payload holds one version of every plugin. Then the name is looked up in the payload.
2. The project as it is: its installation, read by its own `readInstallation()`. Then the plugins to take (`plugin-closure.js`), and each one's state. A plugin is installed when the lockfile records it and `plugins/<name>/plugin.json` is a file; it is then left alone, and none of its files is read. Any other `plugins/<name>/` that exists is refused, whatever it holds. Otherwise every file of the plugin is read from the payload.
3. The pre-flight: the project's `readInstallation()` and `renderProjectFiles()` over the overlay, which shows them the manifests of the plugins to install. A project error (`isProjectError()` in `lib/exit-codes.js`) becomes `PluginNotInstallableError`, with the validator's problems; anything else is rethrown.
4. The plans: the resource names for every environment of `cloudflare-config.jsonc` when the project has that file (`planResourceConfig()`), the lockfile with `setLockfilePlugin()` for each plugin to install, and each generated file's action.
5. The writes: the plugin files, dependencies first; the generated files, through the project's `writeProjectFiles()`; `cloudflare-config.jsonc`; and `kixx.lock.json` last, so the lockfile records a plugin only when its install finished.

It catches no write error and undoes nothing. A run that fails in step 5 leaves a `plugins/<name>/` the lockfile doesn't record, which the next run refuses in step 2: the developer deletes the directory and runs it again. It never compares a directory's files with the payload's, and never completes or overwrites one. The result lists what the plugins declare and what is left to do (`nextSteps`, `warnings`) as data; the function prints nothing. `commands/add.js` is its one caller: it locates the payload, calls it, and prints the result.

`lib/plugins/remove-plugin.js` is the reverse, and the same order matters more: its first write deletes a directory, which nothing here can undo. `removePlugin()` needs no payload and makes no version check. Before it deletes anything:

1. The lockfile. Then the name: it must be a directory directly under `plugins/`, or a plugin the lockfile records. A path is built only from a name the directory listing returned, so no name reaches outside `plugins/`.
2. The project as it is: its installation, read once by its own `readInstallation()`. A project error is rethrown as it is, so a project with an invalid manifest removes nothing, with `force` too. Any other plugin whose manifest names this one in `dependencies` refuses with `PluginInUseError`, which `force` never overrides.
3. The edit check, when the directory exists: `verifyLockfile()` over `plugins/<name>`. A changed, missing, or added file refuses with `PluginFilesEditedError` unless `force` is given. Dotfiles are not looked at. A plugin the lockfile doesn't record is the developer's own: every file of it counts as added.
4. The pre-flight: the project's `renderProjectFiles()` over the overlay with the plugin hidden. It gives each generated file's action, and it is the last check before the deletion.
5. The report: both config files, parsed with the project's `parseJsonc()`, and what the plugin's manifest declared, read from the installation of step 2 while the plugin was still part of it. Then the lockfile, with `removeLockfilePlugin()`.
6. The writes: `plugins/<name>/` is deleted, and `plugins/` when that leaves it empty; the generated files, through the project's `writeProjectFiles()`; and `kixx.lock.json` last, only when it changed.

It edits no config file, and deletes no data, no Cloudflare resource, and no secret: `remains` lists what the plugin leaves, with the names and ids each environment of `cloudflare-config.jsonc` records. It catches no write error and undoes nothing. A run that fails after the deletion leaves a lockfile that still records the plugin, so the next run finds it by name, skips the edit check, and finishes; its `remains` lists are empty, because the manifest is gone. `commands/remove.js` is its one caller.

`lib/publishing/run-publish.js` is the publish pipeline, and its order is its design:

1. Local checks, which cost nothing: the git repository, a clean working tree, the content compiles, every compiled file is in the commit, and the commit is on the environment's branch on the git remote `origin`.
2. Reads of the server: capability negotiation (the first request), the commit of the live Release, the target build's code, the server's limits, and which objects it lacks.
3. The writes: the uploads, the Release, and the build assignment.

Nothing is asked of the server before step 1 passes, and nothing is written before step 2 passes. A dry run stops after step 2, so it throws what the real run would. Every collaborator is an argument (the project's tooling, the functions of `lib/git/repository.js`, and the client), so a unit test drives each path with stand-ins. See "Partial success" in `docs/error-handling.md` for a failure in step 3.

The pipeline is exported as the steps it is made of, so another command can put work between them: `prepareCommit()` (the local checks), `connectToSite()` (the negotiation and the read of the running build's pointer; it throws `UnsupportedServerError` untranslated), and `publishPreparedCommit()` (the remaining checks and the writes). `runPublish()` is the three in order. `checkContainsLiveCommit()` is the "contains the live commit" check and its override, on its own. A pre-stage of the Release the running build already serves sends the reason `carry-forward`; everything else sends `publish`.

`lib/cloudflare/provision/provision-environment.js` is the provisioning pipeline. Its phases: local checks (`readCloudflareEnvironment()`), Cloudflare reads, the last refusals and decisions, Cloudflare writes, then project files. Each resource is a step whose plain functions the pipeline calls directly (`kv-namespaces.js` decides, creates, and lists the ids to record, and `d1-databases.js` does the same for D1 databases, listing the account's databases only when a plugin declares one; `r2-buckets.js` asks for each bucket by name and creates the missing ones, and records nothing, since a bucket has no id; `durable-objects.js` only reports; `worker.js` decides which secrets to set, saves a generated deploy key, and uploads the placeholder Worker or makes the one secret write; `workers-dev.js` reads the account's workers.dev subdomain first, enables the Worker's, and records a workers.dev site origin; `custom-domain.js` finds the host's zone, refuses another Worker's host or one with DNS records, and attaches it); there is no registry of steps. `render-provision-result.js` turns the result into the command's text. The secret values are read last, after every check and every read, and a generated deploy key is saved before the first Cloudflare write, so a failed run never loses it. The edit of `cloudflare-config.jsonc` is planned with stand-in ids before the first write, so a file it can't edit is refused first, and made with the real ids at the end. It holds no state of its own: a re-run reads everything back from Cloudflare, adopts a namespace, database, or bucket a failed run created by its name, and makes no write when nothing is missing.

`lib/cloudflare/run-deploy.js` is the deploy pipeline. It composes the publish pipeline's three steps with the Worker upload, in ten numbered steps, and nothing is written to Cloudflare or the Publishing API before step 9:

1. The options and settings, then the local checks of a publish (`prepareCommit()`), then the upload plan: the cheap refusals, the generated config file, and the bundle.
2. Cloudflare reads: what the Worker serves (`readServedWorker()`), its secret names against the project's declared ones, and the account's Durable Object namespaces.
3. The mode. `content`: the running build runs this commit's code, so only the content is published. `code`: the content is staged under a new build id through the running build, then the code is uploaded. `code-first`: the Worker has no Kixx build yet, or the deployed app speaks another Publishing API, so the code is uploaded, the pipeline waits for the new build to answer, and the content is published through it. With `allowDowntime` (`--allow-downtime`), a running build that gives no usable answer (no answer, an overload, or a 5xx; never a refused deploy key or another 4xx) is a third `code-first` case, `window: 'recovery'`, and `readServedWorker()` reads a Worker that serves one older version at 100% (a rollback) instead of throwing exit 22: the build is the served version's, the secret names the newest version's. The result's `recovery` field says which of the two happened.
4. The writes, in the mode's order. The one Cloudflare write is `uploadScript()` with `bindingsInherit: 'strict'`, sent once.

`commands/deploy.js` is its one caller. It checks `--force` and `--reason`, passes `--allow-downtime` on, hands the pipeline the settings as they are, prints the content report or the bundle diagnostics when the pipeline throws one, and prints the result (`render-deploy-result.js`).

A failed upload says what Cloudflare said and what is live, also when Cloudflare refused the token for that one request. In `code-first`, any failure after the upload is a `DeployIncompleteError` (exit 24): the code is live without content, and a second run finishes as a `code` deploy. Its unit tests drive it with `test/helpers/deploy-scenario.js`, which ties the fake Cloudflare account to a fake Publishing API site (`test/helpers/fake-publishing-site.js`), so the site runs the build the account's Worker serves.

`commands/publish.js` calls `runPublish()`, and it adds a step 0 of its own: the options and the settings. It checks `--force` and `--reason` (`lib/publishing/force-reason.js`, which `deploy` shares), then `--build-id` with the project's own `isValidBuildId()` (`lib/publishing/check-build-id.js`), then resolves the environment, its site origin, and its deploy key, and only then makes the client and calls `runPublish()`. So a mistake in an option or a setting costs no git command and no request.

`lib/publishing/run-rollback.js` is the other pipeline that writes to a build, behind `release assign`. It is a pointer-only rollback, and it takes no git functions and no project directory:

1. Reads of the server: capability negotiation, the build the server runs, and, unless that build already serves the Release, the build's Activations, newest first, until one names the Release (`findLastActivationOf()`, at most ten pages of 100).
2. The one write: a content-only publish with the reason `rollback`. It sends the commit of that Activation and the build's own recorded code fingerprint.

So a rollback goes back only to a Release the running build has served. The Activation is the server's record that the Release passed that build's code check, which is why nothing is fetched or fingerprinted. Don't add a fallback to the commit in a Release's own provenance: a Release keeps the commit it was first published from, which can be older than the code the build runs. `commands/release/assign.js` adds the warning that git is then ahead of the site.

`lib/publishing/list-history.js` only reads: the 20 newest Releases, and the 20 newest Activations of the running build. The page size is a constant, not an option.

Both pipelines make the refusals about a build (`BuildNotFound`, `BuildCodeUnknown`, and for a publish the two about its commit's code) with the functions of `lib/publishing/build-refusals.js`, and hand a failed build write to its `describeAssignmentFailure()`. `rollback: true` picks the words of a rollback.

Compatibility With the Kixx Library
-----------------------------------

The devkit talks to a Kixx application over wire formats and reads files in the application's dialects. It takes framework logic from the project (above).

The two config dialects come from the project's tooling, and the devkit holds no parser for either:

| Dialect | Parser, from the project's `kixx/tooling/mod.js` | Devkit code that takes it as an argument |
|---|---|---|
| JSONC (`node-config.jsonc`, `cloudflare-config.jsonc`) | `parseJsonc()` | `loadCloudflareConfig()` and `readCloudflareConfigFile()` in `lib/cloudflare-config-loader.js`, and through them `readCloudflareEnvironment()` in `lib/cloudflare/cloudflare-environment.js`; `createEnvironment()` in `lib/environments/create-environment.js` and `planResourceConfig()` in `lib/plugins/resource-config.js`, which parse a file before and after they edit it |
| `example.env.secrets` | `parseSecretsManifest()` | `readSecretsManifest()` in `lib/read-secrets-manifest.js`, and through it `lib/local/instance-env.js` and `lib/cloudflare/cloudflare-environment.js` |

`readSecretsManifest()` resolves core's three lists (`required`, `optional`, `requiredOutsideDevelopment`), refuses a name the deployment tool owns, and turns the parser's `OperationalError` into a `UsageError` that names the file. It removes the text of every line of the file from that message, because a malformed line may be a pasted secret and the parser of a 7.0.0-alpha.2 core quotes it (later cores quote nothing from the file). A local instance (`ENVIRONMENT=local`) and the Worker version pipeline both treat the names required outside development as required.

Unit tests pass the stand-ins in `test/helpers/fake-parsers.js`; `test/conformance/project-tooling.test.js` runs the same code with core's real parsers.

The content contract comes from the project too. `lib/publishing/` holds no addressing, no content layout, and no manifest builder:

| What | Where it comes from | Devkit code that takes it as an argument |
|---|---|---|
| The content objects, with each one's `hash` and `size`, the Release manifest, and the report | `compileProjectContent()` | `runPublish()`, and through it `compareContent()` and `storeContent()` |
| The bytes of an object's upload | `serializeContentObject()` | `storeContent()` |
| The content contract version and the addressing format the compiler writes | The project's Kixx (`CONTENT_CONTRACT_VERSION` and `ADDRESSING_FORMAT` from `kixx/tooling/mod.js`), read by `readContentContract()` and passed as `{ contentContractVersion, addressingFormat }` | `negotiateCapabilities()` |
| A commit's files, from the bytes of `git ls-tree -r -z` | `parseGitLsTree()` | `readCommitCode()` in `lib/publishing/commit-fingerprint.js` |
| A commit's code fingerprint | `computeCodeFingerprint()`, with the content roots of `readInstallation()` and `listPluginContentRoots()` | `readCommitCode()` |
| Whether a value is a commit id | `isValidGitObjectId()` | `runPublish()`, for the live commit a server reports, before it becomes a git argument |
| The generated files' text, without writing one | `renderProjectFiles()`, with `readInstallation()` over the same file access | `addPlugin()` in `lib/plugins/add-plugin.js` and `removePlugin()` in `lib/plugins/remove-plugin.js`, which hand `renderProjectFiles()` an overlay of the project's files: with the plugins to install laid over it, or the plugin to remove hidden |

- `storeContent()` sends `compilation.release.manifest` as it is. A compilation with problems has no Release: `runPublish()` throws `ContentCheckFailedError` with the report `check` builds, before any request.
- The devkit holds no fingerprint format. It sends a fingerprint as the project's function returned it, and compares two only for equality.
- The two contract values are constants, and the loader's `REQUIRED_TOOLING_EXPORTS` holds only functions. So `readContentContract()` checks them where they are first used, and a project that lacks one exits `3`.
- `lib/publishing/negotiate-capabilities.js` pins one version, `BUILD_ASSIGNMENT_PROTOCOL_VERSION`, because it describes the requests the devkit's own client sends. It refuses, before any write, a server whose protocol, content contract, or addressing format differs. Bump the pin with the client when the server's protocol changes.
- `lib/publishing/publishing-api-client.js` owns the wire format, and nothing above it knows HTTP. It checks the shape of a build write before sending it and infers nothing: the caller says whether a write is a `prestage` or a `publish`. It decides nothing about what an answer means to the user either. It throws one class, `PublishingApiError`, and `translateApiError()` turns the answers a user can act on into refusals (see `docs/error-handling.md`).
- `lib/publishing/run-rollback.js` holds no rule for what a Release id looks like. The id is a content address, which is the project's Kixx's to define, so an id that names no Release ends where an id the build never served does: at the search of the build's Activations.
- `test/conformance/publish-pipeline.test.js` runs `runPublish()` as a command would: in a real project that is a git repository with a bare `origin` on disk, with the project's own tooling, the real `lib/git/repository.js`, and the real client over a recording `fetch` with canned answers. It checks that the fingerprint equals what core computes for the same commit, that core's validators accept the manifest, the provenance, and the build write of both intents, that every upload has the size the manifest gives it, and that a content file git ignores is refused. It also checks the protocol pin against core's.

The devkit keeps no port of a core module. Don't add one: take the function from the project's tooling as an argument, pass a stand-in in the unit test, and prove the real one in `test/conformance/`.

The Worker bundler's comment stripper (`lib/bundler/strip-comments.js`, over `lib/parse-javascript.js` and vendored acorn) is not a port. It needs the parsed module to find imports, which core's `stripJavaScriptComments()` does not return, and it writes different bytes for a comment: a comment that holds line breaks keeps exactly those, so line numbers hold, and any other comment becomes one space, so the tokens on either side of it stay apart.
