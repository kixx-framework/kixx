/**
 * A fake of a Cloudflare D1 database binding for unit tests, built on an
 * in-memory `node:sqlite` database.
 *
 * Shared on purpose. Test helpers are normally local to one test file. A fake
 * of a platform service is an exception, because every test of code that uses
 * D1 must meet the same platform rules. Only test code imports this module.
 *
 * What it models, from Cloudflare's documentation:
 *
 * - `prepare(sql)` returns a statement. `bind(...values)` returns a new bound
 *   statement and leaves the one it was called on unchanged.
 * - `first(column)` resolves the first row, or `null` when there is none. With
 *   a column name it resolves that column's value, or `null` when there is no
 *   row, and rejects with `D1_ERROR` when the column isn't in a row. It adds
 *   no `LIMIT`: the whole query runs.
 * - `all()` and `run()` resolve the same shape: `{ success: true, results,
 *   meta }`, where `meta` holds `changes`, `last_row_id`, `changed_db`,
 *   `rows_read`, `rows_written`, `duration`, and `size_after`.
 * - `batch(statements)` runs the statements in one transaction, in order, and
 *   resolves their results in the same order. When one fails, the earlier ones
 *   are rolled back and the call rejects.
 * - Only `?` and `?NNN` parameters. A named parameter (`:name`, `@name`,
 *   `$name`) rejects with `D1_ERROR`.
 * - Values: a string, a number, `null`, a boolean (stored as 1 or 0), an
 *   `ArrayBuffer` or a view of one (stored as a BLOB). A BLOB is read back as
 *   an Array of byte values. `undefined`, a BigInt, or any other value throws
 *   an error whose message starts `D1_TYPE_ERROR`.
 * - `BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, and `RELEASE` reject
 *   with `D1_ERROR` when the statement runs, not when it is prepared, in any
 *   case and behind leading whitespace or comments. Atomicity comes only from
 *   `batch()`.
 * - Limits, each rejecting with `D1_ERROR` when a statement runs: 100 bound
 *   parameters per query; a 100 KB statement, counted as 100,000 UTF-8 bytes;
 *   a 2,000,000-byte string, BLOB, or row, counted across one statement's
 *   bound strings and BLOBs; 1,000 queries per Worker invocation, where a
 *   `batch()` counts as one.
 * - A SQLite error is rethrown as an `Error` whose message starts `D1_ERROR: `
 *   followed by SQLite's message, with the original as `cause`.
 *
 * The invocation helper: `startInvocation()` is test-only. It resets the
 * query count, as a new request to the Worker would. A database starts in its
 * first invocation.
 *
 * Where it is stricter than the platform:
 *
 * - `bind()` throws `D1_TYPE_ERROR` at once for a value it can't store. The
 *   documentation names the error but not when it is thrown; Cloudflare's
 *   runtime source checks values in `bind()`. A plain Array of bytes, which
 *   that source also stores as a BLOB, is refused: the documentation lists
 *   only `ArrayBuffer`.
 * - The number of values must equal the statement's parameters. Too few or
 *   too many rejects with `D1_ERROR`, as Durable Object SQL does (measured
 *   there on 2026-12-14). D1's behavior isn't documented.
 * - A query holding more than one statement rejects. `node:sqlite` silently
 *   drops all but the first. Anything after the first statement's semicolon
 *   counts, a trailing comment included.
 * - A query whose first statement is empty (only whitespace and comments, or
 *   a leading semicolon) rejects before it is prepared: `node:sqlite`
 *   mishandles the empty statement it prepares (see the Durable Object storage
 *   fake). So does a query holding a NUL character, which `node:sqlite` stops
 *   reading at.
 * - `batch([])` rejects. The documentation doesn't say what an empty batch
 *   does.
 * - Every call counts toward the 1,000-query limit, even one that fails.
 *
 * What it doesn't model:
 *
 * - `exec()`, `dump()`, `withSession()`, and a statement's `raw()`. They are
 *   left out, so calling one throws `TypeError`.
 * - The limit of 100 columns per table, the 30-second query limit, database
 *   size limits, and per-account quotas.
 * - `meta.rows_read` and `meta.rows_written` as D1 counts them (rows scanned
 *   and written, indexes included). The fake reports the number of result rows
 *   and the number of changed rows. `meta.duration` is measured on the host;
 *   `served_by` and the other platform fields are left out.
 * - A string or BLOB over the limit that a query builds itself, rather than
 *   binds.
 * - Read replication, sessions, and Time Travel.
 * - The platform's error messages beyond their `D1_ERROR` and `D1_TYPE_ERROR`
 *   prefixes. The rest of each message is the fake's own.
 *
 * Documentation, checked 2026-12-17:
 *
 * - https://developers.cloudflare.com/d1/worker-api/d1-database/
 * - https://developers.cloudflare.com/d1/worker-api/prepared-statements/
 * - https://developers.cloudflare.com/d1/worker-api/return-object/
 * - https://developers.cloudflare.com/d1/platform/limits/ (modified 2026-11-30)
 * - https://developers.cloudflare.com/workers/platform/limits/ (subrequests)
 *
 * When a run on Cloudflare shows that this fake differs from the platform,
 * fix the fake and pin the difference with a unit test.
 */

import { DatabaseSync } from 'node:sqlite';


const MAX_BINDINGS = 100;

// The documented 100 KB, read as decimal kilobytes because that is stricter.
const MAX_STATEMENT_BYTES = 100000;

const MAX_BOUND_BYTES = 2000000;

const MAX_QUERIES_PER_INVOCATION = 1000;

// A line comment, or a block comment that ends at its first close or at the
// end of the query. Used only to see what a query starts with.
const COMMENT_PATTERN = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;

const EMPTY_FIRST_STATEMENT_PATTERN = /^\s*(?:;|$)/;
const EXPLAIN_PATTERN = /^\s*EXPLAIN\b/i;
const TRANSACTION_STATEMENT_PATTERN = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

// String literals, quoted identifiers, and comments: removed before looking
// for a named parameter, so text inside one never reads as a parameter.
const QUOTED_OR_COMMENT_PATTERN = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;
const NAMED_PARAMETER_PATTERN = /(?:^|[^A-Za-z0-9_$])([:@$][A-Za-z_][A-Za-z0-9_]*)/;

// node:sqlite's message for a value beyond the statement's parameters.
const OUT_OF_RANGE_PATTERN = /column index out of range/;

const textEncoder = new TextEncoder();

// Marks the statements a database made, so batch() refuses any other object.
const statementOwners = new WeakMap();


/**
 * @typedef {Object} FakeD1Result
 * @property {true} success
 * @property {Object[]} results - The rows; a BLOB is an Array of byte values
 * @property {{changes: number, last_row_id: number, changed_db: boolean, rows_read: number, rows_written: number, duration: number, size_after: number}} meta
 */

/**
 * @typedef {Object} FakeD1PreparedStatement
 * @property {function(...*): FakeD1PreparedStatement} bind - Returns a new
 *   statement with these values; throws `D1_TYPE_ERROR` for a value D1 can't store
 * @property {function(string=): Promise<(Object|*|null)>} first
 * @property {function(): Promise<FakeD1Result>} all
 * @property {function(): Promise<FakeD1Result>} run
 */

/**
 * @typedef {Object} FakeD1Database
 * @property {function(string): FakeD1PreparedStatement} prepare
 * @property {function(FakeD1PreparedStatement[]): Promise<FakeD1Result[]>} batch
 * @property {function(): void} startInvocation - Test-only: resets the query
 *   count, as a new Worker invocation would
 * @property {function(): void} close - Test-only: closes the database
 */

/**
 * Creates an empty D1 database binding, held in memory.
 * @returns {FakeD1Database}
 */
export function createFakeD1Database() {
    const database = new DatabaseSync(':memory:');

    // Identifies this database's statements in statementOwners.
    const identity = Symbol('fake D1 database');

    let queryCount = 0;

    function countQuery() {
        queryCount += 1;

        if (queryCount > MAX_QUERIES_PER_INVOCATION) {
            throw new Error(`D1_ERROR: too many queries in one Worker invocation (limit ${ MAX_QUERIES_PER_INVOCATION })`);
        }
    }

    function createStatement(sql, values) {
        const statement = Object.freeze({
            bind(...newValues) {
                return createStatement(sql, newValues.map(toStoredValue));
            },

            async first(column) {
                countQuery();

                const { results } = execute(sql, values);

                if (results.length === 0) {
                    return null;
                }

                if (column === undefined) {
                    return results[0];
                }

                if (!Object.hasOwn(results[0], column)) {
                    throw new Error(`D1_ERROR: column not found: ${ column }`);
                }

                return results[0][column];
            },

            async all() {
                countQuery();
                return execute(sql, values);
            },

            async run() {
                countQuery();
                return execute(sql, values);
            },
        });

        statementOwners.set(statement, { identity, sql, values });

        return statement;
    }

    // Runs one statement synchronously, so a batch can't interleave with
    // another call. Every check comes before the statement runs, so a refused
    // statement changes nothing.
    function execute(sql, values) {
        const withoutComments = sql.replace(COMMENT_PATTERN, '');

        assertExecutable(sql, withoutComments, values);

        const totalChangesBefore = readTotalChanges();
        const startedAt = performance.now();

        let rows;
        try {
            const statement = database.prepare(sql);
            assertSingleStatement(sql, statement);
            assertParameterCount(sql, withoutComments, values);
            rows = statement.all(...values.map(toBindingValue));
        } catch (cause) {
            throw toD1Error(cause);
        }

        const duration = performance.now() - startedAt;
        const changes = readTotalChanges() - totalChangesBefore;
        const results = rows.map(toResultRow);

        return {
            success: true,
            results,
            meta: {
                changes,
                last_row_id: Number(database.prepare('SELECT last_insert_rowid() AS id').get().id),
                changed_db: changes > 0,
                rows_read: results.length,
                rows_written: changes,
                duration,
                size_after: readDatabaseSize(),
            },
        };
    }

    // node:sqlite has no parameter count, and binds a missing value as NULL.
    // EXPLAIN compiles the statement and runs nothing, so binding to it asks
    // SQLite for the count with no side effect.
    function assertParameterCount(sql, withoutComments, values) {
        if (EXPLAIN_PATTERN.test(withoutComments)) {
            return;
        }

        const bindings = values.map(toBindingValue);

        const accepts = (candidate) => {
            try {
                database.prepare(`EXPLAIN ${ sql }`).all(...candidate);
                return true;
            } catch (error) {
                if (OUT_OF_RANGE_PATTERN.test(error.message)) {
                    return false;
                }
                throw error;
            }
        };

        if (!accepts(bindings) || accepts([ ...bindings, null ])) {
            throw new Error(`D1_ERROR: wrong number of parameter bindings: ${ values.length } given`);
        }
    }

    function readTotalChanges() {
        return Number(database.prepare('SELECT total_changes() AS n').get().n);
    }

    function readDatabaseSize() {
        const { page_count: pageCount } = database.prepare('PRAGMA page_count').get();
        const { page_size: pageSize } = database.prepare('PRAGMA page_size').get();

        return Number(pageCount) * Number(pageSize);
    }

    return {
        prepare(sql) {
            if (typeof sql !== 'string') {
                throw new TypeError('prepare(): the query must be a string');
            }

            return createStatement(sql, []);
        },

        async batch(statements) {
            if (!Array.isArray(statements) || statements.length === 0) {
                throw new TypeError('batch(): statements must be a non-empty Array of prepared statements');
            }

            const owned = statements.map((statement) => statementOwners.get(statement));

            if (owned.some((entry) => entry?.identity !== identity)) {
                throw new TypeError('batch(): every statement must come from this database\'s prepare()');
            }

            countQuery();

            database.exec('BEGIN');

            try {
                const results = owned.map(({ sql, values }) => execute(sql, values));
                database.exec('COMMIT');
                return results;
            } catch (error) {
                // A statement can make SQLite end the transaction itself.
                if (database.isTransaction) {
                    database.exec('ROLLBACK');
                }
                throw error;
            }
        },

        startInvocation() {
            queryCount = 0;
        },

        close() {
            database.close();
        },
    };
}


function assertExecutable(sql, withoutComments, values) {
    // node:sqlite stops reading a query at a NUL character.
    if (sql.includes('\0')) {
        throw new Error('D1_ERROR: the query must not contain a NUL character');
    }

    // Checked before prepare(): node:sqlite mishandles the empty statement it
    // prepares from such a query.
    if (EMPTY_FIRST_STATEMENT_PATTERN.test(withoutComments)) {
        throw new Error('D1_ERROR: the query does not contain a statement');
    }

    const length = textEncoder.encode(sql).length;

    if (length > MAX_STATEMENT_BYTES) {
        throw new Error(`D1_ERROR: statement is ${ length } bytes, over the ${ MAX_STATEMENT_BYTES } byte limit`);
    }

    const transaction = TRANSACTION_STATEMENT_PATTERN.exec(withoutComments);

    if (transaction) {
        throw new Error(`D1_ERROR: D1 can't run ${ transaction[1].toUpperCase() }; use batch() for a transaction`);
    }

    const named = NAMED_PARAMETER_PATTERN.exec(sql.replace(QUOTED_OR_COMMENT_PATTERN, ' '));

    if (named) {
        throw new Error(`D1_ERROR: named parameter ${ named[1] } is not supported; use ? or ?NNN`);
    }

    if (values.length > MAX_BINDINGS) {
        throw new Error(`D1_ERROR: too many SQL variables: ${ values.length }, over the limit of ${ MAX_BINDINGS }`);
    }

    let total = 0;

    for (const value of values) {
        if (typeof value === 'string') {
            total += textEncoder.encode(value).length;
        } else if (value instanceof Uint8Array) {
            total += value.byteLength;
        }
    }

    if (total > MAX_BOUND_BYTES) {
        throw new Error(`D1_ERROR: string, BLOB, or row too big: ${ total } bytes, over the ${ MAX_BOUND_BYTES } byte limit`);
    }
}

// What bind() keeps: a string, a number, null, or a standalone copy of a
// BLOB's bytes, so a caller changing its buffer later changes nothing.
function toStoredValue(value) {
    if (value === null || typeof value === 'string') {
        return value;
    }

    if (typeof value === 'number') {
        return value;
    }

    if (typeof value === 'boolean') {
        return value ? 1 : 0;
    }

    if (value instanceof ArrayBuffer) {
        return new Uint8Array(value.slice(0));
    }

    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    }

    throw new Error(`D1_TYPE_ERROR: Type '${ typeof value }' not supported for value '${ describe(value) }'`);
}

// node:sqlite on Node.js binds an empty view over a zero-length buffer as
// NULL; D1 stores an empty BLOB.
function toBindingValue(value) {
    if (value instanceof Uint8Array && value.byteLength === 0) {
        return new Uint8Array(0);
    }

    return value;
}

function assertSingleStatement(sql, statement) {
    // sourceSQL holds only the first statement's text, so anything left over
    // is a statement node:sqlite would silently never run.
    if (sql.slice(statement.sourceSQL.length).trim() !== '') {
        throw new Error('D1_ERROR: a query holding more than one statement is not modeled by this fake');
    }
}

function toResultRow(row) {
    const result = {};

    for (const [ key, value ] of Object.entries(row)) {
        result[key] = value instanceof Uint8Array ? Array.from(value) : value;
    }

    return result;
}

function toD1Error(cause) {
    if (cause.message?.startsWith('D1_')) {
        return cause;
    }

    return new Error(`D1_ERROR: ${ cause.message }`, { cause });
}

function describe(value) {
    try {
        return String(value);
    } catch {
        return Object.prototype.toString.call(value);
    }
}
