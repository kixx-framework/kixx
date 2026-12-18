import Collection from '../collections/base-document-store-collection.js';
import MigrationRecord from './migration-record.js';
import {
    assert,
    assertNonEmptyString,
    isPlainObject,
} from '../../../../kixx/assertions/mod.js';


/**
 * Table Data Gateway for durable migration progress records.
 *
 * Lifecycle writes deliberately expose only create and version-guarded update
 * helpers so concurrent drivers cannot overwrite or auto-merge ledger advances.
 *
 * It also holds the registry of declared migrations, the other half of the
 * migrations data: the transaction scripts reach both through
 * `context.getCollection('Migration')`.
 * @extends Collection
 */
export default class MigrationCollection extends Collection {

    static TYPE = 'Migration';

    static Record = MigrationRecord;

    #registry;

    /**
     * @param {Object} config
     * @param {import('../document-store/document-store.js').default} config.db - The DocumentStore
     * @param {import('./migration-registry.js').default} config.registry - The declared migrations
     * @throws {AssertionError} When `db` or `registry` is missing
     */
    constructor(config) {
        super(config);
        const { registry } = config;
        assert(registry, 'MigrationCollection requires a "registry" of declared migrations');
        this.#registry = registry;
    }

    /**
     * The declared migrations.
     * @type {import('./migration-registry.js').default}
     */
    get registry() {
        return this.#registry;
    }

    /**
     * Loads ledger state using the migration registry id.
     * @param {Object} context - Request or execution context passed through to the document store.
     * @param {string} id - Registered migration id.
     * @returns {Promise<MigrationRecord|null>} Stored progress, or null before the first real run.
     * @throws {AssertionError} When id is not a non-empty string.
     */
    async getByMigrationId(context, id) {
        assertNonEmptyString(id, 'MigrationCollection#getByMigrationId() id');
        return await this.get(context, id);
    }

    /**
     * Creates the first durable ledger state for a migration.
     * @param {Object} context - Request or execution context passed through to the document store.
     * @param {string} id - Registered migration id used as the record id.
     * @param {Object} attributes - Complete initial ledger attributes.
     * @returns {Promise<MigrationRecord>} The created progress record.
     * @throws {AssertionError} When id or attributes are invalid.
     * @throws {ValidationError} When the ledger attributes violate record invariants.
     * @throws {DocumentAlreadyExistsError} When another driver created the ledger first.
     */
    async createLedgerRecord(context, id, attributes) {
        assertNonEmptyString(id, 'MigrationCollection#createLedgerRecord() id');
        assert(
            isPlainObject(attributes),
            'MigrationCollection#createLedgerRecord() attributes must be a plain object',
        );
        return await this.create(context, { ...attributes, id });
    }

    /**
     * Persists a prepared ledger transition using optimistic concurrency.
     * @param {Object} context - Request or execution context passed through to the document store.
     * @param {MigrationRecord} record - Previously loaded record carrying the expected version.
     * @returns {Promise<MigrationRecord>} The committed progress record.
     * @throws {ValidationError} When the transition violates record invariants.
     * @throws {VersionConflictError} When another driver advanced the ledger first.
     * @throws {DocumentNotFoundError} When the ledger record no longer exists.
     */
    async updateLedgerRecord(context, record) {
        return await this.update(context, record);
    }
}
