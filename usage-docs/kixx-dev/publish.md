# `kixx-dev publish` — Publish Your Content

Publishes the content of the commit you have checked out to one of your
[environments](env.md): its pages, templates, static assets, and public
files.

```sh
kixx-dev publish -e <environment> [options] [directory]
```

| Option | What it does |
| --- | --- |
| `-e`, `--environment <name>` | The environment to publish to, such as `production`. Required. |
| `--build-id <id>` | Stage the content for this build instead of publishing to the running site. See [the two forms](#the-two-forms). |
| `--dry-run` | Run every check and write nothing. See [`--dry-run`](#--dry-run). |
| `--force` | Publish a commit that doesn't contain the commit the site is serving. Needs `--reason`. See [`--force`](#--force---reason). |
| `--reason <text>` | Why `--force` is used. It is recorded with the publish. |

The project is found from `directory`, or from the working directory when
you pass none; see
[configuration.md](configuration.md#how-a-project-is-found).

## What a publish is

Your site serves a **Release**: one complete, checked copy of your content.
A publish compiles your content, stores it on the server as a new Release,
and tells a **build** of your site to serve it. A build is one start of your
server's code, named by the `BUILD_ID` it was started with.

Every Release comes from a commit. The environment's git branch is the
source of truth for its content, so `publish` only publishes a commit that
is on that branch, exactly as git has it.

## What you need

- **An environment with a site origin.** Record it with
  [`kixx-dev env create <name> --origin <url>`](env.md#kixx-dev-env-create).
- **The environment's deploy key**, in the `KIXX_DEPLOY_KEY` environment
  variable or in `.kixx/secrets.json`. See
  [the deploy key](env.md#the-deploy-key).
- **A git repository** with your project as its top folder and a remote
  named `origin`. `kixx-dev` runs your local `git`.
- **A clean working tree**, on a commit that is pushed to the environment's
  branch on `origin`.

`publish` checks all of this, in that order, before it contacts your site,
and it writes nothing to your site until every check has passed. A publish
that is refused leaves nothing behind.

## The two forms

### Publish content to the running site

```sh
kixx-dev publish -e production
```

This is the everyday publish. It makes the build your site is running serve
the new content, with no restart.

It works only when the commit has the **same code** as the running build.
Content goes live only on the code it was written for. A commit that
changes nothing but content since the build was staged qualifies. See
[This commit changes code](#this-commit-changes-code) for the other case.

```
$ kixx-dev publish -e production
Checking the git repository.
Compiling the content.
Checking that the commit is on the branch "main" of the git remote "origin".
Connecting to the "production" environment at https://www.example.com.
Checking the commit against what the site is serving.
Comparing the content with what the server stores.
Uploading 2 content objects and creating the Release.
Assigning Release kq3vhm5zj2wd7xnb4tcy6r2aoe to build "v12".

Content-only publish to build "v12".

Environment:  production
Site origin:  https://www.example.com
Branch:       main
Commit:       1f3a9c0b7d2e (1f3a9c0b7d2e4f5a6b7c8d9e0f1a2b3c4d5e6f70)
Release:      kq3vhm5zj2wd7xnb4tcy6r2aoe
Objects:      41 total; 39 already stored; 2 uploaded

The site is serving this content now.
```

Only content the server doesn't have yet is uploaded. Files in a content
directory that no content rule matched, such as a `README.md` in
`templates/`, are listed as information and are not published.

### Stage content for a build: `--build-id`

```sh
kixx-dev publish -e production --build-id v13
```

This stores the content, assigns it to the build `v13`, and records this
commit's code as that build's code. Nothing changes on the running site.
The content goes live when your server starts with `BUILD_ID=v13`.

Use it on a Node.js or Deno host whenever the commit changes code, and for
the first publish to a new site. On Cloudflare,
[`kixx-dev deploy`](deploy.md) stages the content and uploads the code in
one step.

Run it again with the same commit and the same build id as often as you
like. A build id names the code of one commit: staging another commit under
an id that is already taken is refused (exit `20`), so choose a new id for
each commit you deploy.

**What a build id may hold.** Letters, digits, `_`, `.`, and `-`, with no
dot at the start and no two dots in a row, in at most 256 characters:
`v13`, `2026-12-03.1`, `build_42`. Your server refuses to start with any
other `BUILD_ID`, so content staged under one could never go live.
`publish` refuses such an id before it does anything else. A timestamp with
colons, such as `2026-12-03T10:00:00Z`, is not a build id.

## Deploying on a Node.js or Deno host

The first publish to a new site, and every deploy of new code, is the same
four steps:

1. On the host, check out the environment's branch at the commit you are
   deploying.
2. Set the environment's `.env.<env>` file and its secrets, the
   `DEPLOY_KEY_HASH` among them.
3. Stage the content for the next build, from a checkout of that same
   commit:

   ```sh
   kixx-dev publish -e production --build-id v13
   ```

4. Restart the server with `BUILD_ID=v13`.

The restart is what puts the new code and the new content live, together.
After that, publish content changes with `kixx-dev publish -e production`
until the next commit that changes code.

Your site's own server takes the publish, so it must be running for step 3.
A new site has no build yet: start its server with no `BUILD_ID` first. It
takes the publish, and serves no pages until step 4.

A server that was started with no `BUILD_ID` has no build to publish
content to: `publish` without `--build-id` exits `2` and says so.

## When a publish is refused

Each refusal has its own exit code, and its message says what to do next.
None of them has written anything to your site.

| Exit | Name | Why | What to do |
| --- | --- | --- | --- |
| `10` | `ContentCheckFailed` | Your content has problems. `publish` prints the same report as [`kixx-dev check`](check.md). | Fix them. |
| `15` | `WorkingTreeDirty` | Files on disk differ from the commit: uncommitted changes, untracked files, or [git-ignored content files](#git-ignored-content-files). A Release must be exactly what its commit holds. | Commit or stash your changes. |
| `16` | `CommitNotPushed` | The commit is not on the environment's branch on the git remote `origin`, or `origin` has no such branch. | `git push origin HEAD:<branch>`. |
| `17` | `LiveCommitNotContained` | The site is serving content from a commit yours doesn't include. | [Pull first](#pull-first). |
| `18` | `CodeFingerprintMismatch` | The commit's code differs from the running build's code. | [Deploy the code](#this-commit-changes-code). |
| `19` | `BuildCodeUnknown` | The build has no code recorded, so the server can't compare. | Stage the build: `kixx-dev publish -e <env> --build-id <id>`. |
| `20` | `BuildCodeMismatch` | With `--build-id`: the build id already names another commit's code. | Choose a new build id. |
| `21` | `BuildNotFound` | The running build has no Release assigned yet. | Stage it: `kixx-dev publish -e <env> --build-id <id>`. |

These exit `2`, each with a message that names the fix:

- No `-e`, an environment that is not set up, no site origin recorded, or
  no deploy key. `-e development` is refused too: `development` is the
  local environment [`kixx-dev dev`](dev.md) runs, and it has no site.
- `--force` without `--reason`, or `--reason` without `--force`.
- A `--build-id` that is not a build id.
- The project is not in a git repository, is not the top folder of its
  repository, has no commit, or has no remote named `origin`.
- git could not fetch from `origin` (`error.code` `GitFetchFailedError`).
  The commit may well be pushed: fix the network or your credentials and
  run it again.
- The site could not be reached (`ServerUnreachableError`), stayed
  overloaded (`ServerOverloadedError`), or refused the deploy key
  (`DeployKeyRejectedError`). When the key is refused, the server's
  `DEPLOY_KEY_HASH` is not the hash of the key `kixx-dev` read; see
  [deploy-key.md](deploy-key.md).
- [Someone else published while this ran](#someone-else-published-while-this-ran)
  (`BuildPointerConflictError`).
- The site runs a version of Kixx this `kixx-dev` can't publish to
  (`UnsupportedServerError`).
- A content object, or the number of them, is over a limit of the server.

Exit `12` means git is not installed. Exit `3` means the command was not run
inside a supported Kixx project.

### Pull first

Exit `17`. Someone published to the site from a commit that yours doesn't
contain: usually an edit made in Studio, or a teammate's publish. Publishing
your commit would silently undo their change.

```sh
git pull            # or: git merge origin/<branch>
git push
kixx-dev publish -e production
```

The message says "run this again": the command you ran, `publish` here.

`publish` compares your commit with the commit of the content the running
build is serving, using your local git. In a shallow clone, such as a CI
checkout, it fetches the history it needs from `origin`.

### This commit changes code

Exit `18`. Your commit changes something outside your content: app code, a
config file, a plugin, a file in `.kixx/`, or Kixx itself. The running build
was started from other code, and content must not go live on code it wasn't
written for.

Deploy the code:

- **On Cloudflare**, run [`kixx-dev deploy -e <environment>`](deploy.md). It
  deploys the code and publishes the content together.
- **On a Node.js or Deno host**, stage the commit under a new build id and
  restart the server with it, as in
  [Deploying on a Node.js or Deno host](#deploying-on-a-nodejs-or-deno-host).

`--force` does not override this.

### Git-ignored content files

`publish` compiles the files on disk, and git doesn't report a file it
ignores. So a file in a content directory that your `.gitignore` hides, such
as `pages/draft/page.html`, would be published from no commit. `publish`
refuses it (exit `15`) and lists each file. Remove the files, or stop
ignoring them and commit them.

### Someone else published while this ran

Exit `2`, `error.code` `BuildPointerConflictError`. Another publish reached
the build between this command's checks and its last step, so nothing was
assigned. Your content is stored on the server and is safe.

Run the same command again. It reads what is live now and checks your commit
against it, so if the other publish came from a commit yours doesn't
contain, you are told to [pull first](#pull-first).

The same goes for a network failure on the last step: the message says the
assignment may or may not have been applied. Running the command again is
safe, and reports what is live.

## `--dry-run`

```sh
kixx-dev publish -e production --dry-run
```

Runs every check and every read, writes nothing, and exits with the code the
real publish would. Use it to find out whether a publish would go through.

```
Dry run of a content-only publish to build "v12".

Environment:  production
Site origin:  https://www.example.com
Branch:       main
Commit:       1f3a9c0b7d2e (1f3a9c0b7d2e4f5a6b7c8d9e0f1a2b3c4d5e6f70)
Objects:      41 total; 39 already stored; 2 to upload

Every check passed. Nothing was written.
```

## `--force --reason`

```sh
kixx-dev publish -e production --force --reason "Replacing the Studio edit of the home page"
```

Overrides one refusal only: exit `17`, a commit that doesn't contain the
commit the site is serving. The site then serves your commit's content, and
the change you published over is no longer live. The override and its reason
are recorded with the publish, in the build's history. A reason is at most
2,000 characters.

`--force` changes nothing else. A working tree with changes (`15`), a commit
that isn't pushed (`16`), and a commit with other code (`18`) are refused as
before.

When the check passes anyway, `publish` says `--force` was not needed and
records no override.

## Undo and restore

Git is the source of truth, so you undo a publish in git and publish the
result.

**Undo a publish.** Revert the commit, push, and publish:

```sh
git revert <commit>
git push
kixx-dev publish -e production
```

**Restore an earlier version.** Commit content equal to the earlier commit's,
push, and publish. For example, to bring back `pages/` as it was at
`<commit>`:

```sh
git restore --source <commit> --staged --worktree -- pages
git commit -m "Restore the pages of <commit>"
git push
kixx-dev publish -e production
```

Both leave your branch and your site in step. For an emergency, there is
also a rollback that moves the site back without a new commit; it leaves git
ahead of the site. See [release.md](release.md).

## In CI

```sh
KIXX_DEPLOY_KEY=<from a repository secret> kixx-dev publish -e production
```

- Hand the job the deploy key as the `KIXX_DEPLOY_KEY` environment variable.
  There is no command-line option for it.
- The environments come from `.kixx/config.json`, which is in your
  repository.
- A default shallow checkout works: `publish` fetches more history only when
  it needs it to compare commits.
- Check out the environment's branch at the commit to publish. `publish`
  publishes the commit that is checked out, and refuses one that is not on
  that branch.
- `publish` never prompts.
- Read the exit code to tell the refusals apart, or use `--json`.

## `--json`

With `--json`, stdout holds one JSON object and the text above goes to
stderr.

| Field | Value |
| --- | --- |
| `data.environment` | The environment's name. |
| `data.origin` | Its site origin. |
| `data.branch` | Its git branch. |
| `data.dryRun` | `true` for a dry run. |
| `data.intent` | `"publish"` for a publish to the running site, `"prestage"` with `--build-id`. |
| `data.buildId` | The build the Release was assigned to. |
| `data.runningBuildId` | The build the server is running, or `null` when it was started with no `BUILD_ID`. |
| `data.releaseId` | The Release's id. `null` on a dry run. |
| `data.assignmentId` | The id of the build's assignment after the publish. `null` on a dry run. |
| `data.sourceRevision` | The commit that was published. |
| `data.codeFingerprint` | The fingerprint of that commit's code. |
| `data.forced` | `true` only when an override was recorded. On a dry run, when it would be. |
| `data.forceReason` | The recorded reason, or `null`. |
| `data.reason` | What the build's history records the publish as: `"publish"`, or `"carry-forward"` when `--build-id` staged the Release the site is already serving, so only the code changes. `null` on a dry run. |
| `data.unchanged` | `true` when the build was already serving this Release. Always `false` on a dry run. |
| `data.objects` | `{ "total", "matched", "uploaded" }`: the Release's content objects, how many the server already had, and how many were uploaded. On a dry run, `uploaded` is how many would be. |
| `data.uploadedResources` | One `{ "type", "pathname", "hash", "size" }` for each object counted in `uploaded`. |
| `data.unmatchedFiles` | Files in a content directory that no content rule matched. |

The deploy key is never in the output.

A refusal carries `data` beside `error`, so a script can act on it:

| `error.code` | `data` |
| --- | --- |
| `ContentCheckFailed` | The content report, as [`check --json`](check.md#--json) returns it. |
| `WorkingTreeDirty` | `{ "entries": [ { "status", "path" } ] }`: each file, with git's two status letters. A git-ignored content file has `"!!"`. |
| `CommitNotPushed` | `{ "branch", "head", "reason" }`. `reason` is `"not-contained"`, or `"branch-missing"` when `origin` has no such branch. |
| `LiveCommitNotContained` | `{ "liveSourceRevision", "head", "branch", "runningBuildId" }`. |
| `CodeFingerprintMismatch` | `{ "buildId", "buildFingerprint", "commitFingerprint", "buildRevision" }`. |
| `BuildCodeUnknown`, `BuildNotFound` | `{ "buildId" }`. |
| `BuildCodeMismatch` | `{ "buildId", "buildRevision", "head" }`. |
| `BuildPointerConflictError` | `{ "releaseId", "buildId" }`. |

`head` is the commit you tried to publish. When the server refuses at the
very last step, `data` also has `releaseId`: the Release that was stored.

```
$ kixx-dev publish -e production --json 2>/dev/null
{"ok":false,"command":"publish","error":{"code":"LiveCommitNotContained","exitCode":17,"message":"..."},"data":{"liveSourceRevision":"8b2d...","head":"1f3a...","branch":"main","runningBuildId":"v12"}}
```

New fields may be added to these objects. Fields are not removed or renamed.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The content was published or staged. For a dry run: every check passed. |
| `2` | A mistake in an option or a setting, a problem with the repository, or the site could not take the publish. |
| `3` | Not inside a Kixx project, or the project's version is not supported. |
| `10` | The content has problems. |
| `12` | git is not installed. |
| `15` to `21` | One of the refusals in [the table above](#when-a-publish-is-refused). |

See [commands.md](commands.md#exit-codes) for the whole table.
