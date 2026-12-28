import { AssertionError, assert, assertFunction } from '../../../../../kixx/assertions/mod.js';


// A line comment, or a block comment that ends at its first close or at the
// end of the query. Removed only to see what a query starts with.
const COMMENT_PATTERN = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;

const EMPTY_FIRST_STATEMENT_PATTERN = /^\s*(?:;|$)/;
const TRANSACTION_STATEMENT_PATTERN = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

// String literals, quoted identifiers, and comments: removed before looking
// for a named parameter, so text inside one never reads as a parameter.
const QUOTED_OR_COMMENT_PATTERN = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;
const NAMED_PARAMETER_PATTERN = /(?:^|[^A-Za-z0-9_$])([:@$][A-Za-z_][A-Za-z0-9_]*)/;

// Marks the statements a handle made, so batch() refuses any other object.
const statementOwners = new WeakMap();


/**
 * The `DocStoreDatabase` service on Node.js and Deno: D1's statement API over
 * the document store engine's `node:sqlite` connection.
 *
 * It keeps to the floor D1 sets, so SQL written against it also runs on
 * Cloudflare: `?` and `?NNN` parameters only, D1's value types, one statement
 * per query, no transaction statements, and atomicity only through `batch()`.
 * A BLOB reads back as an Array of byte values, as on D1. D1's size and count
 * limits are not enforced here.
 *
 * The connection is the engine's (`DocumentStoreEngine#getConnection()`), so
 * the documents table and your own tables share one file and one connection.
 * Nothing opens until a statement runs, and the engine's `close()` closes it.
 *
 * @implements {import('../../../lib/database/doc-store-database-interface.js').DocStoreDatabaseInterface}
 */
export default class DocStoreDatabase {

    #handle;

    /**
     * @param {Object} options
     * @param {{getConnection: function(): import('node:sqlite').DatabaseSync}} options.engine - The Node.js
     *   document store engine, which owns the connection
     * @throws {AssertionError} When the engine has no `getConnection()`
     */
    constructor(options) {
        const { engine } = options ?? {};
        assert(engine, 'DocStoreDatabase requires the document store engine');
        assertFunction(engine.getConnection, 'DocStoreDatabase requires engine.getConnection()');

        this.#handle = createHandle(() => engine.getConnection());
    }

    /**
     * Returns the database handle. Opens nothing.
     * @param {Object} _context - Request or execution context; unused on Node.js
     * @returns {import('../../../lib/database/doc-store-database-interface.js').DocStoreDatabaseHandle}
     */
    getDatabase(_context) {
        return this.#handle;
    }
}


function createHandle(getConnection) {
    const identity = Symbol('DocStoreDatabase handle');

    function createStatement(sql, values) {
        const statement = Object.freeze({
            bind(...newValues) {
                return createStatement(sql, newValues.map(toStoredValue));
            },

            async first(column) {
                const results = execute(getConnection(), sql, values);

                if (results.length === 0) {
                    return null;
                }

                if (column === undefined) {
                    return results[0];
                }

                if (!Object.hasOwn(results[0], column)) {
                    throw new AssertionError(`DocStoreDatabase first(): column not found: ${ column }`);
                }

                return results[0][column];
            },

            async all() {
                return executeWithMeta(getConnection(), sql, values);
            },

            async run() {
                return executeWithMeta(getConnection(), sql, values);
            },
        });

        statementOwners.set(statement, { identity, sql, values });

        return statement;
    }

    return Object.freeze({
        prepare(sql) {
            if (typeof sql !== 'string') {
                throw new TypeError('DocStoreDatabase prepare(): the query must be a string');
            }

            return createStatement(sql, []);
        },

        async batch(statements) {
            if (!Array.isArray(statements) || statements.length === 0) {
                throw new TypeError('DocStoreDatabase batch(): statements must be a non-empty Array of prepared statements');
            }

            const owned = statements.map((statement) => statementOwners.get(statement));

            if (owned.some((entry) => entry?.identity !== identity)) {
                throw new TypeError('DocStoreDatabase batch(): every statement must come from this database\'s prepare()');
            }

            const connection = getConnection();

            // Synchronous from BEGIN to COMMIT, so no other call on the shared
            // connection can run inside the transaction.
            connection.exec('BEGIN');

            try {
                const results = owned.map(({ sql, values }) => executeWithMeta(connection, sql, values));
                connection.exec('COMMIT');
                return results;
            } catch (error) {
                // A statement can make SQLite end the transaction itself.
                if (connection.isTransaction) {
                    connection.exec('ROLLBACK');
                }
                throw error;
            }
        },
    });
}

function executeWithMeta(connection, sql, values) {
    const changesBefore = readTotalChanges(connection);
    const startedAt = performance.now();

    const results = execute(connection, sql, values);

    const duration = performance.now() - startedAt;
    const changes = readTotalChanges(connection) - changesBefore;

    return {
        success: true,
        results,
        meta: {
            changes,
            last_row_id: Number(connection.prepare('SELECT last_insert_rowid() AS id').get().id),
            changed_db: changes > 0,
            rows_read: results.length,
            rows_written: changes,
            duration,
        },
    };
}

// Runs one statement. Every check comes before it runs, so a refused
// statement changes nothing.
function execute(connection, sql, values) {
    assertExecutable(sql);

    const statement = connection.prepare(sql);

    // sourceSQL holds only the first statement's text. node:sqlite would
    // silently never run the rest.
    if (sql.slice(statement.sourceSQL.length).trim() !== '') {
        throw new AssertionError('DocStoreDatabase: a query must hold one statement');
    }

    return statement.all(...values.map(toBindingValue)).map(toResultRow);
}

function assertExecutable(sql) {
    // node:sqlite stops reading a query at a NUL character.
    if (sql.includes('\0')) {
        throw new AssertionError('DocStoreDatabase: a query must not contain a NUL character');
    }

    const withoutComments = sql.replace(COMMENT_PATTERN, '');

    // node:sqlite mishandles the empty statement it prepares from such a query.
    if (EMPTY_FIRST_STATEMENT_PATTERN.test(withoutComments)) {
        throw new AssertionError('DocStoreDatabase: the query does not contain a statement');
    }

    const transaction = TRANSACTION_STATEMENT_PATTERN.exec(withoutComments);

    if (transaction) {
        throw new AssertionError(
            `DocStoreDatabase can't run ${ transaction[1].toUpperCase() }, as D1 can't; use batch() for a transaction`,
        );
    }

    const named = NAMED_PARAMETER_PATTERN.exec(sql.replace(QUOTED_OR_COMMENT_PATTERN, ' '));

    if (named) {
        throw new AssertionError(`DocStoreDatabase: named parameter ${ named[1] } is not supported; use ? or ?NNN`);
    }
}

function readTotalChanges(connection) {
    return Number(connection.prepare('SELECT total_changes() AS n').get().n);
}

// What bind() keeps: a string, a number, null, or a standalone copy of a
// BLOB's bytes, so a caller changing its buffer later changes nothing.
function toStoredValue(value) {
    if (value === null || typeof value === 'string' || typeof value === 'number') {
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

    throw new AssertionError(`DocStoreDatabase bind(): a ${ describeType(value) } can't be bound, as on D1`);
}

// node:sqlite on Node.js binds an empty view over a zero-length buffer as
// NULL; D1 stores an empty BLOB.
function toBindingValue(value) {
    if (value instanceof Uint8Array && value.byteLength === 0) {
        return new Uint8Array(0);
    }

    return value;
}

function toResultRow(row) {
    const result = {};

    for (const [ key, value ] of Object.entries(row)) {
        result[key] = value instanceof Uint8Array ? Array.from(value) : value;
    }

    return result;
}

function describeType(value) {
    if (value === undefined) {
        return 'undefined value';
    }

    if (Array.isArray(value)) {
        return 'plain Array';
    }

    return typeof value;
}
