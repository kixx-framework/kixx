// A data migration in two batches over the table the migration before it
// creates, so the integration suite can follow a cursor. Each write replaces
// its row, so a run after a forced restart writes the same rows again.
import { InvalidCursorError } from '../../../plugins/doc-store/mod.js';


export const description = 'Fill the integration_probe_rows table in two batches.';

const ROWS = [ [ 'a', 1 ], [ 'b', 2 ], [ 'c', 3 ] ];
const BATCH_SIZE = 2;

export async function migrate(context, { cursor, dryRun }) {
    const start = readCursor(cursor);
    const rows = ROWS.slice(start, start + BATCH_SIZE);
    const next = start + rows.length;

    if (!dryRun) {
        const db = context.getService('DocStoreDatabase').getDatabase(context);
        const sql = 'INSERT INTO integration_probe_rows (id, value) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET value = excluded.value';

        await db.batch(rows.map(([ id, value ]) => db.prepare(sql).bind(id, value)));
    }

    const done = next >= ROWS.length;

    return { done, cursor: done ? null : String(next), stats: { rows: rows.length } };
}

// Null starts at the first row. Otherwise the index of the next row, as the
// previous batch returned it.
function readCursor(cursor) {
    if (cursor === null || cursor === undefined) {
        return 0;
    }

    const start = Number(cursor);

    if (!Number.isInteger(start) || start <= 0 || start >= ROWS.length || String(start) !== cursor) {
        throw new InvalidCursorError();
    }

    return start;
}
