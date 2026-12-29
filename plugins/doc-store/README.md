Doc Store
=========

The doc-store plugin: a document store with secondary indexes. Documents are JSON, stored by `type` and `id` in one SQLite table: a `node:sqlite` database file on Node.js and Deno, a D1 database on Cloudflare. Your app code is the same on both.

It registers three services:

- `DocumentStore` - the store your code calls: `get`, `put`, `create`, `update` (with optimistic concurrency), `delete`, `scan` (ordered by sort key or creation time), and `query` (ordered by a secondary index). It checks every argument before the engine sees it.
- `DocumentStoreEngine` - the platform's engine underneath, registered by the plugin's Node.js or Cloudflare adapter. You don't call it directly.
- `DocStoreDatabase` - SQL on the same database, for tables of your own beside the documents. Its handle has D1's statement API (`prepare`, `bind`, `first`, `all`, `run`, `batch`) and keeps to D1's rules on every platform.

Import the plugin's classes from `mod.js`, never from a file inside it: the Collection and Record bases for documents and for tables of your own, the error classes, the ISO date-time helpers, and the migration transaction scripts. `docs/collections.md` is the guide to Collections, Records, indexes, table collections, and the SQL interface.

Installing
----------

```
kixx-dev add doc-store
```

It copies the plugin into your project's `plugins/doc-store/`, rewrites the generated files, and records the plugin in `kixx.lock.json`. In a project with a `cloudflare-config.jsonc` it also writes the database's name into each environment, as `DOCUMENT_STORE.databaseName`; `kixx-dev cloudflare provision` then creates the database and records its id. On Node.js and Deno nothing else is needed: the default puts the database file in the app's data directory. See `usage-docs/kixx-dev/add.md`.

`kixx-dev remove doc-store` takes the plugin's code out again, once no installed plugin depends on it. The database and its data stay. See `usage-docs/kixx-dev/remove.md`.

Migrations
----------

The app and plugins declare migrations in their manifests (`migrations`). An operator runs each one, one bounded batch per request, through two endpoints the plugin mounts behind the deploy key:

- `GET /admin-api/v1/migrations` lists every declared migration with its owner and status.
- `POST /admin-api/v1/migrations/:id/run` runs one batch, or a dry run, or restarts with `force`.

Progress is kept in the `Migration` collection, a ledger in the document store, which the plugin registers. Nothing runs at startup. `docs/migrations.md` is the guide; `usage-docs/kixx-app/admin-api.md` documents the endpoints, and `kixx-dev admin migrations` (`usage-docs/kixx-dev/admin.md`) calls them for you.

Configuration
-------------

One config key, `DOCUMENT_STORE`. The plugin declares no secret.

| Target | Block | Default |
| --- | --- | --- |
| Node.js and Deno | `{ "path": "<file>" }` | `data/document-store.sqlite`, resolved like core's other store paths |
| Cloudflare | `{ "bindingName", "databaseName", "databaseId" }` | `bindingName` is `"DOCUMENT_STORE"`; the database name and id are each environment's own |

The manifest declares the Cloudflare block as a D1 database (`cloudflare.d1Databases`). Nothing opens a database at startup: Node.js opens the file on the first operation, and Cloudflare reads the binding from the request's environment on every call. On Node.js the engine and `DocStoreDatabase` share one connection to the file. Closing the app closes it.

Secondary indexes
-----------------

Declare indexes from any `register()` or `initialize()` hook, the app's or a plugin's:

```javascript
export function register(context) {
    context.getService('DocumentStore').defineIndexes([
        { name: 'user_email', jsonPath: '$.email', unique: true },
    ]);
}
```

Each name must be unique across the whole app. The store hands every declared index to the engine on its first operation; declaring one after that throws. A unique index rejects a conflicting write with `DocumentUniqueIndexViolationError`.

Paging cursors
--------------

`scan()` and `query()` return a page of records and a `cursor`, or `null` on the last page. Pass the cursor back, with the same query options, to get the next page. `limit` may change between pages.

A cursor is an opaque string, but it is not signed or encrypted: it is base64url-encoded JSON holding the position to resume from (the last row's ordering value and id) and a copy of the query it belongs to. Anyone holding it can read it, and the value it holds is already in the page they received. It carries no query parameter the store trusts. The type, index, ordering, direction, and range always come from your call, and the position is bound into SQL as a parameter, so an edited cursor can only move the starting point inside the same query.

A malformed cursor, or one from a different query, throws `InvalidCursorError`. It is a `BadRequestError`, so a request handler that lets it through answers 400.

Backups
-------

The plugin doesn't back up or export data. Use the platform's tools: D1 Time Travel on Cloudflare, and copies of the SQLite file on Node.js and Deno (with the server stopped, or SQLite's own backup).

Layout
------

```
plugins/doc-store/
├── plugin.json, plugin.js           the manifest; registers DocumentStore and the Migration ledger
├── routes.js                        the migrations endpoints, behind the deploy key
├── mod.js                           the public classes and helpers; import from here
├── docs/collections.md              the guide to Collections, table collections, and the SQL interface
├── docs/migrations.md               the guide to declaring, writing, and running migrations
├── lib/document-store/              the store, the engine contract, and the error classes
├── lib/collections/                 the Collection and Record bases, documents and tables
├── lib/database/                    the DocStoreDatabase contract
├── lib/migrations/                  the registry, the ledger, the run scripts, and the request handlers
├── lib/iso-date-time.js             ISO date-time checks for Record validation
└── adapters/
    ├── node/                        the engine and DocStoreDatabase on node:sqlite
    └── cloudflare/                  the engine on D1, and DocStoreDatabase as the D1 binding
```

Tests
-----

The tests mirror this directory under `test/plugins/doc-store/`. Two contract suites run against both adapters, over `node:sqlite` and over the shared D1 fake: the engine's, `test/plugins/doc-store/lib/document-store/document-store-engine-conformance.js`, and `DocStoreDatabase`'s, `test/plugins/doc-store/lib/database/doc-store-database-conformance.js`.

```
node run-tests.js test/plugins/doc-store
deno run -A run-tests.js test/plugins/doc-store
```
