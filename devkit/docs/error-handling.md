Error Handling
==============

The devkit is a CLI run by a person at a terminal, by a script, or by an agent. Every error answers one question: **can the operator fix this by changing arguments, settings, or the outside world?** The answer picks the exit code. The exit-code table and the `--json` error envelope are in `commands/README.md`.

Two Categories
--------------

### Operator errors: `UsageError`

Throw `UsageError` (`lib/usage-error.js`) for anything the operator can fix: a bad flag, a missing setting, invalid `cloudflare-config.jsonc`, a missing Cloudflare resource, an expired token.

The runner (`lib/run-cli.js`) prints the message alone on stderr, wrapped at 80 columns, with no stack trace, and exits `2`. Under `--json` the message goes into the envelope instead. So the message is the whole user interface:

- Say what was wrong and how to fix it.
- Name the file and dotted key path the value belongs in (`app.environments.<environment>.deployKey in .kixx/secrets.json`).
- Name the next command to run when there is one.

Subclass `UsageError` when callers need to branch on the case. `UnsupportedServerError` does this: it is a protocol failure, but the fix is an operator action (upgrade the deployment or target another one). A subclass's `code` is its class name, and it is what `--json` reports as `error.code`.

A subclass that needs its own exit code declares `static code` equal to a name in the exit-code table (`lib/exit-codes.js`). Define such a class beside the code that throws it:

| Class | Module | `code` | Exit |
|---|---|---|---|
| `ProjectNotFoundError` | `lib/project/find-project.js` | `ProjectNotFound` | 3 |
| `UnsupportedProjectVersionError` | `lib/project/project-version.js` | `UnsupportedProjectVersion` | 3 |
| `CommandNotAvailableError` | `lib/placeholder-command.js` | `CommandNotAvailable` | 4 |
| `ContentCheckFailedError` | `lib/content/check-content.js` | `ContentCheckFailed` | 10 |
| `WorkingTreeDirtyError` | `lib/git/errors.js` | `WorkingTreeDirty` | 15 |
| `CommitNotPushedError` | `lib/git/errors.js` | `CommitNotPushed` | 16 |
| `LiveCommitNotContainedError` | `lib/git/errors.js` | `LiveCommitNotContained` | 17 |
| `CodeFingerprintMismatchError` | `lib/publishing/refusals.js` | `CodeFingerprintMismatch` | 18 |
| `BuildCodeUnknownError` | `lib/publishing/refusals.js` | `BuildCodeUnknown` | 19 |
| `BuildCodeMismatchError` | `lib/publishing/refusals.js` | `BuildCodeMismatch` | 20 |
| `BuildNotFoundError` | `lib/publishing/refusals.js` | `BuildNotFound` | 21 |
| `WorkerVersionNotDeployedError` | `lib/cloudflare/errors.js` | `WorkerVersionNotDeployed` | 22 |
| `BundleError` | `lib/bundler/bundle-error.js` | `BundleFailed` | 23 |
| `DeployIncompleteError` | `lib/cloudflare/errors.js` | `DeployIncomplete` | 24 |
| `MigrationNotFoundError` | `lib/admin/migrations.js` | `MigrationNotFound` | 25 |
| `MigrationConflictError` | `lib/admin/migrations.js` | `MigrationConflict` | 26 |
| `MigrationFailedError` | `lib/admin/migrations.js` | `MigrationFailed` | 27 |
| `KixxVersionMismatchError` | `lib/plugins/errors.js` | `KixxVersionMismatch` | 28 |
| `PluginNotInstallableError` | `lib/plugins/errors.js` | `PluginNotInstallable` | 29 |
| `PluginInUseError` | `lib/plugins/errors.js` | `PluginInUse` | 30 |
| `PluginFilesEditedError` | `lib/plugins/errors.js` | `PluginFilesEdited` | 31 |
| `MediaRejectedError` | `lib/media/upload-media.js` | `MediaRejected` | 32 |
| `JobNotFoundError` | `lib/admin/jobs.js` | `JobNotFound` | 33 |
| `JobConflictError` | `lib/admin/jobs.js` | `JobConflict` | 34 |

Rows 15 to 21 are what a publish refuses. The two modules that hold them are the exception to "beside the code that throws it": several modules throw each one. Their classes take `(message, { cause, data })` and expose a plain-object `data`.

Those two modules also hold five plain subclasses, which exit `2` with their class name as `code`: `GitFetchFailedError` (`lib/git/errors.js`), and `DeployKeyRejectedError`, `ServerUnreachableError`, `ServerOverloadedError`, and `BuildPointerConflictError` (`lib/publishing/refusals.js`). A script handles each differently: a failed fetch, an unreachable server, and an overloaded one are worth trying again, a rejected key needs the right key, and a pointer conflict means someone else published. Every other exit `2` failure of a publish is a plain `UsageError`. An `error.code` is a stable interface, so add a class only when a script would handle the failure differently.

`lib/cloudflare/errors.js` holds `WorkerVersionNotDeployedError` (exit 22: a secret change would put live a Worker version nobody deployed; its `data` is `{ worker, latestVersionId, servedVersionIds }`; `assertServesNewestVersion()` takes the environment's name and its message names `kixx-dev deploy -e <env> --allow-downtime` only when the Worker serves one version at 100%, and `deploy`'s own message names the option under the same condition) and two plain subclasses that exit `2`, both worth trying again: `CloudflareUnreachableError` (a network failure after the retries) and `CloudflareRateLimitedError` (a `429`; `data.retryAfterSeconds` holds the wait, or `null`). The Cloudflare client throws the two plain ones. It also holds `DeployIncompleteError` (exit 24: a deploy that uploads the code before the content put the code live and then could not publish; its `data` is `{ buildId, versionId, stage }`, where `stage` is `waiting` or `publishing`). All four take `(message, { cause, data })`.

`PageNotFoundError` (`lib/inspect/render-page.js`) is a plain subclass: it exits `2`, and its `code` is its class name. `render` throws it when the project's renderer throws an error named `NotFoundError`.

`UnsupportedProjectVersionError` covers every case where this `kixx-dev` can't work with the project's copy of Kixx: an unsupported version, a `kixx/plugin.json` that can't be read, and a tooling module or export that is missing.

`lib/plugins/errors.js` holds the refusals of a plugin install and of a plugin removal that a script may handle, two of each. Each takes `(message, data, options)` and exposes a plain-object `data`. `KixxVersionMismatchError` (exit 28): the payload's version is not the version in the project's `kixx/plugin.json`. Its `data` is `{ plugin, kixxDevVersion, projectVersion }`, and its message gives the command that runs the project's version of `kixx-dev`. `PluginNotInstallableError` (exit 29): the project's own tooling refused the installation with the plugin added. Its `data` is `{ plugin, plugins, kixxVersion, problems }`: `plugins` names each plugin the run would have installed, dependencies first, and each problem is `{ message, source }`. Its `cause` is the project's error. Both are thrown before anything is written. Every other refusal of an install is a plain `UsageError`. `PluginInUseError` (exit 30): another plugin of the project's installation names the plugin in its `dependencies`. Its `data` is `{ plugin, dependents }`, in the installation's order, and its message gives the commands that remove the dependents first. `force` never overrides it. `PluginFilesEditedError` (exit 31): the files in `plugins/<name>/` are not the files the lockfile records, and `force` was not given. Its `data` is `{ plugin, changed, missing, added }`, as `verifyLockfile()` resolved them; the message lists at most 20 of the paths. Both are thrown before anything is deleted. Every other refusal of a removal is a plain `UsageError`, or the project's own error when its installation can't be read.

### Errors from the project's own Kixx code

An error named `ValidationError` or `OperationalError` also exits `2` with its message alone. These are thrown by the Kixx code a project vendors, which a `requiresTooling` command runs (see `docs/architecture.md`), and describe a problem the developer can fix: an invalid manifest under `kixx-dev generate`, for example. A manifest `ValidationError` lists every problem in its message, so the message alone is enough in text mode. The runner matches them by `name`: the class comes from the project's copy of Kixx, so `instanceof` against a devkit class is always false. A `ValidationError`'s `errors` array is reported under `--json` as `error.problems`.

Code that turns a project error into a refusal of its own uses the same match and the same reading: `isProjectError()` and `readValidationProblems()` in `lib/exit-codes.js`. `addPlugin()` does, for an error the project's tooling throws for an installation that is only planned. Don't match the names or read `errors` anywhere else.

An `OperationalError` whose `code` is `ContentProblems` has its own row in the mapping. The project's Kixx throws it when a page or a base template it was asked to render has content problems. It exits `2` as `ContentProblems`. Under `--json`, `error.problems` holds the compiler's problems as it made them (`code`, `message`, `filepath`, and more), and `error.pathname` the page. In text mode the runner prints the message, then the problems grouped by file with `formatProblems()` from `lib/content/format-problems.js`. It is matched by `name` and `code`, never with `instanceof`. Don't catch it in a command.

A `UsageError` may carry a plain object as `data`, which the runner adds to the failure envelope. Use it when a failure still has a result worth returning: a failed content check returns its whole report. The runner copies no other error's `data`.

An error thrown while the loader imports a project's app code (`loadVirtualHosts()`, `loadApplication()`), or while that code runs, is not wrapped. It exits `1` with its stack, which names the project file and line. Only a file that is missing becomes a `UsageError`.

`lib/inspect/render-page.js` translates three errors of the project's renderer, each matched by `name` (and, for the two assertions, by the start of its message), and rethrows everything else: `NotFoundError` becomes `PageNotFoundError`, and the two `AssertionError`s for a base template that doesn't exist or isn't a valid id become a `UsageError` that names `--base-template`. It boots the app with a `LoggerWriter` that keeps log lines in memory, and writes them to stderr only before an error that exits `1`.

### Defects: everything else

Bugs, violated invariants, and unexpected remote responses propagate. The runner prints `Failed to run command:` with the full error and stack on stderr, and exits `1`. Under `--json` the envelope's `error.code` is `UnexpectedError`, and the stack still goes to stderr. Do not catch and swallow them, and do not turn them into `UsageError`; the stack trace is what the developer needs.

A command never picks an exit code. It throws, and `describeError()` in `lib/exit-codes.js` maps the error to a row of the table.

Assertions
----------

Write internal assumptions down with the `assert*` helpers from `lib/vendor/kixx-assert/mod.js`, at public function entry points and between pipeline stages:

```js
assertNonEmptyString(origin, 'AdminAPIClient() requires an origin');
assert(isFunction(fetchImpl), 'AdminAPIClient() requires a fetch function');
```

Prefix the message with the function name. An `AssertionError` is a defect, never operator input validation.

Remote API Errors
-----------------

Each API client throws its own error class, carrying protocol details as properties so callers branch on data, not message text:

| Class | Module | Extra properties |
|---|---|---|
| `AdminApiError` | `lib/admin/admin-api-error.js` | `status`, `apiCode`, `errors`, `method`, `url`, `attempts`, `retryAfterSeconds` |
| `PublishingApiError` | `lib/publishing/publishing-api-error.js` | `status`, `apiCode`, `errors`, `method`, `url`, `attempts`, `retryAfterSeconds` |
| `CloudflareApiError` | `lib/cloudflare/cloudflare-api-error.js` | `status`, `errors`, `method`, `url`, `tokenStatus` |

`status` is `null` for a network failure. The Admin module exports a `createAdminApiError()` factory that maps a server JSON:API error `code` to a typed subclass (`MigrationConcurrencyError`, ...). Add a subclass and a map entry when a command needs to react to a new server code. The client redacts the deploy key, and an invite's token and password, from the message and from `errors`, and the deploy key from the data of a success, and never attaches a network failure's own error.

`lib/admin/migrations.js` turns what the client throws under `admin migrations` into refusals, with the transport error as `cause`. The answers every deploy-key request can meet (a network failure, `401`, `429` `TooManyFailedAttempts`, `503`) become the publishing refusals in `translateAdminApiError()` (`lib/admin/translate-admin-api-error.js`), which every Admin API command shares. A `404` on the list is a `ServerUnreachableError`: the app has no migrations endpoint. On a run, a `404` is `MigrationNotFoundError` (25), each of the three `409` codes is `MigrationConflictError` (26), a dry run's `400` for a given cursor is a `UsageError`, and any other failure is `MigrationFailedError` (27). After a real batch fails, it reads the list once to quote the ledger's `failed` status and error; the batch itself is never sent again. Each refusal's `data` holds `{ id }` and what the table in `commands/README.md` lists.

`lib/admin/jobs.js` does the same for `admin jobs`. A `404` for the list of jobs or of schedules is a `ServerUnreachableError`: the app has no jobs endpoint. A `404` for an id is `JobNotFoundError` (33), and so is an id that isn't a UUID, which is never sent. A `409` is `JobConflictError` (34), a `400` on the list is a `UsageError`, and both quote the server's reason. A retry that got no answer is a `ServerUnreachableError` that says the job may have been queued; the retry is never sent again. Each named refusal's `data` is `{ id }`.

`lib/media/upload-media.js` handles `media upload`. A `413` or `415` refuses one file, whatever its body: it is recorded and the run goes on, and at the end `MediaRejectedError` (32) carries `{ environment, origin, uploaded, rejected }`. Any other failure stops the run. A `404` is a `ServerUnreachableError`: the app has no media endpoint. The rest goes through `translateAdminApiError()`.

`BundleError` (`lib/bundler/bundle-error.js`) is not an API error but a `UsageError`: the Worker's modules can't be bundled. Its `name` is `BundleError`, its `code` is `BundleFailed` (exit 23), it carries the bundler's `diagnostics`, and its `data` is `{ diagnostics }`, each `{ importer, specifier, line, column, message }`, which the `--json` envelope carries.

The three API error classes set `name` and `code` to the class name. Branch with `error.name === 'CloudflareApiError'` or `error.code`; reserve `instanceof` for the `UsageError` check in `lib/exit-codes.js`, which must also match subclasses.

The Cloudflare client redacts the token, and every secret text the request sends (a secret write's values, an upload's `secret_text` bindings), from the message, `errors`, and `url` of each error it throws, and never attaches a network failure's own error.

### The Publishing API

`PublishingApiError` has no subclass. Its `apiCode` is the server's own name for the failure, the `code` of the first error object in the response, or `null` when there is none. Its `retryAfterSeconds` is the response's `Retry-After`, or `null`. The client redacts the deploy key from the message and from `errors`, and never attaches a network failure's own error.

On its own a `PublishingApiError` is a defect and exits `1`. `translateApiError(error, { environment, origin, buildId, deployKeySource })` (`lib/publishing/translate-api-error.js`) returns the refusal for an answer the user can act on, with the transport error as its `cause`, and returns every other error as it is. Code that calls the client passes what it catches through it:

| Answer | Refusal | Exit |
|---|---|---|
| A network failure (`status` is `null`) | `ServerUnreachableError` | 2 |
| `404` from discovery: no Publishing API at the origin | `ServerUnreachableError` | 2 |
| `401` | `DeployKeyRejectedError`, which names where the key was read from, never the key | 2 |
| `429` `TooManyFailedAttempts` | `UsageError`, which gives the wait | 2 |
| `503`, after the retries | `ServerOverloadedError` | 2 |
| `404` `BuildNotFound` | `BuildNotFoundError` | 21 |
| `409` `BuildCodeUnknown` | `BuildCodeUnknownError` | 19 |
| `409` `CodeFingerprintMismatch` | `CodeFingerprintMismatchError` | 18 |
| `409` `BuildCodeMismatch` | `BuildCodeMismatchError` | 20 |
| `412` | `BuildPointerConflictError` | 2 |

Everything else stays a defect: a `422`, a `404` `ReleaseNotFound`, an unknown status, a malformed document. A command checks what it sends before it sends it, so none of these can be the user's to fix. Don't add a row for one.

Each refusal's message states the fact and names the environment and its site origin. The caller adds the next step where it knows one. The publish pipeline makes the four build refusals (`18` to `21`) itself, from the build it read, before any write: the server answers one only when the build changed between that read and the write, and the pipeline then throws the same refusal with the same next step. The rollback pipeline (`lib/publishing/run-rollback.js`) does the same for the two a rollback can meet, `21` and `19`. Both make them with the functions of `lib/publishing/build-refusals.js`, which hold the words of each refusal once: pass `rollback: true` for a rollback, which has no commit of its own to speak of. `getBuild()` is the one method that reads an answer itself: it resolves `null` for a `404` `BuildNotFound`, because a build that was never assigned is a state, not a failure.

### Cloudflare authentication

`toCloudflareAuthUsageError(error, { secretsFilepaths, tokenSource, accountIdSource })` (`lib/cloudflare/cloudflare-auth-guidance.js`) turns a `CloudflareApiError` with a `tokenStatus` into a `UsageError` telling the operator whether the token is invalid or lacks a permission, where the token and the account id came from (`resolveCloudflareCredentials()` in `lib/cloudflare/cloudflare-credentials.js` reports both), and every permission the token needs. It never holds the token. Every command that talks to Cloudflare (`cloudflare provision`, `secrets set`, `secrets rotate`) passes its errors through it.

### Retries

API clients retry only when repeating the request is safe:

- Reads (`GET`) retry on 429, 5xx, and network failures.
- Writes that are not idempotent retry on 429 only. A 5xx or network failure surfaces immediately, because the write may have landed (an Admin API migration batch).
- Idempotent Publishing API writes (object `PUT`, Release `POST`) retry like reads: repeating them stores the same bytes or returns the same Release.
- Publishing API build assignment never retries: a write that was applied, but whose answer was lost, fails its precondition when sent again. The client makes no read to find out. Running the same command again is safe, because an assignment that names the Release the build already serves moves nothing.
- The Publishing API client also retries a `404` whose body isn't JSON, waiting from 1 s, wherever it would retry a 5xx. Every Publishing API answer is JSON, so that `404` is the platform's: a new workers.dev address answers with Cloudflare's HTML page for some seconds before it routes to the Worker. Its error message names an HTML page and doesn't quote it.
- A Publishing API or Admin API `429` whose code is `TooManyFailedAttempts` never retries, on any request. Both clients wait at least the `Retry-After` of any other `429` they retry. The server is counting requests with a wrong deploy key, so waiting and sending the same key again can't help, and each try counts.

- The Cloudflare client (`lib/cloudflare/cloudflare-api-client.js`) retries a `GET` on a 5xx or a network failure, three tries in all, waiting 250 ms and then 1 s. It never retries a write, and never retries a `429` on any request: Cloudflare then blocks the token for five minutes, so the client throws `CloudflareRateLimitedError` with the `retry-after` wait at once. Each Cloudflare command is safe to run again instead.

Keep this rule when adding a client or endpoint. Record the attempt count on the error.

The Publishing API client (`lib/publishing/publishing-api-client.js`) picks the delay from the response:

- A `Retry-After` header (seconds or HTTP-date) is honored, capped at 30 s, plus up to 1 s of jitter.
- A `503` without one backs off exponentially from 1 s, because the server is overloaded.
- Other retries back off exponentially from 100 ms, with jitter.

Any `503` also sets the client's sticky `serverOverloaded` flag, which `storeContent()` (`lib/publishing/publish-content.js`) reads to upload one object at a time.

### Partial success

When a multi-step operation fails after creating durable remote state, the error must say what already exists and how to finish. The publish pipeline (`lib/publishing/run-publish.js`) writes in three steps: the object uploads, the Release, and the build assignment. Every check comes before the first of them, so a refusal from a check leaves nothing behind. A failure after that adds a sentence to the refusal `translateApiError()` returned, with the same class and `cause`:

- An upload or the Release fails: nothing was assigned, and the objects already uploaded are stored and safe.
- The build write is refused: the Release's id, and that the Release and its objects are stored and safe. `data` holds `releaseId` and `buildId`. A `412` says someone else published while the command ran.
- The build write gets no answer: the assignment may or may not have been applied. The pipeline makes no read to find out.

In each case the fix is the same, and the message says so: run the same command again. Uploads and Releases are safe to repeat, and an assignment that names the Release a build already serves moves nothing. An answer `translateApiError()` doesn't know stays a defect, unchanged.

`lib/publishing/publish-content.js` wraps nothing: it throws what the client threw, and the pipeline translates it.

`cloudflare provision` (`lib/cloudflare/provision/provision-environment.js`) saves a generated deploy key before its first Cloudflare write. A `UsageError` or a `CloudflareApiError` thrown after that gets a paragraph saying where the key is saved and which files were written, as the same class with the same fields: the next run finds the key saved and never mentions it again. Any other error is a defect, unchanged.

A rollback makes one write, the build assignment, and stores nothing before it. `describeAssignmentFailure()` in `lib/publishing/build-refusals.js` describes a failed build write for both pipelines, so the two can't drift apart. For a rollback it leaves out the sentence about what is stored, and its `412` says to run `kixx-dev release list` and decide again: a publish re-checks its commit against what is live when it runs again, but a rollback was a person's decision, made on what was live then. A build write with no answer reads the same for both, and a second run of a rollback is as safe: when the first one landed, the second finds the Release already live and writes nothing.

Wrapping
--------

Wrap with `cause` when a layer adds context the operator or developer needs:

```js
throw new UsageError(`${ cause.message }\nRun "kixx-dev ${ name } --help" for usage.`, { cause });
```

- Always pass `cause`.
- Say what this layer was doing; do not repeat the inner message.
- Catch narrowly (`cause.code === 'ENOENT'`), and rethrow what you do not recognize.
