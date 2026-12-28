import { ServiceUnavailableError } from '../../../../kixx/errors/mod.js';


/**
 * Expected error thrown when a table collection's table doesn't exist yet,
 * because the migration that creates it hasn't run.
 *
 * It is a `ServiceUnavailableError`, so a transport that maps errors to
 * responses answers 503. The operator fixes it by running the migration.
 * @extends ServiceUnavailableError
 */
export default class TableNotReadyError extends ServiceUnavailableError {

    /**
     * Stable application error code.
     * @type {string}
     * @static
     * @readonly
     */
    static CODE = 'TableNotReadyError';

    /**
     * @param {string} table - The missing table
     * @param {string|null} migration - Id of the migration that creates it, when the collection names one
     * @param {Object} [options] - Error options
     * @param {Error} [options.cause] - The database error
     */
    constructor(table, migration, options) {
        const remedy = migration ? `run migration ${ migration }` : 'run the migration that creates it';

        super(
            `Table ${ table } does not exist yet; ${ remedy }`,
            { cause: options?.cause },
            TableNotReadyError,
        );

        Object.defineProperties(this, {
            /**
             * The missing table.
             * @name table
             * @type {string}
             */
            table: {
                value: table,
                enumerable: true,
            },
            /**
             * Id of the migration that creates the table, or null.
             * @name migration
             * @type {string|null}
             */
            migration: {
                value: migration ?? null,
                enumerable: true,
            },
        });
    }
}
