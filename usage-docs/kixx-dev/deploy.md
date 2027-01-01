# `kixx-dev deploy` — Deploy to Cloudflare

Deploys the commit you have checked out to one of your
[environments](env.md) on Cloudflare: its code and its content, together.

```sh
kixx-dev deploy -e <environment> [options] [directory]
```

| Option | What it does |
| --- | --- |
| `-e`, `--environment <name>` | The environment to deploy to, such as `production`. Required. |
| `--build-id <id>` | Deploy the code as this build, even when the code has not changed. Without it, a build id is generated when one is needed. See [Redeploying unchanged code](#redeploying-unchanged-code). |
| `--dry-run` | Run every check, read the Worker, and write nothing to Cloudflare or your site. See [`--dry-run`](#--dry-run). |
| `--force` | Deploy a commit that doesn't contain the commit the site is serving. Needs `--reason`. See [`--force`](#--force---reason). |
| `--reason <text>` | Why `--force` is used. It is recorded with the publish. |
| `--allow-downtime` | Deploy to a Worker that is broken or was rolled back. After a rollback the code is always uploaded, even when it has not changed. See [Recovering a broken Worker](#recovering-a-broken-worker). |

The project is found from `directory`, or from the working directory when
you pass none; see
[configuration.md](configuration.md#how-a-project-is-found).

`deploy` is for Cloudflare. On a Node.js or Deno host, see
[Deploying on a Node.js or Deno host](publish.md#deploying-on-a-nodejs-or-deno-host).

## What a deploy is

Your site serves a **Release** (one complete, checked copy of your content)
on a **build** (one upload of your code, named by its `BUILD_ID`). Content
goes live only on the code it was written for, so `deploy` always ships the
two as a pair. It looks at what your Worker runs and does one of three
things.

**The code has not changed: it publishes the content only.** When the
commit has the same code as the build your site runs, `deploy` publishes
the content to that build and uploads nothing. It is then the same as
[`kixx-dev publish`](publish.md). Most deploys of a content site are this
one.

**The code has changed: it stages the content, then uploads the code.**
`deploy` stores the content on your site under a new build id, through the
build that is running. Then it uploads the code, which Cloudflare puts live
at once. The new build finds its content the moment it starts, so your
pages never answer `503` in between.

**The running site can't take the content: it uploads the code first.**
This happens in two cases, and `deploy` detects each by itself:

- **The environment's first deploy.** The Worker holds only the placeholder
  that [`kixx-dev cloudflare provision`](cloudflare.md#the-placeholder)
  made, which already answers `503`.
- **The deployed app and your project don't speak the same version of the
  Publishing API**, after an upgrade of Kixx that changes it.

In both, `deploy` prints a warning, uploads the code, waits until the new
build answers at your site origin, and publishes the content through it.
It waits for the new build to answer three times in a row, and to read its
own storage each time: Cloudflare takes a few seconds to set up a new
workers.dev address or a new Durable Object class everywhere. Your pages
answer `503` from the upload until the content is published, usually a few
seconds.

```
$ kixx-dev deploy -e production
Checking the git repository.
Compiling the content.
Checking that the commit is on the branch "main" of the git remote "origin".
Bundling the Worker.
Bundled 212 modules.
Reading the my-site Worker from Cloudflare.
Connecting to the "production" environment at https://www.example.com.
This commit's code differs from the code build "2026-12-01T09-12-44Z-Qm3xT7pa" runs: staging the content for a new build, then uploading the code.
Checking the commit against what the site is serving.
Comparing the content with what the server stores.
Uploading 2 content objects and creating the Release.
Assigning Release kq3vhm5zj2wd7xnb4tcy6r2aoe to build "2026-12-08T17-03-11Z-4fK9aB2c".
Uploading 212 modules to the my-site Worker.
The code is uploaded as version 0d3f6a1e-8a52-4a6e-9a0b-2f1c7d5e4b3a.

Deployed code and content, as build "2026-12-08T17-03-11Z-4fK9aB2c".

Environment:         production
Site origin:         https://www.example.com
Branch:              main
Worker:              my-site
Commit:              1f3a9c0b7d2e (1f3a9c0b7d2e4f5a6b7c8d9e0f1a2b3c4d5e6f70)
Build:               2026-12-08T17-03-11Z-4fK9aB2c
Previous build:      2026-12-01T09-12-44Z-Qm3xT7pa
Worker version:      0d3f6a1e-8a52-4a6e-9a0b-2f1c7d5e4b3a
Modules:             212 (1.5 MiB)
Compatibility date:  2026-12-01
Release:             kq3vhm5zj2wd7xnb4tcy6r2aoe
Content objects:     41 total; 39 already stored; 2 uploaded

Secrets carried over (names only):
  DEPLOY_KEY_HASH

Cloudflare takes a few seconds to serve the new build everywhere.
```

## What you need

- **A provisioned environment.** Run
  [`kixx-dev cloudflare provision -e <environment>`](cloudflare.md) first.
  It creates the Worker, its KV namespaces, and its secrets, and records
  the namespace ids in `cloudflare-config.jsonc`. `deploy` creates none of
  them.
- **The environment's site origin**, recorded in `.kixx/config.json`.
  Provisioning records it. It must be the address of this environment's
  Worker.
- **A Cloudflare API token**, in the `CLOUDFLARE_API_TOKEN` environment
  variable or in a secrets file. It needs the permissions provisioning
  needs; see [cloudflare.md](cloudflare.md#what-you-need).
- **The environment's deploy key**, in the `KIXX_DEPLOY_KEY` environment
  variable or in `.kixx/secrets.json`. See
  [the deploy key](env.md#the-deploy-key). To replace it, run
  [`kixx-dev deploy-key rotate`](deploy-key.md#kixx-dev-deploy-key-rotate).
- **A git repository** with your project as its top folder and a remote
  named `origin`, **a clean working tree**, and a commit that is pushed to
  the environment's branch on `origin`.

`deploy` checks everything it can on your machine first, then reads the
Worker and your site, and only then writes. A deploy that is refused has
written nothing to Cloudflare and nothing to your site.

`deploy` keeps no state between runs. Everything it needs is in your
repository, on Cloudflare, and on your site.

## What the upload holds

`deploy` bundles every module `cloudflare-server.js` reaches through static
imports and uploads them as they are, with comments removed. See
[Worker packaging](../kixx-app/configuration.md#worker-packaging) for what
the bundler refuses.

The Worker gets these bindings:

| Binding | Value |
| --- | --- |
| `BUILD_ID` | The build id of this deploy. |
| `ENVIRONMENT` | The environment's name. |
| `BRANCH` | The environment's git branch. |
| Each name in `.env.<environment>` | Its value, as plain text. The file is optional. |
| Each KV namespace | The namespace id recorded in `cloudflare-config.jsonc`. |
| Each D1 database | The database id recorded in `cloudflare-config.jsonc`, for each D1 database your plugins declare. |
| Each R2 bucket | The bucket name recorded in `cloudflare-config.jsonc`, for each bucket your plugins declare or your config adds. `deploy` doesn't check that the bucket exists: `kixx-dev cloudflare provision` creates it. |
| Each Durable Object class | The classes Kixx and your plugins declare. Cloudflare creates a class's storage the first time a deploy declares it. |
| Each secret on the Worker | Carried over from the Worker's newest version, which is normally the one it serves. |

**Secrets are carried over, never sent.** `deploy` reads the names of the
Worker's secrets and tells Cloudflare to keep each one. It never reads or
sends a secret's value. A secret on the Worker that `example.env.secrets`
doesn't declare is carried over too, and listed in a note. A required secret
the Worker lacks is refused before anything is written: set it with
`kixx-dev cloudflare provision -e <environment>`.

A secret you add or change with [`cloudflare provision`](cloudflare.md) or
[`secrets set`](secrets.md) needs no deploy: Cloudflare puts the secret
live by itself.

**`.env.<environment>`** may not hold `BUILD_ID`. An `ENVIRONMENT` or
`BRANCH` line in it is ignored. A name that is also a KV or Durable Object
binding, a D1 or R2 binding, a declared secret, or a secret on the Worker is refused.

**The Worker's settings.** An optional `WORKER_VERSION` block under the
environment in `cloudflare-config.jsonc` may set `compatibility_date`,
`compatibility_flags`, `limits`, `placement`, `cache_options`, and
`observability`. They are sent to Cloudflare as you wrote them. Any other
key is refused. With no `compatibility_date`, `deploy` uses the default of
your `kixx-dev` version, which the summary prints. Set your own to pin it.

**The generated config file.** Before bundling, `deploy` writes
`cloudflare-config.generated.js` in your project: the top-level fields of
`cloudflare-config.jsonc` and the block of the environment you named. It is
what the Worker reads at run time. It is git-ignored; never edit or commit
it. A dry run writes it too.

## Retiring a Durable Object class

When you remove a plugin that declares a Durable Object class, an
environment that was deployed with it still has the class and everything
the class stored. Cloudflare refuses an upload that drops such a class, so
`deploy` stops with error `100402` until you say that the data may go.

Say so for each environment, in its `WORKER` block in
`cloudflare-config.jsonc`:

```jsonc
"WORKER": {
    "name": "my-site",
    "deletedDurableObjects": [ "JobQueueStore" ]
}
```

**The next deploy of that environment permanently deletes the class and
everything it stored. This can't be undone.** `deploy` says so before it
writes anything, and `--dry-run` shows it without doing it. The entry has no
effect on any other environment.

- The list holds class names, each once. `deploy` and `cloudflare provision`
  refuse a class that Kixx or an installed plugin still declares.
- Once the class is gone, you may leave the entry or take it out. A deploy
  reports a class the Worker doesn't have as `absent`.
- To install the plugin again, take the entry out first. The plugin starts
  with no data.
- Another Worker with a binding to the class blocks the deletion. Remove
  that binding first.

Renaming a class isn't supported.

## Redeploying unchanged code

When the commit's code is the code the running build has, `deploy`
publishes content only and uploads nothing. That is the point of it: a
content change never restarts your code.

One exception: with `--allow-downtime`, a Worker that was rolled back
always gets an upload. See
[Recovering a broken Worker](#recovering-a-broken-worker).

To upload the same code again anyway, name a new build:

```sh
kixx-dev deploy -e production --build-id 2026-12-09.1
```

Do this to pick up something that is not in your commit, such as the
default compatibility date of a newer `kixx-dev`. Changing a file in your
project, `.env.<environment>` and `cloudflare-config.jsonc` included,
changes the commit's code, so the next plain `deploy` uploads it.

A build id holds letters, digits, `_`, `.`, and `-`, with no dot at the
start and no two dots in a row, in at most 256 characters. The id of the
build that is running is refused: leave `--build-id` out to publish content
to it.

## When a deploy is refused

Each refusal has its own exit code, and its message says what to do next.
Unless the message says otherwise, nothing was written.

| Exit | Name | Why | What to do |
| --- | --- | --- | --- |
| `10` | `ContentCheckFailed` | Your content has problems. `deploy` prints the same report as [`kixx-dev check`](check.md). | Fix them. |
| `15` | `WorkingTreeDirty` | Files on disk differ from the commit. | Commit or stash your changes. |
| `16` | `CommitNotPushed` | The commit is not on the environment's branch on `origin`. | `git push origin HEAD:<branch>`. |
| `17` | `LiveCommitNotContained` | The site is serving content from a commit yours doesn't include. | [Pull first](#pull-first). |
| `18` | `CodeFingerprintMismatch` | The running build changed between `deploy`'s read and its publish. | Run it again. |
| `19` | `BuildCodeUnknown` | The same, for a build with no code recorded. | Run it again. |
| `20` | `BuildCodeMismatch` | With `--build-id`: the id already names another commit's code. | Choose a new build id. |
| `21` | `BuildNotFound` | The running build lost its Release between the read and the publish. | Run it again. |
| `22` | `WorkerVersionNotDeployed` | The Worker's newest version is not the one it serves. | See [exit `22`](#the-workers-newest-version-is-not-served). |
| `23` | `BundleFailed` | The Worker's modules can't be bundled. `deploy` prints each problem with its file and line. | Fix the imports. |
| `24` | `DeployIncomplete` | The code is live and its content is not. | [Run it again](#the-code-is-live-and-its-content-is-not). |

These exit `2`, each with a message that names the fix:

- No `-e`, an environment that is not set up, no site origin, no deploy
  key, no API token, or a project with no `cloudflare-config.jsonc`.
- `--force` without `--reason`, or `--reason` without `--force`; a
  `--build-id` that is not a build id, or that is the running build's.
- The environment has no Worker yet, a KV namespace or D1 database has no recorded id, or
  the Worker lacks a required secret: run `kixx-dev cloudflare provision`.
- An R2 bucket block in `cloudflare-config.jsonc` that
  [`cloudflare provision` refuses](cloudflare.md#r2-buckets) too, such as a
  shared bucket that two environments record under different names.
- A name in `.env.<environment>` that can't be bound, or a `WORKER_VERSION`
  key that is not one of the six.
- Cloudflare refused the token: the message says what the token needs.
- Cloudflare could not be reached (`CloudflareUnreachableError`) or limited
  the requests (`CloudflareRateLimitedError`).
- The site could not be reached, stayed overloaded, answered with a server
  error, or refused the deploy key. See
  [The running site can't be asked](#the-running-site-cant-be-asked).
- [The site reports another build than the Worker serves](#the-site-reports-another-build).
- [Cloudflare refused the upload](#cloudflare-refuses-the-upload).
- The problems with the git repository that
  [`publish`](publish.md#when-a-publish-is-refused) lists.

Exit `12` means git is not installed. Exit `3` means the command was not run
inside a supported Kixx project.

### Pull first

Exit `17`. Someone published to the site from a commit that yours doesn't
contain: usually an edit made in Studio, or a teammate's deploy. Deploying
your commit would silently undo their change.

```sh
git pull            # or: git merge origin/<branch>
git push
kixx-dev deploy -e production
```

### The Worker's newest version is not served

Exit `22`. Someone uploaded a version of the Worker without deploying it,
or rolled the Worker back in the Cloudflare dashboard. `deploy` carries the
secrets over from the Worker's newest version, so it goes on only when that
version is the one being served. There are two ways on:

- Deploy the newest version in the Cloudflare dashboard, then run `deploy`
  again.
- When the Worker serves one version to all of its traffic, as it does
  after a rollback, run `deploy` again with `--allow-downtime`. See
  [Recovering a broken Worker](#recovering-a-broken-worker). The message
  names the option when it applies.

A Worker that splits its traffic between two versions has only the first
way.

### The site reports another build

Before it writes, `deploy` compares the build your site says it runs with
the `BUILD_ID` Cloudflare says the Worker serves. When they differ it
stops: the content would be staged on a site that is not this Worker.

- **A deploy finished a few seconds ago.** Cloudflare has not caught up
  everywhere yet. Wait a few seconds and run it again. A script that
  deploys twice in a row should expect this once.
- **Otherwise** the site origin in `.kixx/config.json`
  (`app.environments.<environment>.origin`) is the address of something
  else. Correct it.

### The running site can't be asked

When the Worker runs a Kixx build, `deploy` must stage the content through
it. If that build can't be reached, answers with a server error, or stays
overloaded, `deploy` stops and nothing is changed.

When the build is broken, and not just busy, see
[Recovering a broken Worker](#recovering-a-broken-worker).

### Recovering a broken Worker

A deploy can leave you with a Worker whose code fails: it throws on every
request, or its Publishing API can't answer. `deploy` then refuses, because
it can't stage the content through the running build. `--allow-downtime`
is the way to ship the fix.

```sh
kixx-dev deploy -e production --allow-downtime
```

It lets `deploy` go on in two situations, and changes nothing else. When
neither applies, the option does nothing and prints nothing.

**The running build doesn't answer.** The site can't be reached, stays
overloaded, or answers with a server error. With the option, `deploy`
prints a warning and uploads the code first, as it does on a first deploy:
it waits until the new build answers, then publishes the content through
it. Your pages answer `503`, or keep failing, from the upload until the
content is published. Two more things to know:

- `deploy` can't check that your commit contains the commit the site is
  serving, because only the running build knows it. The warning says so.
- If the new build never answers, or the publish fails, the command exits
  `24`. See [The code is live and its content is not](#the-code-is-live-and-its-content-is-not).
  If the next run is refused because the new build doesn't answer either,
  fix the code and deploy with `--allow-downtime` again.

**The Worker was rolled back.** You rolled the Worker back to an earlier
version in the Cloudflare dashboard, so the version it serves is not its
newest, and every deploy and secret change exits `22`. With the option,
`deploy` reads the build of the version being served and deploys on top of
it. There is usually no downtime here, despite the option's name: the
rolled-back build is healthy, so it takes the content first, as in any
deploy.

After a rollback, `deploy` always uploads the code, even when it has not
changed. This is the usual case once you revert the bad commit: your
commit then has the same code as the build being served. A content-only
publish would leave the Worker rolled back, and every secret change would
still exit `22`. The upload makes a new version, which is then both the
newest and the one being served. A progress line says so when the code has
not changed.

One more thing differs. Cloudflare carries secrets over from the Worker's newest
version, which is the one you rolled back from, not the one being served.
`deploy` prints a warning that names that version before it writes
anything. A secret you changed between the broken deploy and the rollback
takes effect with this deploy.

Both can be true at once: the Worker was rolled back, and the build it
serves doesn't answer either. `deploy` then uploads the code first.

**What the option never overrides:**

- **A refused deploy key**, or any other request the site answers and
  refuses. The new build would refuse the same key, so uploading the code
  first would only take the site down.
- **A Worker that splits its traffic between two versions.** Neither
  version is "the one being served". Finish or undo the split in the
  Cloudflare dashboard.
- **[The site reports another build](#the-site-reports-another-build).**
  That check guards against a wrong site origin.
- Every other refusal: a working tree with changes, a commit that is not
  pushed, content with problems, a missing secret.

`--dry-run --allow-downtime` reads the same things, says what the deploy
would do, and writes nothing.

### Cloudflare refuses the upload

Exit `2`, with Cloudflare's own error code and message quoted. The common
ones:

- **`10021`**: the code failed Cloudflare's check. It threw while starting,
  or took too long to start.
- **`10057`**: a secret was deleted from the Worker while `deploy` ran.
- **`100402`**: the Durable Object classes your project declares can't be
  matched with the ones the Worker has. A class was renamed or removed. See
  [Retiring a Durable Object class](#retiring-a-durable-object-class).

**A failed upload leaves your site as it was.** When the content was staged
first, the message says so: the content is stored under the new build id,
the site still serves the old build, and nothing live changed. Running
`deploy` again is safe. It makes a new build id, and the staged one is
never served.

When the upload got no answer at all, nobody knows whether Cloudflare
applied it. Run `deploy` again: it reads what the Worker serves before it
does anything.

### The code is live and its content is not

Exit `24`. This can happen only when the code goes first: a first deploy,
a Publishing API change, or a deploy with `--allow-downtime` to a build
that didn't answer. The upload succeeded, and then the new build
never answered at the site origin within a minute, or the publish failed.
Your pages answer `503`.

Run the same command again. It finds the new build running with no content
and finishes the job. If it fails again, read the message: it ends with
what went wrong.

## `--dry-run`

```sh
kixx-dev deploy -e production --dry-run
```

Runs every check and every read, bundles the Worker, and writes nothing to
Cloudflare or your site. It says which of the three kinds of deploy it
would be, and exits with the code the real deploy would.

Two things differ from a real deploy:

- When the code would go first, the running site can't be asked, so the
  content checks that need the site are not made. The summary says "Every
  check that can be made before the code is live passed."
- A Durable Object class the upload would create or delete is listed as one
  it would create or delete.

## `--force --reason`

```sh
kixx-dev deploy -e production --force --reason "Replacing the Studio edit of the home page"
```

Overrides one refusal only: exit `17`. The override and its reason are
recorded with the publish, in the build's history. A reason is at most
2,000 characters. When the check passes anyway, `deploy` says `--force` was
not needed and records nothing.

## In CI

```sh
CLOUDFLARE_API_TOKEN=<a repository secret> \
KIXX_DEPLOY_KEY=<a repository secret> \
kixx-dev deploy -e production
```

- A fresh checkout and those two secrets are all a job needs. Everything
  else is in your repository.
- A default shallow checkout works: `deploy` fetches more history only when
  it needs it to compare commits.
- Check out the environment's branch at the commit to deploy.
- Run it on every push to the environment's branch. A push that changes
  only content publishes content only.
- Run one deploy at a time for an environment. A deploy that starts within
  a few seconds of another may be
  [refused once](#the-site-reports-another-build); run it again.
- `deploy` never prompts.
- Alert on exit `24`: the site is answering `503` until the next run.
- Don't put `--allow-downtime` in the job that runs on every push. Keep it
  for a run a person starts.

## `--json`

With `--json`, stdout holds one JSON object and the text above goes to
stderr.

| Field | Value |
| --- | --- |
| `data.environment` | The environment's name. |
| `data.origin` | Its site origin. |
| `data.branch` | Its git branch. |
| `data.worker` | The Worker's name. |
| `data.dryRun` | `true` for a dry run. |
| `data.mode` | `"content"` (content only), `"code"` (content staged, then code), or `"code-first"` (code, then content). |
| `data.window` | Why the code went first: `"first-deploy"`, `"contract-change"`, or `"recovery"` (the running build did not answer, and `--allow-downtime` was given). `null` in the other two modes. |
| `data.recovery` | What `--allow-downtime` let through, or `null` when it was not given or was not needed. See below. |
| `data.buildId` | The build the content was assigned to: the running build for `"content"`, else the new one. |
| `data.previousBuildId` | The build the Worker served before. `null` on a first deploy. |
| `data.sourceRevision` | The commit that was deployed. |
| `data.codeFingerprint` | The fingerprint of that commit's code. |
| `data.forced` | `true` only when an override was recorded. On a dry run, when it would be. |
| `data.forceReason` | The recorded reason, or `null`. |
| `data.publish` | The publish, with the fields [`publish --json`](publish.md#--json) returns. `null` on a dry run of a `"code-first"` deploy. |
| `data.upload` | The upload, or `null` for `"content"`. See below. |
| `data.secrets` | `{ "inherited", "extra" }`: the names of the secrets carried over, and those among them `example.env.secrets` doesn't declare. Names only. |

`data.upload`:

| Field | Value |
| --- | --- |
| `versionId` | The Worker version the upload made. `null` on a dry run, and when Cloudflare failed the read after the upload. |
| `deployed` | `true` when Cloudflare reports that version as the one it serves. `false` on a dry run; `null` when the read failed. |
| `readBackFailed` | `true` when the upload succeeded and the read after it failed. |
| `moduleCount`, `sizeBytes` | What was bundled. |
| `compatibilityDate` | The compatibility date sent. |
| `plainText` | The names of the plain-text bindings. |
| `durableObjects` | One `{ "className", "bindingName", "status" }` for each declared class. `status` is `"present"`, `"created"`, or, on a dry run, `"pending"` for a class the upload would create. |
| `deletedDurableObjects` | One `{ "className", "status" }` for each class in `WORKER.deletedDurableObjects`. `status` is `"deleted"`, `"absent"` when the Worker didn't have the class, or, on a dry run, `"pending"` for a class the upload would delete. |

`data.recovery`:

| Field | Value |
| --- | --- |
| `runningBuildUnreachable` | `true` when the running build did not answer, so the code went first. |
| `newestVersionNotServed` | `true` when the Worker served a version that was not its newest (a rollback). |
| `servedVersionId` | The Worker version that was being served before the deploy. |
| `newestVersionId` | The Worker's newest version before the deploy: the one whose secrets an upload carries over. The same as `servedVersionId` unless `newestVersionNotServed` is `true`. |

No token, deploy key, or secret value is ever in the output.

A refusal carries `data` beside `error`. Those of exit `10` and `15` to `21`
are listed in [publish.md](publish.md#--json). The others:

| `error.code` | `data` |
| --- | --- |
| `WorkerVersionNotDeployed` | `{ "worker", "latestVersionId", "servedVersionIds" }`. |
| `BundleFailed` | `{ "diagnostics": [ { "importer", "specifier", "line", "column", "message" } ] }`. |
| `DeployIncomplete` | `{ "buildId", "versionId", "stage" }`. `stage` is `"waiting"` (the new build never answered) or `"publishing"`. |

`data` is at the top of the object, beside `error`, not inside it:

```
$ kixx-dev deploy -e production --json 2>/dev/null
{"ok":false,"command":"deploy","error":{"code":"BundleFailed","exitCode":23,"message":"..."},"data":{"diagnostics":[{"importer":"./app/app.js","specifier":"./missing.js","line":3,"column":0,"message":"..."}]}}
```

New fields may be added to these objects. Fields are not removed or renamed.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The commit was deployed. For a dry run: every check passed. |
| `2` | A mistake in an option or a setting, a problem with the repository, or Cloudflare or the site refused. |
| `3` | Not inside a Kixx project, or the project's version is not supported. |
| `10` | The content has problems. |
| `12` | git is not installed. |
| `15` to `24` | One of the refusals in [the table above](#when-a-deploy-is-refused). |

See [commands.md](commands.md#exit-codes) for the whole table.
