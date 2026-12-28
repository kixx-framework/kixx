/**
 * DocStoreDatabaseInterface — SQL on the doc-store database, the same on
 * every platform. It is the `DocStoreDatabase` service.
 *
 * Use it for tables of your own beside the document store's: a table
 * collection (`BaseTableCollection`) or a migration that creates tables. The
 * document store engines don't use it; they keep their own SQL.
 *
 * ## The shape is a subset of D1's
 * `getDatabase(context)` returns a handle with D1's Worker API, and only the
 * part of it that every platform supports:
 *
 * - `prepare(sql)` returns a statement. `bind(...values)` returns a new bound
 *   statement and leaves the one it was called on unchanged.
 * - `first(column?)` resolves the first row, or `null` when there is none.
 *   With a column name it resolves that column's value. It adds no `LIMIT`.
 * - `all()` and `run()` resolve `{ success, results, meta }`. Portable `meta`
 *   fields are `changes` and `last_row_id`.
 * - `batch(statements)` runs statements from the same handle in one
 *   transaction, in order, and resolves their results in the same order. When
 *   one fails, none of them takes effect and the call rejects.
 *
 * On Cloudflare the handle is the D1 binding itself. On Node.js and Deno it
 * wraps the engine's `node:sqlite` connection and refuses what D1 refuses.
 *
 * ## Portable rules
 * Code that keeps to these runs the same on every platform:
 *
 * - Bind values with `?` or `?NNN` only. Named parameters (`:name`, `@name`,
 *   `$name`) are refused.
 * - Bind a string, a number, `null`, a boolean (stored as 1 or 0), or an
 *   `ArrayBuffer` or a view of one (stored as a BLOB). `undefined`, a BigInt,
 *   and other values are refused. A BLOB reads back as an Array of byte values.
 * - One statement per `prepare()`.
 * - No transaction statements: `BEGIN`, `COMMIT`, `END`, `ROLLBACK`,
 *   `SAVEPOINT`, and `RELEASE` are refused when they run. Atomicity comes only
 *   from `batch()`.
 * - Every call is asynchronous, and a failure rejects. Match an error by the
 *   SQLite message it contains (for example `no such table: widgets`), never
 *   by its class or its whole text.
 * - Keep within D1's limits even where they aren't enforced: 100 bound values
 *   per statement, 100 KB of SQL, 2,000,000 bytes per string, BLOB, or row,
 *   and 1,000 queries per request (a `batch()` counts as one).
 *
 * The shared conformance suite is
 * `test/plugins/doc-store/lib/database/doc-store-database-conformance.js`.
 *
 * @see DocStoreDatabase in ../../adapters/node/lib/doc-store-database.js for Node.js and Deno
 * @see DocStoreDatabase in ../../adapters/cloudflare/lib/doc-store-database.js for Cloudflare
 */

/**
 * @typedef {(string|number|boolean|null|ArrayBuffer|ArrayBufferView)} DocStoreDatabaseValue
 */

/**
 * @typedef {Object} DocStoreDatabaseResult
 * @property {boolean} success - Always true; a failure rejects instead
 * @property {Object[]} results - The rows, as plain objects keyed by column name
 * @property {{changes: number, last_row_id: number}} meta - Rows changed, and
 *   the rowid of the last inserted row. A platform may add more fields.
 */

/**
 * @typedef {Object} DocStoreDatabaseStatement
 * @property {function(...DocStoreDatabaseValue): DocStoreDatabaseStatement} bind
 *   - Returns a new statement with these values
 * @property {function(string=): Promise<(Object|*|null)>} first - The first
 *   row, or one column of it, or `null` when there is no row
 * @property {function(): Promise<DocStoreDatabaseResult>} all
 * @property {function(): Promise<DocStoreDatabaseResult>} run
 */

/**
 * @typedef {Object} DocStoreDatabaseHandle
 * @property {function(string): DocStoreDatabaseStatement} prepare
 * @property {function(DocStoreDatabaseStatement[]): Promise<DocStoreDatabaseResult[]>} batch
 */

/**
 * @typedef {Object} DocStoreDatabaseInterface
 * @property {function(Object): DocStoreDatabaseHandle} getDatabase - Returns
 *   the handle for a request or execution context. Opens nothing by itself:
 *   Node.js opens the database file on the first statement.
 */
