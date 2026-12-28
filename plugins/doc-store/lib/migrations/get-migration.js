import { presentMigration } from './lib/present-migration.js';
import { AssertionError } from '../../../../kixx/errors/mod.js';
import { assertNonEmptyString } from '../../../../kixx/assertions/mod.js';


/**
 * Loads one declared migration merged with its durable lifecycle status.
 * @param {import('../../../../kixx/context/request-context.js').default} context - Active request context.
 * @param {string} id - Permanent migration id.
 * @returns {Promise<Object|null>} Migration status projection, or null when no migration has this id.
 * @throws {AssertionError} When id is invalid or an unexpected ledger read fails.
 */
export async function getMigration(context, id) {
    assertNonEmptyString(id, 'getMigration() id');

    const migrationLedger = context.getCollection('Migration');

    // The registry decides visibility; an undeclared id never reaches the ledger.
    const entry = migrationLedger.registry.get(id);
    if (!entry) {
        return null;
    }

    let record;
    try {
        record = await migrationLedger.getByMigrationId(context, id);
    } catch (cause) {
        throw new AssertionError('Unexpected error while loading migration status', { cause });
    }

    return presentMigration(entry, record);
}
