/**
 * The workspace engine's storage on Node.js and Deno: a `node:sqlite`
 * database that behaves as SQLite-backed Durable Object storage does, so the
 * engine meets the same rules on every target.
 *
 * It is the production twin of the unit tests' fake
 * (`test/fakes/durable-object-storage.js`), and copies its rules one for one:
 * that file's header lists each rule, where both are stricter than
 * Cloudflare, and why. Both pass the same conformance suite
 * (`test/fakes/durable-object-storage-conformance.js`). Change a rule in both,
 * or in neither.
 *
 * It runs no `PRAGMA` and creates no directory. Journal mode and the data
 * directory belong to the code that opens it.
 */

import { DatabaseSync } from 'node:sqlite';


// The stricter of the two documented row, string, and BLOB limits.
const MAX_BOUND_BYTES = 2000000;

const MAX_BINDINGS = 100;

// The documented 100 KB, read as decimal kilobytes because that is stricter.
const MAX_STATEMENT_BYTES = 100000;

// A line comment, or a block comment that ends at its first close or at the
// end of the query. Used only to see what a query starts with. It also matches
// comment-like text inside a string literal, which is harmless there: no
// literal can come before a statement's first token.
const COMMENT_PATTERN = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;

// Both are tested against a query with its comments already removed. Removing
// the comments first, as its own step, keeps a block comment from stretching
// over a real statement to reach a later semicolon.
const EMPTY_FIRST_STATEMENT_PATTERN = /^\s*(?:;|$)/;
const EXPLAIN_PATTERN = /^\s*EXPLAIN\b/i;
const TRANSACTION_STATEMENT_PATTERN = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

// Cloudflare's message for a value count that differs from the parameters.
const WRONG_BINDING_COUNT_MESSAGE = 'Wrong number of parameter bindings for SQL query.';

// node:sqlite's message for a value beyond the statement's parameters.
const OUT_OF_RANGE_PATTERN = /column index out of range/;

const textEncoder = new TextEncoder();

/**
 * SQLite storage for the workspace engine, over a `node:sqlite` database.
 *
 * Closing a file-backed storage and opening another at the same path reopens
 * its committed data.
 * @implements {import('../../../lib/workspace-storage-interface.js').WorkspaceStorageInterface}
 */
export default class WorkspaceStorage {

    /**
     * The port's statement runner.
     * @type {{exec: function(string, ...*): import('../../../lib/workspace-storage-interface.js').WorkspaceSqlCursor}}
     */
    sql;

    #database;
    #depth = 0;

    /**
     * @param {Object} options
     * @param {string} options.path - Database file path, or `':memory:'`
     * @throws {TypeError} When `path` is not a non-empty string
     */
    constructor(options) {
        const { path } = options ?? {};

        if (typeof path !== 'string' || path === '') {
            throw new TypeError('WorkspaceStorage options.path must be a non-empty string');
        }

        this.#database = new DatabaseSync(path);

        const database = this.#database;
        const assertParameterCount = this.#assertParameterCount.bind(this);

        this.sql = {
            exec(query, ...bindings) {
                assertIsText(query);

                const withoutComments = query.replace(COMMENT_PATTERN, '');

                assertFirstStatementHoldsText(withoutComments);
                assertStatementLength(query);
                assertNotTransactionStatement(withoutComments);
                assertBindingCount(bindings);

                const values = bindings.map(toBindingValue);
                assertBindingSize(values);

                // Checked before the statement runs, so a rejected query
                // changes nothing.
                const statement = database.prepare(query);
                assertSingleStatement(query, statement);
                assertParameterCount(query, withoutComments, values);

                const rows = statement.all(...values).map(toPlainRow);
                return createCursor(rows);
            },
        };
    }

    /**
     * Runs the callback in a transaction (a savepoint when nested): commits
     * when it returns, rolls back when it throws.
     *
     * Uses the database directly: the transaction statements it needs are the
     * ones `sql.exec()` rejects.
     * @param {function(): *} callback - Synchronous
     * @returns {*} The callback's value
     * @throws {TypeError} When the callback returns a thenable (rolled back)
     */
    transactionSync(callback) {
        const savepoint = `nested_${ this.#depth }`;
        const isOuter = this.#depth === 0;

        this.#database.exec(isOuter ? 'BEGIN' : `SAVEPOINT ${ savepoint }`);
        this.#depth += 1;

        let result;
        try {
            result = callback();
            if (typeof result?.then === 'function') {
                throw new TypeError('transactionSync() callback must not return a Promise');
            }
        } catch (error) {
            this.#depth -= 1;

            // Some errors make SQLite end the whole transaction itself
            // (SQLITE_FULL, an I/O error, RAISE(ROLLBACK)). Rolling back then
            // would throw, and replace the original error.
            if (this.#database.isTransaction) {
                this.#database.exec(isOuter ? 'ROLLBACK' : `ROLLBACK TO ${ savepoint }; RELEASE ${ savepoint }`);
            }
            throw error;
        }

        this.#depth -= 1;
        this.#database.exec(isOuter ? 'COMMIT' : `RELEASE ${ savepoint }`);
        return result;
    }

    /**
     * Closes the database. Not part of the port: the engine never closes its
     * storage.
     */
    close() {
        this.#database.close();
    }

    // node:sqlite has no parameter count, and binds a missing value as NULL.
    // EXPLAIN compiles the statement and runs nothing, so binding to it asks
    // SQLite for the count with no side effect: it refuses a value beyond the
    // last parameter. An EXPLAIN query can't be wrapped again, so it isn't
    // counted.
    #assertParameterCount(query, withoutComments, values) {
        if (EXPLAIN_PATTERN.test(withoutComments)) {
            return;
        }

        const accepts = (candidate) => {
            try {
                this.#database.prepare(`EXPLAIN ${ query }`).all(...candidate);
                return true;
            } catch (error) {
                if (OUT_OF_RANGE_PATTERN.test(error.message)) {
                    return false;
                }
                throw error;
            }
        };

        if (!accepts(values) || accepts([ ...values, null ])) {
            throw new Error(WRONG_BINDING_COUNT_MESSAGE);
        }
    }
}


function assertIsText(query) {
    if (typeof query !== 'string') {
        throw new TypeError('the query must be a string');
    }

    // node:sqlite stops reading a query at a NUL character. The checks below
    // read the whole string, so they would see a statement where node:sqlite
    // sees none.
    if (query.includes('\0')) {
        throw new Error('the query must not contain a NUL character');
    }
}

// Checked before prepare(), because node:sqlite mishandles the empty
// statement it prepares from a query whose first statement is empty: Node.js
// 24 can crash at a later garbage collection, and Deno 2.8 crashes at once.
function assertFirstStatementHoldsText(withoutComments) {
    if (EMPTY_FIRST_STATEMENT_PATTERN.test(withoutComments)) {
        throw new Error('the query does not contain a statement');
    }
}

function assertStatementLength(query) {
    const length = textEncoder.encode(query).length;

    if (length > MAX_STATEMENT_BYTES) {
        throw new Error(`statement is ${ length } bytes, over the ${ MAX_STATEMENT_BYTES } byte statement limit`);
    }
}

function assertNotTransactionStatement(withoutComments) {
    const match = TRANSACTION_STATEMENT_PATTERN.exec(withoutComments);

    if (match) {
        throw new Error(`sql.exec() cannot run the transaction statement ${ match[1].toUpperCase() }; use transactionSync()`);
    }
}

function assertBindingCount(bindings) {
    if (bindings.length > MAX_BINDINGS) {
        throw new Error(`too many SQL variables: ${ bindings.length } bindings, over the limit of ${ MAX_BINDINGS } per query`);
    }
}

function toBindingValue(value, index) {
    if (value === undefined || value === null) {
        return null;
    }
    if (typeof value === 'string' || typeof value === 'number') {
        return value;
    }

    // node:sqlite on Node.js binds an empty view over a zero-length buffer
    // (such as new TextEncoder().encode('')) as NULL; the platform binds an
    // empty BLOB.
    if (ArrayBuffer.isView(value)) {
        return value.byteLength === 0 ? new Uint8Array(0) : value;
    }
    if (value instanceof ArrayBuffer) {
        return new Uint8Array(value);
    }

    // node:sqlite reads any other object in first position as a set of named
    // parameters. It would bind NULL and shift the remaining bindings, without
    // an error.
    throw new TypeError(`binding ${ index + 1 } must be a string, number, null, undefined, ArrayBuffer, or view`);
}

function assertBindingSize(values) {
    let total = 0;
    for (const value of values) {
        if (typeof value === 'string') {
            total += textEncoder.encode(value).length;
        } else if (ArrayBuffer.isView(value)) {
            total += value.byteLength;
        }
    }

    if (total > MAX_BOUND_BYTES) {
        throw new Error(`SQLITE_TOOBIG: bindings total ${ total } bytes, over the ${ MAX_BOUND_BYTES } byte row limit`);
    }
}

function assertSingleStatement(query, statement) {
    // sourceSQL holds only the first statement's text, so anything left over
    // is a statement node:sqlite would silently never run.
    if (query.slice(statement.sourceSQL.length).trim() !== '') {
        // The fake's message, which the conformance suite pins.
        throw new Error('multi-statement queries are not modeled by this fake');
    }
}

function toPlainRow(row) {
    const plain = {};
    for (const [ key, value ] of Object.entries(row)) {
        // Copy out of node:sqlite's Uint8Array into a standalone ArrayBuffer,
        // which is what the platform returns.
        plain[key] = value instanceof Uint8Array ? value.slice().buffer : value;
    }
    return plain;
}

function createCursor(rows) {
    let index = 0;

    return {
        next() {
            if (index < rows.length) {
                const value = rows[index];
                index += 1;
                return { done: false, value };
            }
            return { done: true, value: undefined };
        },

        toArray() {
            const remaining = rows.slice(index);
            index = rows.length;
            return remaining;
        },

        one() {
            const remaining = this.toArray();
            if (remaining.length !== 1) {
                throw new Error(`Expected exactly one result from SQL query, but got ${ remaining.length === 0 ? 'no' : remaining.length } results.`);
            }
            return remaining[0];
        },

        [Symbol.iterator]() {
            return this;
        },
    };
}
