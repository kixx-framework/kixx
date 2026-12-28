# `kixx-dev admin` — Operations with the Deploy Key

`admin migrations` lists the data migrations your app and its plugins
declare on one of your [environments](env.md), and runs them one batch at a
time. The other `admin` commands are not available in this version.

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

The app running there must install the doc-store plugin, which runs the
migrations and records their progress in its `Migration` ledger. How to
write a migration is in the plugin's `docs/migrations.md`. The HTTP API the
command speaks is in the [Admin API](../kixx-app/admin-api.md).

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

## `--json`

The deploy key is never in the output. Without `--run`, `data` is:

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

## Exit codes

`0` when the list or the batch finished, whether or not the migration is
done. Otherwise one of the codes above; the full table is in
[commands.md](commands.md#exit-codes).
