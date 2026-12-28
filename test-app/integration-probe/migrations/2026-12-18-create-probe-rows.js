// A table-creating migration, run by the integration suite through the
// migrations endpoint and `kixx-dev admin migrations`. Safe to run again.
export const description = 'Create the integration_probe_rows table.';

export async function migrate(context, { dryRun }) {
    if (!dryRun) {
        const db = context.getService('DocStoreDatabase').getDatabase(context);

        await db.batch([
            db.prepare('CREATE TABLE IF NOT EXISTS integration_probe_rows (id TEXT PRIMARY KEY, value INTEGER NOT NULL)'),
            db.prepare('CREATE INDEX IF NOT EXISTS integration_probe_rows_value ON integration_probe_rows (value)'),
        ]);
    }

    return { done: true, cursor: null, stats: {} };
}
