import {
    assert,
    assertArray,
    assertNonEmptyString,
    isFunction,
    isNonEmptyString,
    isPlainObject,
} from '../../../../kixx/assertions/mod.js';


const MIGRATION_ID_PATTERN = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/;


/**
 * @typedef {Object} RegisteredMigration
 * @property {string} owner - `app`, or the name of the plugin that declared it
 * @property {string} id - Permanent migration id, `YYYY-MM-DD-kebab-description`
 * @property {string} description - What the migration does, for operators
 * @property {function(Object, {cursor: (string|null), dryRun: boolean}): Promise<{done: boolean, cursor: (string|null), stats: Object}>} migrate
 *   - Runs one bounded batch
 */

/**
 * The migrations the app and the installed plugins declare, read from
 * `context.migrations` (the list the generated registries carry from the
 * manifests).
 *
 * The list is validated on first use, not at startup, so a broken migration
 * module fails the migrations endpoints and nothing else.
 */
export default class MigrationRegistry {

    #declared;
    #entries = null;

    /**
     * @param {Array<{owner: string, id: string, module: Object}>} declaredMigrations - `context.migrations`
     * @throws {AssertionError} When declaredMigrations is not an Array
     */
    constructor(declaredMigrations) {
        assertArray(declaredMigrations, 'MigrationRegistry requires the declared migrations (context.migrations)');
        this.#declared = declaredMigrations;
    }

    /**
     * Lists every declared migration, in id order.
     * @returns {RegisteredMigration[]}
     * @throws {AssertionError} When a declared migration breaks the module contract
     */
    list() {
        return Array.from(this.#getEntries().values());
    }

    /**
     * Finds one declared migration.
     * @param {string} id - Permanent migration id
     * @returns {RegisteredMigration|null} The migration, or null when none has this id
     * @throws {AssertionError} When id is not a non-empty string, or a declared migration breaks the module contract
     */
    get(id) {
        assertNonEmptyString(id, 'MigrationRegistry#get() id');
        return this.#getEntries().get(id) ?? null;
    }

    #getEntries() {
        if (!this.#entries) {
            this.#entries = validateMigrationRegistry(this.#declared);
        }
        return this.#entries;
    }
}

/**
 * Checks every declared migration and its module's exports.
 * @param {Array<{owner: string, id: string, module: Object}>} declaredMigrations - Declared migrations
 * @returns {Map<string, RegisteredMigration>} Entries by id, in id order
 * @throws {AssertionError} When an entry or its module violates the migration contract; the message names the owner and id
 */
export function validateMigrationRegistry(declaredMigrations) {
    assertArray(declaredMigrations, 'validateMigrationRegistry() declared migrations must be an Array');

    const entries = [];
    const ids = new Set();

    for (const declared of declaredMigrations) {
        assert(isPlainObject(declared), 'validateMigrationRegistry() each declared migration must be a plain object');

        const { owner, id, module } = declared;
        const label = `migration "${ id }" (declared by ${ owner })`;

        assertNonEmptyString(owner, `validateMigrationRegistry() ${ label } owner`);
        assert(
            isNonEmptyString(id) && MIGRATION_ID_PATTERN.test(id),
            `validateMigrationRegistry() ${ label } id must use YYYY-MM-DD-short-kebab-description format`,
        );
        assert(!ids.has(id), `validateMigrationRegistry() ${ label } is declared more than once`);
        assert(module && typeof module === 'object', `validateMigrationRegistry() ${ label } module must be a module namespace`);
        assert(
            isNonEmptyString(module.description),
            `validateMigrationRegistry() ${ label } module must export a non-empty string "description"`,
        );
        assert(
            isFunction(module.migrate),
            `validateMigrationRegistry() ${ label } module must export a function "migrate"`,
        );

        ids.add(id);
        entries.push({ owner, id, description: module.description, migrate: module.migrate });
    }

    entries.sort((a, b) => (a.id < b.id ? -1 : 1));

    return new Map(entries.map((entry) => [ entry.id, entry ]));
}
