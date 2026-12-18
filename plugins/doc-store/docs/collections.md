# Collections

The data source layer. It keeps persistence separate from presentation and domain logic.

- **Collections**: a Table Data Gateway, scoped to one type or one table.
- **Records**: a Row Data Gateway, a mutable data object for one stored item.

Feature code goes through registered Collections, never directly to storage:

```js
const users = context.getCollection('User');
const user = await users.get(context, userId);
```

## Importing the Base Classes

Import doc-store's classes only from its entry module, `plugins/doc-store/mod.js`. From a file in `app/collections/` that is `../../plugins/doc-store/mod.js`; from another plugin's `lib/` it is `../../doc-store/mod.js`. Files inside the plugin may move between versions; `mod.js` keeps its exports.

| Export | What it is |
|---|---|
| `BaseDocumentStoreCollection`, `BaseDocumentStoreRecord` | Collection and Record bases over the document store |
| `BaseTableCollection`, `BaseTableRecord` | Collection and Record bases over a SQL table of your own |
| `DocumentAlreadyExistsError`, `DocumentNotFoundError`, `DocumentUniqueIndexViolationError`, `VersionConflictError`, `InvalidCursorError` | The document store's errors |
| `RetryLimitExceededError` | Thrown by `updateWithRetry()` |
| `TableNotReadyError` | Thrown by a table collection whose table doesn't exist yet |
| `sortKeyPrefixRange(prefix)` | Range options matching a key prefix |
| `parseIsoDateTime(value)`, `isIsoDateTime(value)` | Check a timezone-bearing ISO date-time string in `validate()` |

## Backing Stores

| Store | Collection base | Notes |
|---|---|---|
| Document store | `BaseDocumentStoreCollection` | JSON documents. Scan, secondary-index query, optimistic concurrency. The default. |
| A SQL table of your own | `BaseTableCollection` | Relational data in the same database. You write the SQL and the migration that creates the table. |
| Key/value store | core's `kixx/key-value-store/base-key-value-store-collection.js` | Needs no doc-store. See `kixx/key-value-store/README.md`. |

Subclass a base class for each domain type. Another storage system gets a custom gateway: a class of your own with whatever constructor and methods fit, registered as a Collection, returning Records when results are record-like.

## Document Store Collections

### Defining One

Put each Collection and its paired Record in `app/collections/` (or a plugin's `lib/collections/`).

- `static TYPE` is required. Use PascalCase (`"User"`), matching `/^[A-Za-z][A-Za-z0-9_]*$/`. The constructor throws `AssertionError` if `TYPE` is not overridden.
- `static Record` pairs the Collection with its Record subclass. All results are wrapped in it.
- Ids are non-empty strings without control characters.
- The Collection sets `type` on every write. Callers never pass it.

`app/collections/user-record.js`:

```js
import { BaseDocumentStoreRecord } from '../../plugins/doc-store/mod.js';
import { isNonEmptyString } from '../../kixx/assertions/mod.js';
import { ValidationError } from '../../kixx/errors/mod.js';

export default class UserRecord extends BaseDocumentStoreRecord {
    // Documentation only; not enforced. List nullable fields in `required` too
    // ("present but possibly null") and enforce null rules in validate().
    static schema = {
        type: 'object',
        properties: {
            username: { type: 'string', description: 'Unique username; the document id' },
            email_address: { type: 'string', format: 'email' },
        },
        required: [ 'username', 'email_address' ],
    };

    // Domain getters delegate to this.get().
    get emailAddress() {
        return this.get('email_address');
    }

    validate() {
        const error = new ValidationError('Invalid user record');

        if (!isNonEmptyString(this.get('username'))) {
            error.push('Username is required', 'username');
        }
        if (!isNonEmptyString(this.get('email_address'))) {
            error.push('Email address is required', 'email_address');
        }

        if (error.length) {
            throw error;
        }
    }
}
```

`app/collections/user-collection.js`:

```js
import { BaseDocumentStoreCollection } from '../../plugins/doc-store/mod.js';
import UserRecord from './user-record.js';

export const USER_EMAIL_ADDRESS_INDEX = 'user_email_address';

export default class UserCollection extends BaseDocumentStoreCollection {
    static TYPE = 'User';
    static Record = UserRecord;

    static INDEXES = [
        { name: USER_EMAIL_ADDRESS_INDEX, jsonPath: '$.email_address', unique: true },
    ];

    generateUniqueId(attributes) {
        return attributes.username;
    }

    async findByEmailAddress(context, emailAddress) {
        const { items } = await this.query(context, {
            index: USER_EMAIL_ADDRESS_INDEX,
            equalTo: emailAddress,
            limit: 1,
        });
        return items[0] ?? null;
    }
}
```

`app/app.js`, trimmed to this example:

```js
import UserCollection from './collections/user-collection.js';

export function register(context) {
    const documentStore = context.getService('DocumentStore');

    documentStore.defineIndexes(UserCollection.INDEXES);
    context.registerCollection('User', new UserCollection({ db: documentStore }));
}
```

The plugin registers `DocumentStore` before the app's `register()` runs, and connects it to its engine before the first request. Build Collections and declare their indexes in `register()`.

### Custom Helpers

Add named helpers (like `findByEmailAddress`) to the Collection for each lookup or mutation a workflow needs. Index names, query bounds, key formats, and pagination defaults stay inside the Collection. Callers use the helper, not `query()`.

### Writing

| Method | Concurrency | Throws (besides `ValidationError`) |
|---|---|---|
| `create(context, input)` | Must not exist | `DocumentAlreadyExistsError`, `DocumentUniqueIndexViolationError` |
| `put(context, input)` | None; overwrites | `DocumentUniqueIndexViolationError` |
| `update(context, record)` | `record.version` must match | `DocumentNotFoundError`, `VersionConflictError`, `DocumentUniqueIndexViolationError` |
| `updateWithRetry(context, record, callback, options)` | Retries on conflict | `RetryLimitExceededError`, `DocumentNotFoundError`, `DocumentUniqueIndexViolationError` |

- Use `create()` when a duplicate is an error, `put()` for seeding or imports, and `update()` for user edits.
- Every write calls `record.validate()` first. A `ValidationError` never reaches the store.
- `create()` and `put()` accept a plain object or a Record. A plain object is normalized: `type` dropped, a non-empty `id` kept (else `generateUniqueId(attributes)`), `sortKey` moved to Record metadata, then wrapped via `Record.forWrite()`.
- `update()`, `updateWithRetry()`, and `deleteStrict()` require an instance of `this.Record` with a matching type. Otherwise they throw `AssertionError`.

`updateWithRetry()` is for safely recomputable server-owned changes (nonces, counters, timestamps). Don't use it for user edits whose conflicts the user must resolve. On `VersionConflictError` it refetches, calls `callback(latest, { attempt, conflict })`, and retries the returned record (or `latest` when the callback returns `undefined`). `options.retryLimit` defaults to `3`; `0` disables retries. `RetryLimitExceededError` has `type`, `id`, `retryLimit`, and the last conflict as `cause`. Unique index violations are not retried.

```js
await users.updateWithRetry(context, user, (latest) => {
    latest.set('nonce', crypto.randomUUID());
});
```

### Reading

- **`get(context, id)`**: one document, or `null`.
- **`scan(context, options)`**: a page ordered by the primary `sortKey`, or by the store-assigned `createdAt` with `orderBy: 'createdAt'`.
- **`query(context, options)`**: a page ordered by the secondary index named in `options.index`.

`scan()` and `query()` return `{ items, cursor }`. Options:

- `orderBy`: scan only. `'sortKey'` (default) or `'createdAt'`. Ties are ordered by id.
- `limit`: a positive integer, default `100`.
- `descending`: defaults to `false`.
- `cursor`: the token from the previous page. `null` or omitted starts at page one. The returned `cursor` is `null` on the last page.
- `equalTo`, or range bounds `greaterThan`, `greaterThanOrEqualTo`, `lessThan`, `lessThanOrEqualTo`. `equalTo` can't be combined with range bounds. They apply to the ordering column or index. Under `orderBy: 'createdAt'` they must be exact `Date#toISOString()` strings; anything else throws `AssertionError`, so validate user input first.

A cursor holds only the position to resume from and a copy of the query it came from. It isn't signed: the query always comes from your call, so an edited cursor can only move the starting point inside the same query. A malformed cursor, or one from a different method, type, index, ordering, direction, or range, throws `InvalidCursorError`, a `BadRequestError` (400). `limit` may change between pages.

For prefix matches on a sort key or index, spread `sortKeyPrefixRange(prefix)`. It covers every match only when keys are BMP-only (ASCII, ISO timestamps, and so on). Documents without a key are excluded.

```js
const { items } = await this.query(context, {
    index: ORDER_CUSTOMER_INDEX,
    ...sortKeyPrefixRange(`${ customerId }:`),
});
```

### Deleting

- **`delete(context, id)`**: no concurrency check. Returns `true` if deleted, `false` if absent.
- **`deleteStrict(context, record)`**: requires a matching `record.version`. Throws `DocumentNotFoundError` or `VersionConflictError`.

### IDs and Sort Keys

- **`generateUniqueId(attributes)`**: defaults to `crypto.randomUUID()`. Override it for derived ids (usernames, slugs, hashes), counters, or id services.
- **`generateSortKey(doc)`**: defaults to `doc.sortKey` (from Record metadata) or `undefined`. Override it to compute one. It must return a string, `null`, or `undefined`; anything else throws `AssertionError`. Sort keys compare as strings, so format them to sort correctly as text (zero-padded numbers, ISO dates). Range scans by sort key only make sense when every document has one. `orderBy: 'createdAt'` needs no sort key.

### Secondary Indexes

An index definition is `{ name, jsonPath, unique? }`:

- `name`: lowercase letters, digits, and underscores, starting with a letter; at most 80 characters. Unique across the app and its plugins.
- `jsonPath`: starts with `$.` (`$.email_address`, `$.profile.role`).
- `unique`: a boolean, default `false`. Enforced per `(type, value)`. A violating write throws `DocumentUniqueIndexViolationError` (`indexName` says which index).

The Collection that queries an index owns it. Declare it in `static INDEXES`, export its name as a constant, and pass the list to `DocumentStore#defineIndexes()` from a `register()` or `initialize()` hook. An invalid definition, or a name declared twice, throws `AssertionError` at once; declaring an index after the store's first operation throws too.

## Document Store Records

Fields live in a private slot. `record.email` is always `undefined`. Read and write through:

```js
record.get('email');
record.set('email', 'a@b.com');  // chainable
record.merge({ email, name });   // shallow; AssertionError on non-plain-object
record.deepMerge({ address });   // deep; TypeError on non-plain-object
```

Read-only metadata:

| Property | Type | |
|---|---|---|
| `type` | `string` | Document type |
| `id` | `string` | Id within the type |
| `sortKey` | `string` or `null` | Ordering key |
| `version` | `number` | Optimistic concurrency version |
| `createdAt` | `Date` | |
| `updatedAt` | `Date` | |

- **`validate()`**: a no-op by default. Push every violation into one `ValidationError` with `error.push(message, sourceField)`, then throw once. For lifecycle rules (a status that decides which fields must be set), check field shapes first, then cross-field rules, using the same error.
- **`toDocument()`**: the write shape: attributes plus `type`, `id`, and a non-null `sortKey`.
- **`toObject()`**: attributes plus `type`, `id`, and `meta: { sortKey, version, createdAt, updatedAt }`. Use it for JSON responses.
- **`Record.forWrite({ type, id, sortKey?, attributes })`**: builds a Record with placeholder metadata, outside a Collection. Useful for running `validate()` early and in unit tests.

## Table Collections

Some data is relational: usage logs, counters, join tables. Keep it in a table of your own, in the same database as the documents (a SQLite file on Node.js and Deno, D1 on Cloudflare), behind a table collection. Nothing requires the base class; it is the default path.

The table must exist before the collection uses it. Create it with a migration that the operator runs (see `migrations.md`, "Creating Tables"). Until then, every helper throws `TableNotReadyError`, a `ServiceUnavailableError` (503) whose message names the migration to run.

`app/collections/visit-collection.js`:

```js
import { BaseTableCollection, BaseTableRecord } from '../../plugins/doc-store/mod.js';

export class VisitRecord extends BaseTableRecord {
    get path() {
        return this.get('path');
    }
}

export default class VisitCollection extends BaseTableCollection {
    static TABLE = 'visits';
    static MIGRATION = '2026-12-20-create-visits';
    static Record = VisitRecord;

    async record(context, path, visitedAt) {
        await this.run(context, 'INSERT INTO visits (path, visited_at) VALUES (?, ?)', path, visitedAt);
    }

    listForPath(context, path) {
        return this.all(context, 'SELECT path, visited_at FROM visits WHERE path = ? ORDER BY visited_at', path);
    }
}
```

Register it with the `DocStoreDatabase` service:

```js
context.registerCollection('Visit', new VisitCollection({ database: context.getService('DocStoreDatabase') }));
```

- `static TABLE` is required: letters, digits, and underscores.
- `static MIGRATION` is optional: the id of the migration that creates the table, named in `TableNotReadyError`.
- `static Record` defaults to `BaseTableRecord`. Rows are wrapped with `Record.fromRow(row)`.
- The protected helpers take `context` first, then one SQL statement and its values: `first()` resolves a Record or `null`; `all()` an Array of Records; `run()` the database's result (`meta.changes`, `meta.last_row_id`). `batch(context, [ [ sql, ...values ], … ])` runs several statements in one transaction.
- `getDatabase(context)` returns the database handle itself, for anything else. Its errors aren't translated.

A table Record holds the row's columns as attributes, with `get()`, `set()`, `merge()`, `toObject()`, and a `validate()` you override and call before a write. It has no type, id, version, or timestamps of its own: the table's columns are its whole state.

## The SQL Interface

The `DocStoreDatabase` service gives SQL on the doc-store database, the same on every platform. `getDatabase(context)` returns a handle shaped like D1's Worker API, and only the part every platform supports:

```js
const db = context.getService('DocStoreDatabase').getDatabase(context);

const row = await db.prepare('SELECT path, visited_at FROM visits WHERE path = ?').bind('/').first();
const { results } = await db.prepare('SELECT path FROM visits').all();
const { meta } = await db.prepare('DELETE FROM visits WHERE visited_at < ?').bind(cutoff).run();

await db.batch([
    db.prepare('INSERT INTO visits (path, visited_at) VALUES (?, ?)').bind('/a', now),
    db.prepare('INSERT INTO visits (path, visited_at) VALUES (?, ?)').bind('/b', now),
]);
```

On Cloudflare the handle is the D1 binding itself. On Node.js and Deno it wraps the same SQLite connection the document store uses, and refuses what D1 refuses, so code that runs locally runs on Cloudflare:

- Bind values with `?` or `?NNN` only, never named parameters.
- Bind strings, numbers, `null`, booleans (stored as 1 or 0), and `ArrayBuffer`s or typed arrays (stored as BLOBs, read back as Arrays of bytes). `undefined` is refused.
- One statement per `prepare()`.
- No `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, or `RELEASE`. Use `batch()`: all of its statements take effect, or none.
- Every call is asynchronous. Match an error by the SQLite message in it, such as `UNIQUE constraint failed`, not by its class.
- Stay within D1's limits even on Node.js, which doesn't enforce them: 100 bound values per statement, 100 KB of SQL, 2,000,000 bytes per string, BLOB, or row, and 1,000 queries per request (a `batch()` counts as one).

The contract is `lib/database/doc-store-database-interface.js`. Don't touch the `documents` table: the document store engines own it.
