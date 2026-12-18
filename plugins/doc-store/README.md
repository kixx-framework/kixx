Doc Store
=========

The doc-store plugin: a document store with secondary indexes. Documents are JSON, stored by `type` and `id` in one SQLite table: a `node:sqlite` database file on Node.js and Deno, a D1 database on Cloudflare. Your app code is the same on both.

It registers two services:

- `DocumentStore` - the store your code calls: `get`, `put`, `create`, `update` (with optimistic concurrency), `delete`, `scan` (ordered by sort key or creation time), and `query` (ordered by a secondary index). It checks every argument before the engine sees it.
- `DocumentStoreEngine` - the platform's engine underneath, registered by the plugin's Node.js or Cloudflare adapter. You don't call it directly.

The Collection and Record base classes in `lib/collections/` give each document type a class of its own over the store.

Configuration
-------------

One config key, `DOCUMENT_STORE`. The plugin declares no secret.

| Target | Block | Default |
| --- | --- | --- |
| Node.js and Deno | `{ "path": "<file>" }` | `data/document-store.sqlite`, resolved like core's other store paths |
| Cloudflare | `{ "bindingName", "databaseName", "databaseId" }` | `bindingName` is `"DOCUMENT_STORE"`; the database name and id are each environment's own |

The manifest declares the Cloudflare block as a D1 database (`cloudflare.d1Databases`). Nothing opens a database at startup: Node.js opens the file on the first operation, and Cloudflare reads the binding from the request's environment on every call. Closing the app closes the file.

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
├── plugin.json, plugin.js           the manifest; registers DocumentStore
├── lib/document-store/              the store, the engine contract, and the error classes
├── lib/collections/                 the Collection and Record base classes
└── adapters/
    ├── node/                        the engine on node:sqlite
    └── cloudflare/                  the engine on D1
```

Tests
-----

The tests mirror this directory under `test/plugins/doc-store/`. The engine contract suite, `test/plugins/doc-store/lib/document-store/document-store-engine-conformance.js`, runs against both engines: over `node:sqlite`, and over the shared D1 fake.

```
node run-tests.js test/plugins/doc-store
deno run -A run-tests.js test/plugins/doc-store
```
