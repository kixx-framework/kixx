# Data Migrations

A migration is a module the app or a plugin declares in its manifest. An operator runs it, one bounded batch per request, through the Admin API's migrations endpoints, which take the deploy key; `kixx-dev admin migrations` is their command-line client. Nothing runs a migration automatically: not startup, not a deploy. The `Migration` ledger, a document store collection, records committed real-run progress; dry-run progress belongs to the caller.

The endpoints and the run lifecycle (resume, `force`, conflicts) are in `usage-docs/kixx-app/admin-api.md`.

## Declaring a Migration

Ids are permanent and unique across the app and every installed plugin: `YYYY-MM-DD-short-kebab-description` (for example `2026-12-20-create-visits`). Never rename or reuse an id after deployment, even after removing its migration.

1. Write the module, for example `app/migrations/2026-12-20-create-visits.js` (a plugin keeps its own under its directory).
2. List it in the manifest: the app in `app/app.json`, a plugin in its `plugin.json`. Module paths are relative to the manifest's directory (`app/` for the app).

    ```json
    "migrations": [
        { "id": "2026-12-20-create-visits", "module": "./migrations/2026-12-20-create-visits.js" }
    ]
    ```

3. Regenerate the project's generated files (`kixx-dev generate`). The generated registries import every declared module statically and hand the list to the app.

The endpoints list migrations in id order, so the date orders them across plugins and the app. A declared migration's module is checked on the first request to the endpoints: it must export `description` and `migrate`, and a bad one fails the request with a message naming its owner and id. Keep deployed migrations declared so their ledger history stays visible.

## Module Contract

```js
export const description = 'Backfill the role on every user.';

export async function migrate(context, params) {
    const { cursor, dryRun } = params;

    // Process one bounded batch through registered Collections or gateways.

    return {
        done: false,
        cursor: nextCursor,                    // null exactly when done
        stats: { scanned: 100, updated: 12 },  // finite numbers only
    };
}
```

- **`description`** is a non-empty string for operators. The endpoints show it.
- **Input.** `context` is the request context; access data only through its Collections, gateways, and services. `params.cursor` is `null` on the first batch, otherwise the previous batch's cursor (from the ledger for real runs, from the caller for dry runs).
- **Output.** `done` is a boolean. `cursor` is `null` exactly when `done`, otherwise a non-empty string different from the input. `stats` holds finite numeric counters; keep names stable so real runs can sum them.
- **Cursors are opaque.** Pass Collection cursors through unchanged; never parse, alter, combine, or synthesize them. Rebuild the identical scan or query (type, index, order, bounds) on every batch.
- **One bounded batch per call**, with comfortable headroom under every runtime limit. On Cloudflare a request may make at most 1,000 database queries. The caller drives the next batch.
- **Idempotent writes.** Check current state and skip writes already applied. Application writes and the ledger commit are not atomic, so a batch may replay after an interruption or a ledger race.
- **Dry runs** (`params.dryRun`) do the same reads, selection, skips, and counting as a real run, but no application-data writes or external mutations.
- **Errors.** Handle expected record-level concurrency and domain failures deliberately. On a real run any throw marks the ledger `failed` (best effort), and the next run resumes from the last committed cursor. Expected errors (`error.expected === true`) reach the operator unchanged; others are wrapped in `AssertionError`. On a real run, `InvalidCursorError` becomes a `409` requiring `force`; a dry run rethrows it unchanged.

## Creating Tables

A table collection's table (see `collections.md`) is created by an ordinary migration. Its one batch sends idempotent `CREATE … IF NOT EXISTS` statements through the `DocStoreDatabase` service's `batch()`, so they all take effect or none does, and a re-run changes nothing. A dry run does nothing.

`app/migrations/2026-12-20-create-visits.js`:

```js
export const description = 'Create the visits table.';

export async function migrate(context, { dryRun }) {
    if (!dryRun) {
        const db = context.getService('DocStoreDatabase').getDatabase(context);

        await db.batch([
            db.prepare('CREATE TABLE IF NOT EXISTS visits (id INTEGER PRIMARY KEY, path TEXT NOT NULL, visited_at TEXT NOT NULL)'),
            db.prepare('CREATE INDEX IF NOT EXISTS visits_path_visited_at ON visits (path, visited_at)'),
        ]);
    }

    return { done: true, cursor: null, stats: {} };
}
```

Don't use `BEGIN` or `COMMIT`: D1 refuses them, and so does the service on Node.js. Until the operator runs the migration, the table's collection throws `TableNotReadyError`, naming the migration when the collection sets `static MIGRATION`.

To change a table later, add a new migration. Prefer adding a column (`ALTER TABLE … ADD COLUMN`) over rebuilding the table, and make the statement safe to repeat: check `PRAGMA table_info(<table>)` first, because `ADD COLUMN` has no `IF NOT EXISTS`.

## Expand/Contract Deployment

1. Deploy code that accepts both old and new data shapes.
2. Deploy the migration with that compatible code.
3. Dry-run or run it in each environment, staging first.
4. Confirm the ledger reports `applied` and review the stats.
5. Remove support for the old shape only in a later deployment.

A migration must never depend on code absent from its deployed build.

## Authoring Checklist

Confirm every item before calling a migration ready to deploy:

- [ ] Id is permanent, unique, date-prefixed, and declared in the manifest.
- [ ] The module exports `description` and `migrate`.
- [ ] The deployed build tolerates both old and new data shapes.
- [ ] One call processes one bounded batch that fits every runtime limit with headroom.
- [ ] Data access goes only through Collections, gateways, or services, with identical scan and query options on every batch.
- [ ] The Collection cursor is returned unchanged, differs from the input, and is `null` exactly at completion.
- [ ] Every write has a current-state idempotency check.
- [ ] Dry runs share real-run selection logic and perform no writes or external mutations.
- [ ] Stats are finite numeric counters with stable names.
- [ ] Expected concurrency and domain errors are handled deliberately.
