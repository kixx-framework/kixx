import { requireDeployKey } from '../../kixx/deploy-key/mod.js';
import { listMigrations } from './lib/migrations/request-handlers/list-migrations.js';
import { runMigration } from './lib/migrations/request-handlers/run-migration.js';


// The migrations endpoints, mounted at /admin-api/v1/migrations by the
// manifest. A valid deploy key grants both, so the key is checked once, on
// the mount, and no route carries its own grant.
export default {
    inboundMiddleware: [ requireDeployKey ],
    routes: [
        {
            pattern: '{/}',
            name: 'list',
            targets: [
                {
                    name: 'get',
                    methods: [ 'GET' ],
                    requestHandlers: [ listMigrations ],
                },
            ],
        },
        {
            pattern: '/:id/run',
            name: 'run',
            targets: [
                {
                    name: 'post',
                    methods: [ 'POST' ],
                    requestHandlers: [ runMigration ],
                },
            ],
        },
    ],
};
