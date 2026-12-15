/**
 * WorkspaceStorageInterface — the storage the workspace engine
 * (`lib/git/`, `lib/vfs/`, `lib/workspace/`) is given as `storage`. It is the
 * portable floor of SQLite-backed Durable Object storage: what the engine
 * uses, and what both platforms keep.
 *
 * ## Platforms
 * - Cloudflare: a SQLite-backed Durable Object's own `ctx.storage`, passed to
 *   the engine as it is, never wrapped. The engine calls `transactionSync` as a
 *   method of the object it is given. The Durable Object class that does this
 *   arrives in S40 with its first caller (S21 OP7).
 * - Node.js and Deno: `WorkspaceStorage`, over a `node:sqlite` database.
 *
 * ## `sql.exec(query, ...bindings)`
 * Runs one statement synchronously and returns a `WorkspaceSqlCursor`. Rows
 * are plain objects; a BLOB is a standalone `ArrayBuffer`.
 *
 * A binding is a string, a number, `null`, `undefined` (binds `NULL`), an
 * `ArrayBuffer`, or a view (an empty view is an empty BLOB). The number of
 * values MUST equal the statement's parameters.
 *
 * Limits: 100 bindings, a 100,000-byte statement, and 2,000,000 bytes across
 * one statement's string and BLOB bindings (an error starting `SQLITE_TOOBIG`).
 *
 * Not allowed through `exec`: a transaction statement (`BEGIN`, `COMMIT`,
 * `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`), more than one statement, a query
 * whose first statement is empty, a NUL character, and a query that is not a
 * string.
 *
 * ## `transactionSync(callback)`
 * Called as a method. Runs the synchronous callback in a transaction, commits
 * when it returns, rolls back when it throws, and returns its value. A nested
 * call rolls back only itself.
 *
 * ## Not part of the port
 * `close()`, the cursor's `raw()`, `columnNames`, `rowsRead`, and
 * `rowsWritten`, `sql.databaseSize`, the key-value API, the async
 * `transaction()`, and alarms. The engine uses none of them.
 *
 * ## Stricter than Cloudflare
 * The Node.js adapter and the unit tests' fake
 * (`test/fakes/durable-object-storage.js`, whose header gives each case and its
 * reason) are stricter than Cloudflare, so code that passes them passes there:
 * - 2 MB of bindings, where Cloudflare documents up to 8 MB.
 * - A second statement throws; Cloudflare runs it, `node:sqlite` drops it.
 * - An empty first statement and a NUL throw, because `node:sqlite` mishandles
 *   both.
 * - A callback returning a thenable rolls back and throws `TypeError`;
 *   Cloudflare commits.
 * - A binding of another type (a boolean, for example) throws `TypeError`;
 *   Cloudflare binds `true` as text, `node:sqlite` refuses it.
 *
 * The conformance suite `test/fakes/durable-object-storage-conformance.js`
 * states these rules as tests, and runs against the fake and the Node.js
 * adapter.
 *
 * @see {@link ../adapters/node/lib/workspace-storage.js}
 */

/**
 * @typedef {Object} WorkspaceSqlCursor
 * @property {function(): {done: boolean, value: (Object|undefined)}} next - The
 *   next row, as an iterator result
 * @property {function(): Object[]} toArray - The remaining rows
 * @property {function(): Object} one - The only remaining row; throws unless
 *   exactly one row remains
 *
 * Also iterable. Reading consumes it.
 */

/**
 * @typedef {Object} WorkspaceStorageInterface
 * @property {{exec: function(string, ...*): WorkspaceSqlCursor}} sql - Runs
 *   one statement and returns a cursor over its rows
 * @property {function(function(): *): *} transactionSync - Runs a synchronous
 *   callback in a transaction and returns its value
 */
