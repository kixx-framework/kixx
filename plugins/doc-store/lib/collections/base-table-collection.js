import Record from './base-table-record.js';
import TableNotReadyError from './table-not-ready-error.js';
import {
    assert,
    assertArray,
    assertFunction,
    assertNonEmptyString,
    AssertionError,
    isNonEmptyString,
    toFriendlyString,
} from '../../../../kixx/assertions/mod.js';


const TABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

// SQLite's message for a missing table, as node:sqlite and D1 report it.
const MISSING_TABLE_PATTERN = /no such table: (?:main\.)?["`[]?([A-Za-z0-9_]+)/i;


/**
 * Table Data Gateway over one SQL table of your own in the doc-store
 * database, beside the document store's documents.
 *
 * Subclasses set `TABLE`, and optionally `MIGRATION` (the id of the migration
 * that creates the table) and `Record`. They write their own SQL in named
 * methods and run it through the protected helpers `first()`, `all()`,
 * `run()`, and `batch()`, which take `context` first, like every Collection
 * method. Rows come back as instances of `Record`.
 *
 * When the table doesn't exist yet, a helper throws `TableNotReadyError`
 * naming the migration to run, instead of SQLite's error.
 *
 * Nothing requires this class: code may use the `DocStoreDatabase` service
 * directly when it needs to (`getDatabase()` returns the same handle).
 *
 * @see DocStoreDatabaseInterface in ../database/doc-store-database-interface.js for the SQL rules
 */
export default class BaseTableCollection {

    /**
     * The table this collection reads and writes. Must be overridden on every subclass.
     * @type {string|null}
     */
    static TABLE = null;

    /**
     * Id of the migration that creates the table, named in `TableNotReadyError`.
     * @type {string|null}
     */
    static MIGRATION = null;

    /**
     * DTO class rows are wrapped in. Optionally override with a Record subclass.
     * @type {typeof Record}
     */
    static Record = Record;

    #database;

    /**
     * @param {Object} config
     * @param {import('../database/doc-store-database-interface.js').DocStoreDatabaseInterface} config.database - The
     *   `DocStoreDatabase` service
     * @throws {AssertionError} When `database` is missing, or `TABLE` is not a valid table name
     */
    constructor(config) {
        const { database } = config ?? {};
        assert(database, 'BaseTableCollection constructor requires a "database" (the DocStoreDatabase service)');
        assertFunction(database.getDatabase, 'BaseTableCollection database must have getDatabase()');
        this.#database = database;

        const { TABLE, MIGRATION } = this.constructor;

        if (!isNonEmptyString(TABLE) || !TABLE_NAME_PATTERN.test(TABLE)) {
            throw new AssertionError(
                `${ this.constructor.name }.TABLE must be a table name of letters, digits, and underscores (got ${ toFriendlyString(TABLE) })`,
            );
        }
        if (MIGRATION !== null) {
            assertNonEmptyString(MIGRATION, `${ this.constructor.name }.MIGRATION must be a migration id or null`);
        }

        Object.defineProperties(this, {
            /**
             * The table this collection reads and writes.
             * @name table
             * @type {string}
             * @readonly
             */
            table: {
                value: TABLE,
                enumerable: true,
            },
            /**
             * Id of the migration that creates the table, or null.
             * @name migration
             * @type {string|null}
             * @readonly
             */
            migration: {
                value: MIGRATION,
                enumerable: true,
            },
            /**
             * DTO class rows are wrapped in.
             * @name Record
             * @type {typeof Record}
             * @readonly
             */
            Record: {
                value: this.constructor.Record,
                enumerable: true,
            },
        });
    }

    /**
     * Returns the database handle, for SQL the helpers don't cover. Errors
     * from it are not translated.
     * @param {Object} context - Request or execution context
     * @returns {import('../database/doc-store-database-interface.js').DocStoreDatabaseHandle}
     */
    getDatabase(context) {
        return this.#database.getDatabase(context);
    }

    /**
     * Runs a query and wraps its first row in `Record`.
     * @protected
     * @param {Object} context - Request or execution context
     * @param {string} sql - One SQL statement with `?` or `?NNN` parameters
     * @param {...*} values - Values for the parameters
     * @returns {Promise<Record|null>} The first row, or null when there is none
     * @throws {TableNotReadyError} When this collection's table doesn't exist yet
     */
    async first(context, sql, ...values) {
        const row = await this.#translate(() => this.#prepare(context, sql, values).first());
        return row ? this.Record.fromRow(row) : null;
    }

    /**
     * Runs a query and wraps every row in `Record`.
     * @protected
     * @param {Object} context - Request or execution context
     * @param {string} sql - One SQL statement with `?` or `?NNN` parameters
     * @param {...*} values - Values for the parameters
     * @returns {Promise<Record[]>}
     * @throws {TableNotReadyError} When this collection's table doesn't exist yet
     */
    async all(context, sql, ...values) {
        const { results } = await this.#translate(() => this.#prepare(context, sql, values).all());
        return results.map((row) => this.Record.fromRow(row));
    }

    /**
     * Runs a statement that changes data.
     * @protected
     * @param {Object} context - Request or execution context
     * @param {string} sql - One SQL statement with `?` or `?NNN` parameters
     * @param {...*} values - Values for the parameters
     * @returns {Promise<import('../database/doc-store-database-interface.js').DocStoreDatabaseResult>}
     * @throws {TableNotReadyError} When this collection's table doesn't exist yet
     */
    async run(context, sql, ...values) {
        return this.#translate(() => this.#prepare(context, sql, values).run());
    }

    /**
     * Runs statements in one transaction: all of them take effect, or none.
     * @protected
     * @param {Object} context - Request or execution context
     * @param {Array<Array>} statements - Each one `[ sql, ...values ]`
     * @returns {Promise<import('../database/doc-store-database-interface.js').DocStoreDatabaseResult[]>}
     * @throws {TableNotReadyError} When this collection's table doesn't exist yet
     */
    async batch(context, statements) {
        assertArray(statements, 'BaseTableCollection#batch() statements must be an Array of [ sql, ...values ]');

        return this.#translate(() => {
            const db = this.getDatabase(context);

            const prepared = statements.map((statement) => {
                assertArray(statement, 'BaseTableCollection#batch() each statement must be [ sql, ...values ]');
                const [ sql, ...values ] = statement;
                return bindStatement(db, sql, values);
            });

            return db.batch(prepared);
        });
    }

    #prepare(context, sql, values) {
        return bindStatement(this.getDatabase(context), sql, values);
    }

    async #translate(fn) {
        try {
            return await fn();
        } catch (cause) {
            const match = MISSING_TABLE_PATTERN.exec(cause?.message ?? '');

            if (match && match[1].toLowerCase() === this.table.toLowerCase()) {
                throw new TableNotReadyError(this.table, this.migration, { cause });
            }

            throw cause;
        }
    }
}


function bindStatement(db, sql, values) {
    assertNonEmptyString(sql, 'BaseTableCollection SQL must be a non-empty string');
    const statement = db.prepare(sql);
    return values.length > 0 ? statement.bind(...values) : statement;
}
