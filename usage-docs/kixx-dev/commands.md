# Commands

Every `kixx-dev` command, what works in this version, and the parts every
command shares: `--help`, `--json`, and the exit codes.

```sh
kixx-dev <command> [options] [...args]
```

Put the command name first. A name is one word (`dev`) or two (`local list`),
and both words of a two-word name go together, before the command's options:
`kixx-dev local list --target ../instances`, not
`kixx-dev local --target ../instances list`.

## Commands that work

| Command | What it does |
| --- | --- |
| `new` | Creates a project, commits it, and installs its dev dependencies. See [new.md](new.md). |
| `add` | Installs a plugin, and every plugin it depends on, into your project. See [add.md](add.md). |
| `remove` | Removes a plugin's code from your project, and lists what it leaves: config sections, stored data, Cloudflare resources, and secrets. See [remove.md](remove.md). |
| `generate` | Rewrites your project's generated files from its manifests. See [below](#generate). |
| `dev` | Runs your app locally and restarts it after code changes. See [dev.md](dev.md). |
| `local create` | Creates a throwaway local instance. See [local.md](local.md). |
| `local start` | Runs a local instance. |
| `local list` | Lists local instances. |
| `local destroy` | Deletes a stopped local instance. |
| `check` | Checks your content and lists every problem and every page. See [check.md](check.md). |
| `routes` | Lists your project's routes without starting your app. See [routes.md](routes.md). |
| `render` | Prints the HTML your working tree renders for one page. See [render.md](render.md). |
| `env create` | Sets up an environment in your project's files: its git branch and site origin, its config sections, and its `.env` file. See [env.md](env.md). |
| `env list` | Lists your environments, each with its git branch and its site origin. See [env.md](env.md). |
| `cloudflare provision` | Creates or verifies everything an environment needs on Cloudflare: its Worker, KV namespaces, D1 databases, R2 buckets, secrets, workers.dev, and custom domain. See [cloudflare.md](cloudflare.md). |
| `secrets set` | Adds or replaces one of your app's secrets on an environment's Worker, with the value from stdin, a prompt, or a dotenv file. See [secrets.md](secrets.md). |
| `secrets rotate` | Replaces a secret the Worker already has. See [secrets.md](secrets.md). |
| `deploy-key generate` | Makes a new deploy key and its hash, and shows the key once. See [deploy-key.md](deploy-key.md). |
| `deploy-key rotate` | Replaces an environment's deploy key on Cloudflare: saves a new key in `.kixx/secrets.json` and sets its hash on the Worker. See [deploy-key.md](deploy-key.md#kixx-dev-deploy-key-rotate). |
| `publish` | Publishes your content to an environment's running site, or stages it for a build. See [publish.md](publish.md). |
| `deploy` | Deploys the checked-out commit to an environment on Cloudflare: its code and its content together. Publishes content only when the code has not changed. See [deploy.md](deploy.md). |
| `release list` | Shows what has been published to an environment and what its site is serving. See [release.md](release.md). |
| `release assign` | Emergency rollback: points the running site back at a Release it served before. See [release.md](release.md). |
| `media upload` | Uploads images to an environment's site as its media, with the deploy key, and prints the path of each one. See [media.md](media.md). |
| `admin migrations` | Lists the migrations an environment's app declares, and runs one batch of one, with the deploy key. See [admin.md](admin.md). |
| `admin jobs` | Lists an environment's background jobs and schedules, shows one job, and retries a failed one, with the deploy key. See [admin.md](admin.md#background-jobs). |

## Commands that are not available in this version

These commands are registered, so `kixx-dev --help` lists them and each one
has `--help`. They are not built yet. Running one prints a message and exits
`4`.

| Command | What it will do |
| --- | --- |
| `upgrade` | Upgrade vendored code |
| `agents sync` | Regenerate harness files |
| `local seed` | Create the root admin of a local instance |
| `local publish` | Publish content to a local instance |
| `admin invite` | Invite an admin, with the deploy key |
| `admin reset` | Reset an admin, with the deploy key |

The commands of Kixx 6 (`kixx dev start`, `kixx app publish`, the
Cloudflare Worker commands, and the old `kixx admin` commands) are
gone. They have no alias.

## `generate`

```sh
kixx-dev generate [directory]
```

Rewrites the five generated files at the top of your project:

- `node-registry.generated.js`
- `cloudflare-registry.generated.js`
- `cloudflare-durable-objects.generated.js`
- `routes.generated.js`
- `example.env.secrets`

Run it after you change a manifest: `kixx/plugin.json`, a plugin's
`plugin.json`, or `app/app.json`. Commit what it writes. Never edit a
generated file by hand; the next run replaces it.

`generate` uses the generator in your project's own `kixx/` directory, so
the files are what your project's version of Kixx expects. It writes nothing
when a manifest is invalid: it prints each problem and exits `2`.

```
$ kixx-dev generate
wrote /home/you/my-site/node-registry.generated.js
wrote /home/you/my-site/cloudflare-registry.generated.js
wrote /home/you/my-site/cloudflare-durable-objects.generated.js
wrote /home/you/my-site/routes.generated.js
wrote /home/you/my-site/example.env.secrets
```

## Where a command runs

`add`, `remove`, `generate`, `dev`, `check`, `routes`, `render`, `publish`,
`deploy`, and the `local`, `env`, `cloudflare`, `secrets`, `deploy-key`,
`release`, and `admin` commands need a Kixx project. (`new` doesn't: it runs
anywhere, and its `<dir>` is where the project goes.) Run them anywhere
inside your project, or pass a directory in the project as the last
argument:

```sh
kixx-dev dev ../my-site
```

See [configuration.md](configuration.md#how-a-project-is-found) for how the
project is found and which project versions are supported.

An option value that starts with a dash needs the `=` form, as in
`--target=-dir`. Otherwise `kixx-dev` reads it as a flag and exits `2`.

## `--help`

`kixx-dev --help` lists every command. `kixx-dev local --help` lists the
`local` commands. `kixx-dev <command> --help` shows one command's arguments
and options. Help works anywhere, inside a project or not.

```
$ kixx-dev generate --help
Usage: kixx-dev generate [options] [directory]

  Rewrite the project's generated files from its manifests: the registries, the
  routes, and example.env.secrets. Run it after you change kixx/plugin.json, a
  plugin's plugin.json, or app/app.json, and commit what it writes.

Arguments:
  directory  A directory in the project; defaults to the current directory

Options:
  -h, --help     Show this help
  -v, --version  Print the kixx-dev version
      --json     Write the result to stdout as one JSON object
```

`kixx-dev --version` prints the version.

## `--json`

Every command takes `--json`, for scripts and agents. With it:

- stdout holds exactly one line: one JSON object, then a newline.
- Everything written for a person goes to stderr.
- The exit code is the same as without `--json`.

The object has one of two shapes.

**Success.** `data` holds the command's result. It is `{}` when the command
has nothing to report.

```json
{ "ok": true, "command": "<name>", "data": { } }
```

**Failure.** `error.code` is a stable name, `error.exitCode` is the process
exit code, and `error.message` is the text a person would have read.

```json
{ "ok": false, "command": "<name>", "error": { "code": "<name>", "exitCode": 2, "message": "..." } }
```

`command` is the command's name, or `null` when no command was found (for
example `kixx-dev --version --json`, or a name that does not exist). An error
may carry more fields beside the three above:

- When a manifest is invalid (`error.code` is `ValidationError`),
  `error.problems` lists each problem as `{ "message", "source" }`.
- When content has problems (`error.code` is `ContentCheckFailed` or
  `ContentProblems`), `error.problems` lists each problem as
  `{ "code", "message", "filepath" }`. A problem in a page's own files also has
  `page`, and some codes add fields of their own.
- When one page could not be rendered (`error.code` is `ContentProblems`),
  `error.pathname` is that page.

A failure may also carry `data` beside `error`, when the command has a result
to return anyway. A failed content check does: see [check.md](check.md#--json).
So does a publish that is refused: see [publish.md](publish.md#--json).
So does a rollback that is refused: see [release.md](release.md#--json).

New fields may be added to these objects. Fields are not removed or renamed.

A command that runs until you stop it (`dev`, `local start`) writes its one
object when it ends: `data` is `{ "port", "environment" }`. Until then stdout
is silent, and your app's output goes to stderr.

### An example of each outcome

The examples below are real output, with the project's directory shown as
`/home/you/my-site`.

A command that finished (exit `0`):

```
$ kixx-dev generate --json 2>/dev/null
{"ok":true,"command":"generate","data":{"projectDirectory":"/home/you/my-site","files":["node-registry.generated.js","cloudflare-registry.generated.js","cloudflare-durable-objects.generated.js","routes.generated.js","example.env.secrets"]}}
```

A mistake you can fix (exit `2`):

```
$ kixx-dev dev --port abc --json
{"ok":false,"command":"dev","error":{"code":"UsageError","exitCode":2,"message":"The --port value must be an integer from 0 to 65535 (got \"abc\")"}}
```

A command name that does not exist (exit `2`):

```
$ kixx-dev frobnicate --json
{"ok":false,"command":null,"error":{"code":"UsageError","exitCode":2,"message":"The command \"frobnicate\" does not exist. Run \"kixx-dev --help\" for the list."}}
```

Not inside a Kixx project (exit `3`), run here from `/home/you`:

```
$ kixx-dev generate --json
{"ok":false,"command":"generate","error":{"code":"ProjectNotFound","exitCode":3,"message":"/home/you is not inside a Kixx project: no directory at or above it holds kixx/plugin.json. Run this command inside a project, or pass the project's directory."}}
```

A command that is not available in this version (exit `4`):

```
$ kixx-dev admin invite --json
{"ok":false,"command":"admin invite","error":{"code":"CommandNotAvailable","exitCode":4,"message":"The \"admin invite\" command is not available in this version of kixx-dev."}}
```

A content check that found a problem (exit `10`). The failure carries
`data` beside `error`: the same full report a passing check returns.

```
$ kixx-dev check --json 2>/dev/null
{"ok":false,"command":"check","error":{"code":"ContentCheckFailed","exitCode":10,"message":"Content check failed: 1 problem. Fix it and run \"kixx-dev check\" again.","problems":[{"code":"template-syntax-error","filepath":"pages/about/page.html","message":"Failed to close block opened in pages/about/page.html on line 1","line":1,"page":"/about"}]},"data":{"problemCount":1,"problems":[{"code":"template-syntax-error","filepath":"pages/about/page.html","message":"Failed to close block opened in pages/about/page.html on line 1","line":1,"page":"/about"}],"pages":[{"pathname":"/","problems":[]},{"pathname":"/about","problems":[{"code":"template-syntax-error","filepath":"pages/about/page.html","message":"Failed to close block opened in pages/about/page.html on line 1","line":1,"page":"/about"}]}],"unmatchedFiles":["templates/README.md"]}}
```

The version:

```
$ kixx-dev --version --json
{"ok":true,"command":null,"data":{"version":"7.0.0-alpha.0"}}
```

### Help as data

`--help --json` returns help as data instead of text.

- `kixx-dev --help --json`: `data` is `{ "version", "commands", "exitCodes" }`.
  Each command is `{ "name", "description", "available" }`, and each exit code
  is `{ "code", "name", "meaning" }`.
- `kixx-dev local --help --json`: `data` is
  `{ "group", "description", "commands" }`.
- `kixx-dev <command> --help --json`: `data` describes the command.

```
$ kixx-dev generate --help --json
{"ok":true,"command":"generate","data":{"name":"generate","available":true,"description":"Rewrite the project's generated files from its manifests: the registries, the routes, and example.env.secrets. Run it after you change kixx/plugin.json, a plugin's plugin.json, or app/app.json, and commit what it writes.","usage":"kixx-dev generate [options] [directory]","positionals":[{"name":"directory","description":"A directory in the project; defaults to the current directory","required":false}],"options":[],"requiredConfig":[],"requiredSecrets":[],"requiresProject":true}}
```

Each entry of `options` is
`{ "name", "short", "type", "multiple", "default", "description" }`. `short`
and `default` are `null` when the option has none. `available` is `false` for
a command that is not built yet.

## Exit codes

Each number means the same thing for every command.

| Code | Name | Meaning |
| --- | --- | --- |
| `0` | `Success` | The command finished. |
| `1` | `UnexpectedError` | An unexpected error: a defect, printed with its stack. |
| `2` | `UsageError` | A mistake the user can fix. The message is printed with no stack. |
| `3` | `ProjectNotFound` | The command needs a Kixx project and was not run inside one. |
| `3` | `UnsupportedProjectVersion` | This kixx-dev does not support the project's Kixx version. |
| `4` | `CommandNotAvailable` | The command is not available in this version of kixx-dev. |
| `10` | `ContentCheckFailed` | The content check found problems. |
| `11` | `DirectoryNotEmpty` | The directory to create a project in already holds files. |
| `12` | `GitNotReady` | git is not installed, or has no commit identity. |
| `13` | `InstallFailed` | The project was written and committed, but installing its dev dependencies failed. |
| `14` | `PushFailed` | The project was written and committed, but pushing it to the repository failed. |
| `15` | `WorkingTreeDirty` | The working tree differs from the commit: uncommitted, untracked, or git-ignored files would be published. |
| `16` | `CommitNotPushed` | The commit is not on the environment's branch on origin. |
| `17` | `LiveCommitNotContained` | The commit does not contain the commit of the environment's live Release. |
| `18` | `CodeFingerprintMismatch` | The commit's code differs from the build's code. |
| `19` | `BuildCodeUnknown` | The build has no code recorded. |
| `20` | `BuildCodeMismatch` | The build id already names other code. |
| `21` | `BuildNotFound` | The build has no Release assigned yet. |
| `22` | `WorkerVersionNotDeployed` | The Worker's newest version is not the one it serves, so a secret change would put that version live. |
| `23` | `BundleFailed` | The Worker's modules can't be bundled. |
| `24` | `DeployIncomplete` | The code was deployed, but its content was not assigned: pages answer 503 until the deploy is run again. |
| `25` | `MigrationNotFound` | The environment's app declares no migration with that id. |
| `26` | `MigrationConflict` | The migration's ledger refused the batch: it is already applied, its stored cursor is invalid, or another run advanced it first. |
| `27` | `MigrationFailed` | A batch of the migration failed on the server. After a real batch, the ledger records it as failed. |
| `28` | `KixxVersionMismatch` | This kixx-dev and the project's Kixx are different versions, so it can't install a plugin in the project. |
| `29` | `PluginNotInstallable` | The project's own Kixx refused the plugin: the installation with it added is not valid. |
| `30` | `PluginInUse` | Another installed plugin depends on the plugin, so it can't be removed. |
| `31` | `PluginFilesEdited` | The plugin's files differ from kixx.lock.json, so removing it needs --force. |
| `32` | `MediaRejected` | The site refused one or more files as media: too large, or not an allowed image type. |
| `33` | `JobNotFound` | The environment's queue holds no job with that id. |
| `34` | `JobConflict` | The job can't be retried: it is not failed, or an active job holds its key or its schedule. |

The name is the `error.code` of the `--json` object, with one exception: an
exit `2` may carry a more specific code, such as `ValidationError` for an
invalid manifest. Check `error.exitCode` to tell the kind of failure, and
`error.code` to tell which one.

`publish`, `release list`, and `release assign` give five of their exit `2`
failures a code of their own, because a script handles each one differently
(`admin migrations` and `admin jobs` give the same codes to the same
failures, but `GitFetchFailedError` and `BuildPointerConflictError`):

| `error.code` | What happened |
| --- | --- |
| `GitFetchFailedError` | git could not fetch from the git remote `origin`. Worth trying again. |
| `ServerUnreachableError` | The site could not be reached. Worth trying again. |
| `ServerOverloadedError` | The site stayed overloaded. Worth trying again later. |
| `DeployKeyRejectedError` | The site refused the deploy key. Trying again with the same key can't help. |
| `BuildPointerConflictError` | Someone else published while the command ran. |

See [publish.md](publish.md#when-a-publish-is-refused) and
[release.md](release.md#when-a-rollback-is-refused) for what to do about
each.

`cloudflare provision`, `secrets set`, and `secrets rotate` give two of
their exit `2` failures a code of their own. Both are worth trying again,
and running the command again is safe:

| `error.code` | What happened |
| --- | --- |
| `CloudflareUnreachableError` | Cloudflare could not be reached, after the retries. |
| `CloudflareRateLimitedError` | Cloudflare's rate limit was reached. Wait about five minutes. `data.retryAfterSeconds` holds the wait Cloudflare named, or `null`. |

See [cloudflare.md](cloudflare.md#exit-codes).

Codes from `10` up each name one refusal, and later versions add more. No code is
`126` or higher, because shells use those.
