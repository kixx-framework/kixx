# `kixx-dev admin` — Operations with the Deploy Key

`admin migrations` lists the data migrations your app and its plugins
declare on one of your [environments](env.md), and runs them one batch at a
time. `admin jobs` lists an environment's background jobs and schedules,
shows one job, and retries a failed one: see
[Background jobs](#background-jobs). The other `admin` commands are not
available in this version.

```sh
kixx-dev admin migrations -e <environment> [directory]
kixx-dev admin migrations -e <environment> --run <id> [--dry-run | --force] [--cursor <cursor>] [directory]
```

| Option | What it does |
| --- | --- |
| `-e`, `--environment <name>` | The environment, such as `production`. Required. |
| `--run <id>` | Run one batch of the migration with this id. Without it, the command lists. |
| `--dry-run` | With `--run`: preview the batch. Nothing is written, not even the ledger. |
| `--force` | With `--run`: restart an applied or failed migration from the beginning. It runs at once; there is no confirmation. |
| `--cursor <cursor>` | With `--run --dry-run`: the cursor the previous dry-run batch printed. |

`--dry-run`, `--force`, and `--cursor` without `--run` are refused, as are
`--dry-run` with `--force`, and `--cursor` without `--dry-run`. Each exits
`2`.

The project is found from `directory`, or from the working directory when
you pass none; see
[configuration.md](configuration.md#how-a-project-is-found).

## What you need

The same as [`kixx-dev release list`](release.md): an environment with a
site origin, and its deploy key, from the `KIXX_DEPLOY_KEY` environment
variable or `app.environments.<name>.deployKey` in `.kixx/secrets.json`. See
[env.md](env.md) and [deploy-key.md](deploy-key.md).

For `admin migrations`, the app running there must install the doc-store
plugin, which runs the migrations and records their progress in its `Migration` ledger. How to
write a migration is in the plugin's `docs/migrations.md`. For `admin jobs`,
it must install the job-queue plugin. The HTTP API both commands speak is in
the [Admin API](../kixx-app/admin-api.md).

## Listing migrations

```sh
kixx-dev admin migrations -e production
```

```
ID                   OWNER   STATUS   DESCRIPTION
2026-12-18-add-tags  app     pending  Adds tags to every page
2026-12-19-seed      visits  failed   Seeds the visit counters

2026-12-19-seed failed: The migration batch failed.
```

`OWNER` is `app`, or the plugin that declares the migration. `STATUS` is
`pending` before the first real batch, `running` while batches remain,
`failed` after a batch threw, and `applied` when it is done. With no
migrations declared it prints `No migrations are registered.`

## Running a migration

A migration runs one bounded batch per command. Dry-run it first:

```sh
kixx-dev admin migrations -e production --run 2026-12-18-add-tags --dry-run
```

```
Dry-run batch of 2026-12-18-add-tags:
  done: false
  status: dry-run
  stats: {"scanned":100,"updated":40}
  cursor: eyJpZCI6InBhZ2UtMTAwIn0

Next: kixx-dev admin migrations -e production --run 2026-12-18-add-tags --dry-run --cursor eyJpZCI6InBhZ2UtMTAwIn0
```

Run the `Next:` line until a batch says `done: true`, and read the stats.
The `Next:` line is never wrapped, so you can copy it whole. A dry run
writes nothing, so its progress is only the cursor you carry forward.

Then run it for real, the same way:

```sh
kixx-dev admin migrations -e production --run 2026-12-18-add-tags
```

```
Running on production (https://www.example.com)
Batch of 2026-12-18-add-tags:
  done: false
  status: running
  stats: {"scanned":100,"updated":40}

Next: kixx-dev admin migrations -e production --run 2026-12-18-add-tags
```

The first line names the environment and its site, so a wrong `-e` shows.
A real run takes no cursor: the ledger stores its progress, and each batch
continues from the last committed one. Repeat until `done: true` and
`status: applied`, then list again to check.

A batch that throws marks the migration `failed`. Fix the migration, deploy
it, and run it again: it resumes from its last committed batch. `--force`
restarts a failed or applied migration from the beginning. It never undoes
data the migration already wrote, which is why a migration's writes must be
safe to repeat.

## When a run is refused

| Exit | `error.code` | What happened | What to do |
| --- | --- | --- | --- |
| `25` | `MigrationNotFound` | The app on that environment declares no migration with that id. | List the migrations, and check the id and that the code which declares it is deployed. |
| `26` | `MigrationConflict` | The migration is already applied. | Pass `--force` only if you mean to run it again from the beginning. |
| `26` | `MigrationConflict` | Its stored cursor is invalid, so it is now failed. | Restart it with `--force`. |
| `26` | `MigrationConflict` | Another run advanced it first. | List the migrations, then run it again without `--force`. |
| `27` | `MigrationFailed` | The batch failed on the server. After a real batch, the ledger records it as failed and the message quotes its error. | Fix the migration and deploy it, then run it again, or restart it with `--force`. |
| `2` | `UsageError` | The server refused the dry-run cursor. | Start the dry run again without `--cursor`. |

Both forms of the command also refuse what `release list` refuses, with the
same codes: `DeployKeyRejectedError` when the site refuses the deploy key,
`ServerUnreachableError` when the site can't be reached or has no migrations
endpoint (its app doesn't install doc-store), `ServerOverloadedError` when
it stays overloaded, and a plain `UsageError` when it is refusing requests
from your address after too many with a wrong key. Each exits `2`.

## `--json` for migrations

The deploy key is never in the output. For `admin migrations` without
`--run`, `data` is:

```json
{
  "environment": "production",
  "origin": "https://www.example.com",
  "migrations": [
    {
      "id": "2026-12-18-add-tags",
      "owner": "app",
      "description": "Adds tags to every page",
      "status": "pending",
      "stats": null,
      "batchCount": null,
      "startedBy": null,
      "startedAt": null,
      "completedAt": null,
      "error": null
    }
  ]
}
```

With `--run`, `data` is:

```json
{
  "environment": "production",
  "origin": "https://www.example.com",
  "migration": { "id": "2026-12-18-add-tags", "status": "running" },
  "batch": { "dryRun": false, "done": false, "cursor": null, "stats": { "scanned": 100, "updated": 40 } }
}
```

`migration.status` is the ledger's after the batch, or `dry-run`.
`batch.cursor` is what the next dry-run batch takes; it is `null` when the
batch is done, and after a real batch, whose cursor stays on the server.

A refusal with exit `25`, `26`, or `27` carries `data.id`. Exit `26` adds
`data.conflict`: `already-applied`, `cursor`, or `concurrency`. Exit `27`
adds `data.status` and `data.error`, the ledger's, each `null` when not
known.

## Background jobs

```sh
kixx-dev admin jobs -e <environment> [--status <status>] [--name <name>] [--limit <n>] [--cursor <cursor>] [directory]
kixx-dev admin jobs -e <environment> --show <id> [directory]
kixx-dev admin jobs -e <environment> --retry <id> [directory]
kixx-dev admin jobs -e <environment> --schedules [directory]
```

| Option | What it does |
| --- | --- |
| `-e`, `--environment <name>` | The environment, such as `production`. Required. |
| `--status <status>` | List only jobs that are `pending`, `running`, `completed`, or `failed`. |
| `--name <name>` | List only jobs with this name. |
| `--limit <n>` | The most jobs to list, from 1 to 200. The default is 50. |
| `--cursor <cursor>` | List the next page: the cursor the previous one printed. |
| `--show <id>` | Print everything about one job. |
| `--retry <id>` | Queue a failed job again. It runs at once; there is no confirmation. |
| `--schedules` | List the recurring schedules. |

`--show`, `--retry`, and `--schedules` go one at a time, and never with a
filter. Any other mix exits `2`.

### Listing jobs

```sh
kixx-dev admin jobs -e production --status failed --limit 2
```

```
ID                                    NAME           STATUS  ATTEMPT  RUN AT
0b9f6f0e-6d0f-4c35-9a53-5b1c1f6f0a11  send-digest    failed  5/5      2026-12-31T09:00:00.000Z
7d3c2a44-1f0e-4b7e-8f57-2f6f7a1c9e02  expire-invite  failed  1/5      2026-12-31T08:00:00.000Z

Next: kixx-dev admin jobs -e production --status failed --limit 2 --cursor WzE3OTg3MDc2MDAwMDAsIjdkM2MiXQ
```

The newest job is first. `ATTEMPT` is the attempts started, of the most
allowed. A job that waits to be retried is `pending`. The `Next:` line is
there when there are more jobs. It holds the same filters, and is never
wrapped, so you can copy it whole.

Finished jobs are deleted after a while: completed ones after 7 days and
failed ones after 30, unless your app's config says otherwise.

### Showing and retrying a job

`--show` prints every field of a job, with its payload as JSON, and its last
error with the stack. A payload holds whatever your app put in it, so mind
where you paste it.

`--retry` queues a failed job again, from its first attempt:

```
Retrying on production (https://www.example.com)
Queued job 0b9f6f0e-6d0f-4c35-9a53-5b1c1f6f0a11 (send-digest) again.

To see how it went: kixx-dev admin jobs -e production --show 0b9f6f0e-6d0f-4c35-9a53-5b1c1f6f0a11
```

The request is sent once. When the site gives no answer, the job may have
been queued all the same: look at it with `--show` before you retry again.

### Listing schedules

`--schedules` lists each recurring job with its cron expression, in UTC, its
next run, and the last job it queued. On Cloudflare, schedules start with the
first request after a deploy, and this command is such a request.

### When a jobs command is refused

| Exit | `error.code` | What happened | What to do |
| --- | --- | --- | --- |
| `33` | `JobNotFound` | The queue holds no job with that id. A finished job may have been deleted. | List the jobs, and check the id and the environment. |
| `34` | `JobConflict` | The job can't be retried: it isn't failed, or an active job holds its key or its schedule. The message quotes the site's reason. | Look at it with `--show`. If another job holds its key, that one does the work. |
| `2` | `UsageError` | The site refused a filter. The message quotes why. | Correct the filter. |
| `2` | `ServerUnreachableError` | No jobs endpoint answered a list. | Check that the app there installs the job-queue plugin: `kixx-dev add job-queue`, then deploy. |

The other refusals are those of `admin migrations`, with the same codes.

### `--json` for jobs

A list's `data` is `{ "environment", "origin", "jobs", "cursor" }`. `cursor`
is `null` on the last page. With `--show` and `--retry` it is
`{ "environment", "origin", "job" }`. A job is:

```json
{
  "id": "0b9f6f0e-6d0f-4c35-9a53-5b1c1f6f0a11",
  "name": "send-digest",
  "key": null,
  "scheduleName": null,
  "payload": { "userId": 7 },
  "status": "failed",
  "attempt": 5,
  "maxAttempts": 5,
  "runAt": "2026-12-31T09:00:00.000Z",
  "scheduledFor": null,
  "createdAt": "2026-12-31T08:00:00.000Z",
  "updatedAt": "2026-12-31T09:00:01.000Z",
  "finishedAt": "2026-12-31T09:00:01.000Z",
  "lastError": { "name": "OperationalError", "message": "…", "stack": "…", "expected": true }
}
```

With `--schedules` it is `{ "environment", "origin", "schedules" }`, each
schedule `{ "name", "cron", "nextRunAt", "lastEnqueuedAt", "lastJobId" }`. The
last two are `null` before the first run. Exits `33` and `34` carry
`data.id`.

## Exit codes

`0` when the command did what you asked: for `admin migrations`, whether or
not the migration is done. Otherwise one of the codes above; the full table is in
[commands.md](commands.md#exit-codes).
