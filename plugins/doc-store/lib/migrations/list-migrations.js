import { presentMigration } from './lib/present-migration.js';
import { AssertionError } from '../../../../kixx/errors/mod.js';


/**
 * Lists every declared migration, in id order, with its durable lifecycle status.
 * @param {import('../../../../kixx/context/request-context.js').default} context - Active request context.
 * @returns {Promise<Object[]>} Migration descriptions merged with durable lifecycle status.
 * @throws {AssertionError} When an unexpected ledger read fails.
 */
export async function listMigrations(context) {
    const migrationLedger = context.getCollection('Migration');
    const registeredMigrations = migrationLedger.registry.list();

    let ledgerRecords;
    try {
        ledgerRecords = await Promise.all(registeredMigrations.map(async ({ id }) => {
            return await migrationLedger.getByMigrationId(context, id);
        }));
    } catch (cause) {
        throw new AssertionError('Unexpected error while listing migration status', { cause });
    }

    // Registry entries define both visibility and order. A ledger scan would
    // expose retired or malformed records which are not runnable in this build.
    return registeredMigrations.map((entry, index) => {
        return presentMigration(entry, ledgerRecords[index]);
    });
}
