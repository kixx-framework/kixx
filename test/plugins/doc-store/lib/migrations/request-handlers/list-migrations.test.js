import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { listMigrations } from '../../../../../../plugins/doc-store/lib/migrations/request-handlers/list-migrations.js';
import MigrationRegistry from '../../../../../../plugins/doc-store/lib/migrations/migration-registry.js';
import { JSON_API_CONTENT_TYPE } from '../../../../../../kixx/http-router/http-router.js';


function makeRecord(attributes) {
    return {
        get(name) {
            return attributes[name];
        },
    };
}

function makeContext(record) {
    return {
        getCollection(name) {
            assertEqual('Migration', name);
            return {
                registry: new MigrationRegistry([
                    {
                        owner: 'visits',
                        id: '2026-12-17-seed-visits',
                        module: { description: 'Seeds visits.', migrate: async () => ({ done: true, cursor: null, stats: {} }) },
                    },
                ]),
                async getByMigrationId() {
                    return record;
                },
            };
        },
    };
}

function makeResponse() {
    return { respondWithJSON: (status, body, options) => ({ status, body, options }) };
}


describe('Admin API listMigrations handler', ({ it }) => {

    it('answers JSON:API Migration resources with the owner and no cursor', async () => {
        const record = makeRecord({
            status: 'applied',
            cursor: 'secret-cursor',
            stats: { scanned: 30 },
            batchCount: 3,
            startedBy: 'admin-1',
            startedAt: '2026-10-16T10:00:00.000Z',
            lastBatchAt: '2026-10-16T10:02:00.000Z',
            completedAt: '2026-10-16T10:02:00.000Z',
            error: null,
        });

        const result = await listMigrations(makeContext(record), {}, makeResponse());

        assertEqual(200, result.status);
        assertEqual(JSON_API_CONTENT_TYPE, result.options.contentType);

        const [ resource ] = result.body.data;
        assertEqual('Migration', resource.type);
        assertEqual('2026-12-17-seed-visits', resource.id);
        assertEqual('visits', resource.attributes.owner);
        assertEqual(
            [
                'owner',
                'description',
                'status',
                'stats',
                'batchCount',
                'startedBy',
                'startedAt',
                'completedAt',
                'error',
            ].join(','),
            Object.keys(resource.attributes).join(','),
        );
    });
});
