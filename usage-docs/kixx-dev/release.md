# `kixx-dev release` — Release History and Emergency Rollback

Two commands. `release list` shows what has been published to one of your
[environments](env.md) and what its site is serving. `release assign` moves
the site back to an earlier Release in an emergency.

```sh
kixx-dev release list -e <environment> [directory]
kixx-dev release assign <release-id> -e <environment> [directory]
```

| Option | What it does |
| --- | --- |
| `-e`, `--environment <name>` | The environment, such as `production`. Required. |

The project is found from `directory`, or from the working directory when
you pass none; see
[configuration.md](configuration.md#how-a-project-is-found).

Both commands need what [`kixx-dev publish`](publish.md#what-you-need) needs
to reach your site: an environment with a site origin, and its deploy key.
Neither runs git, so neither needs a git repository, a clean working tree, or
any particular commit checked out.

## The words

Your site serves a **Release**: one complete, checked copy of your content.
Every [publish](publish.md) stores a Release and tells a **build** of your
site to serve it. A build is one start of your server's code, named by the
`BUILD_ID` it was started with.

An **Activation** is a record that a build changed from one Release to
another: when, why, and from which commit. A build's Activations are its
history.

## `kixx-dev release list`

```sh
kixx-dev release list -e production
```

```
Environment:    production
Site origin:    https://www.example.com
Running build:  v12
Live Release:   kq3vhm5zj2wd7xnb4tcy6r2aoe
Live commit:    1f3a9c0b7d2e (1f3a9c0b7d2e4f5a6b7c8d9e0f1a2b3c4d5e6f70)

Releases, newest first:

kq3vhm5zj2wd7xnb4tcy6r2aoe  (live)
  Created:  2026-12-03T10:15:02.118Z by Deploy key
  Commit:   1f3a9c0b7d2e
  Size:     41 objects, 1.2 MB

d7b2nfx4pwa5ymc3ezq6ho2ktu
  Created:  2026-12-01T16:40:11.902Z by Deploy key
  Commit:   8b2d4e6f8a0c
  Size:     40 objects, 1.2 MB

Activations of build "v12", newest first:

WHEN                      REASON   RELEASE                     COMMIT        BY
2026-12-03T10:15:03.004Z  publish  kq3vhm5zj2wd7xnb4tcy6r2aoe  1f3a9c0b7d2e  Deploy key
2026-12-02T09:01:44.570Z  publish  d7b2nfx4pwa5ymc3ezq6ho2ktu  8b2d4e6f8a0c  Deploy key
```

It has three parts.

**What is live.** The build your server is running, the Release that build
serves, and the commit that content was published from.

**Releases, newest first.** The 20 newest Releases stored for the
environment, whichever build they were published for. Each has its whole id
on a line of its own, when it was created and by whom, the commit it was
first published from, and its size. The one the running build serves is
marked `(live)`.

**Activations of the running build, newest first.** The 20 newest times
that build changed to another Release. `REASON` is what the change was
recorded as: `publish`, `rollback`, `carry-forward`, or `restore`.
`kixx-dev publish` records `publish`, and `kixx-dev release assign` records
`rollback`. `COMMIT` is the commit that change was published from. When a
publish overrode a refusal with [`--force`](publish.md#--force---reason),
its reason is printed under its row.

A line says so when older Releases or older Activations exist. There is no
option for more: the newest are what you need before a rollback.

When your server was started with no `BUILD_ID`, or the build it runs has
no Release yet, `release list` says so and shows the Releases alone.

A Release keeps the commit it was first published from. Publishing the same
content again from a later commit stores no new Release, so a Release's
`Commit` can be older than the commit it is live from. The Activations show
the commit of each publish.

## `kixx-dev release assign`

```sh
kixx-dev release assign d7b2nfx4pwa5ymc3ezq6ho2ktu -e production
```

**This is the emergency rollback.** It points the build your site is running
back at a Release that build served before. The site serves the older
content at once, with no restart.

Copy the Release's id from `release list`.

```
Rolled back build "v12".

Environment:  production
Site origin:  https://www.example.com
Live now:     d7b2nfx4pwa5ymc3ezq6ho2ktu
Live before:  kq3vhm5zj2wd7xnb4tcy6r2aoe
Commit:       8b2d4e6f8a0c (8b2d4e6f8a0c2e4f6a8b0c2d4e6f8a0b1c3d5e7f)

The commit is the one this Release was last live with on build "v12". The site
now records it as the commit its content comes from.

Warning: The site now serves an older Release than the branch holds, so git is
ahead of the site. The next publish from the branch puts the newer content back.
To make the rollback last, revert the change in git, push, and publish.
```

It moves one pointer on your site and does nothing else. It uploads nothing,
compiles nothing, and **changes nothing in git**.

### Make a rollback last

After a rollback your branch still holds the content you rolled back from.
Git is ahead of the site, and the next `kixx-dev publish` from the branch
puts that content back.

So a rollback buys you time. To make it last, undo the change in git and
publish the result:

```sh
git revert <commit>
git push
kixx-dev publish -e production
```

See [Undo and restore](publish.md#undo-and-restore). When you have time to
do that instead of a rollback, do that instead: it leaves your branch and
your site in step.

### Which Releases you can go back to

**Only a Release the running build has already served.** Those are the
Releases in the Activations that `release list` prints.

`release assign` finds the last time the running build changed to that
Release, and records the commit of that publish as the commit the site's
content now comes from. That is the `Commit` it prints. It is not always the
commit the Release was first published from: when the same content was
published again from a later commit, the later commit is the one the build
went live with.

The search covers the build's 1,000 newest Activations.

Any other Release is refused, with exit `2`, and nothing is changed:

- **A Release from before a code deploy.** A deploy starts a new build, and
  a build's history starts with the content it was staged with. A Release
  that only earlier builds served was written for other code, and content
  goes live only on the code it was written for. Either redeploy the older
  code, or bring the content back through git: restore it in a commit, push,
  and publish (on Cloudflare, when the commit changes code too, with
  [`kixx-dev deploy`](deploy.md)). See
  [Undo and restore](publish.md#undo-and-restore).
- **An id that names no Release.** Check it against `release list`.
- **A Release whose last publish recorded no commit.** Only a server running
  in development takes a publish without a commit. There is then no commit
  to go back to. Restore the content in git, push, and publish.

When the Release is already live, `release assign` says so, changes nothing,
and exits `0`.

### When a rollback is refused

Each of these has written nothing to your site.

| Exit | `error.code` | Why | What to do |
| --- | --- | --- | --- |
| `2` | `UsageError` | The running build never served the Release, the id names no Release, or the publish that made it live recorded no commit. | See [Which Releases you can go back to](#which-releases-you-can-go-back-to). |
| `2` | `UsageError` | The server was started with no `BUILD_ID`, so it runs no build. | Stage content for a build with `kixx-dev publish -e <env> --build-id <id>`, and start the server with that `BUILD_ID`. |
| `2` | `BuildPointerConflictError` | Someone else published to the build while this command ran. | Run `kixx-dev release list` to see what is live now, and decide again. |
| `19` | `BuildCodeUnknown` | The running build has no code recorded, so the server can't tell which content was written for it. | Stage the build from the commit whose code it runs: `kixx-dev publish -e <env> --build-id <id>`. |
| `21` | `BuildNotFound` | The running build has no Release assigned yet, so there is nothing to roll back. | Stage it: `kixx-dev publish -e <env> --build-id <id>`. |

When the request that moves the pointer gets no answer
(`ServerUnreachableError`), the rollback may or may not have been applied.
Run the same command again. It is safe: when the rollback did go through, the
second run says the Release is already live.

## What both commands refuse

These exit `2`, each with a message that names the fix:

- No `-e`, an environment that is not set up, no site origin recorded, or
  no deploy key. `-e development` is refused too: `development` is the
  local environment [`kixx-dev dev`](dev.md) runs, and it has no site.
- The site could not be reached (`ServerUnreachableError`), stayed
  overloaded (`ServerOverloadedError`), or refused the deploy key
  (`DeployKeyRejectedError`). When the key is refused, the server's
  `DEPLOY_KEY_HASH` is not the hash of the key `kixx-dev` read; see
  [deploy-key.md](deploy-key.md).
- The site runs a version of Kixx this `kixx-dev` can't talk to
  (`UnsupportedServerError`).

Exit `3` means the command was not run inside a supported Kixx project.

## `--json`

With `--json`, stdout holds one JSON object and the text above goes to
stderr. The deploy key is never in the output.

### `release list --json`

| Field | Value |
| --- | --- |
| `data.environment` | The environment's name. |
| `data.origin` | Its site origin. |
| `data.runningBuildId` | The build the server is running, or `null` when it was started with no `BUILD_ID`. |
| `data.liveReleaseId` | The Release that build serves, or `null` when it has none. |
| `data.liveSourceRevision` | The commit the live content was published from, or `null`. |
| `data.releases` | The 20 newest Releases, newest first. Each is `{ "releaseId", "createdAt", "createdBy", "objectCount", "totalBytes", "sourceRevision", "live" }`. `createdBy` is `{ "type", "id", "name" }`. `sourceRevision` is the commit the Release was first published from, or `null`. `live` is `true` for the Release the running build serves. |
| `data.releasesHasMore` | `true` when older Releases exist. |
| `data.activations` | The 20 newest Activations of the running build, newest first, as your site reports them: `{ "buildId", "assignmentId", "fromReleaseId", "toReleaseId", "activatedAt", "reason", "actor", "sourceRevision", "summary", "forceReason" }`. Empty when no build is running or the build has no Release. |
| `data.activationsHasMore` | `true` when older Activations exist. |

### `release assign --json`

| Field | Value |
| --- | --- |
| `data.environment` | The environment's name. |
| `data.origin` | Its site origin. |
| `data.buildId` | The build the server is running. |
| `data.releaseId` | The Release the build serves now. |
| `data.previousReleaseId` | The Release it served before the command. The same one when `unchanged`. |
| `data.assignmentId` | The id of the build's assignment now. |
| `data.sourceRevision` | The commit the rollback recorded: the one the Release was last live with on this build. `null` when `unchanged`. |
| `data.codeFingerprint` | The fingerprint of the build's code, which the rollback sent with it. `null` when `unchanged`. |
| `data.unchanged` | `true` when the Release was already live, so nothing was changed. |
| `data.warning` | The warning that git is now ahead of the site, as one string. `null` when `unchanged`. |

A refusal with exit `19` or `21` carries `data` beside `error`:
`{ "buildId" }`. A refusal of the request that moves the pointer carries
`{ "releaseId", "buildId" }`: `BuildPointerConflictError`, a
`ServerUnreachableError` from that request, and a `19` or `21` the site
answers to it.

New fields may be added to these objects. Fields are not removed or renamed.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | `release list`: the history was read. `release assign`: the site was rolled back, or the Release was already live. |
| `2` | A mistake in an option or a setting, a Release that can't be rolled back to, or the site could not take the request. |
| `3` | Not inside a Kixx project, or the project's version is not supported. |
| `19`, `21` | `release assign`: the running build has no code recorded, or no Release. |

See [commands.md](commands.md#exit-codes) for the whole table.
