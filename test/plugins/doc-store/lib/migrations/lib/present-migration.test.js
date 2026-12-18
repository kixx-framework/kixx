import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { presentMigration } from '../../../../../../plugins/doc-store/lib/migrations/lib/present-migration.js';


const entry = { owner: 'visits', id: '2026-12-17-seed-visits', description: 'Seeds visits.', migrate() {} };

const FIELDS = 'id,owner,description,status,stats,batchCount,startedBy,startedAt,lastBatchAt,completedAt,error';


describe('presentMigration', ({ it }) => {
    it('presents a pending migration before its first real run', () => {
        const result = presentMigration(entry, null);

        assertEqual(FIELDS, Object.keys(result).join(','));
        assertEqual('pending', result.status);
        assertEqual('visits', result.owner);
        assertEqual(null, result.stats);
    });

    it('presents the ledger fields, never the cursor', () => {
        const attributes = {
            status: 'running',
            cursor: 'secret',
            stats: { scanned: 1 },
            batchCount: 1,
            startedBy: 'actor-1',
            startedAt: '2026-12-17T10:00:00.000Z',
            lastBatchAt: '2026-12-17T10:00:00.000Z',
            completedAt: null,
            error: null,
        };

        const result = presentMigration(entry, { get: (name) => attributes[name] });

        assertEqual(FIELDS, Object.keys(result).join(','));
        assertEqual('running', result.status);
        assertEqual('actor-1', result.startedBy);
        assertEqual(false, JSON.stringify(result).includes('secret'));
    });
});
