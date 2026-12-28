import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import routeModule from '../../../plugins/doc-store/routes.js';
import { listMigrations } from '../../../plugins/doc-store/lib/migrations/request-handlers/list-migrations.js';
import { runMigration } from '../../../plugins/doc-store/lib/migrations/request-handlers/run-migration.js';
import { generateDeployKey, requireDeployKey } from '../../../kixx/deploy-key/mod.js';
import { mountRoutes } from '../../../kixx/http-router/mount-routes.js';
import VirtualHost from '../../../kixx/http-router/virtual-host.js';
import { catchError, makeMigrationsContext, makeModule } from './lib/migrations/migrations-harness.js';


const MANIFEST_FILE = fileURLToPath(new URL('../../../plugins/doc-store/plugin.json', import.meta.url));
const ID = '2026-12-17-backfill';

function makeVirtualHost() {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
    const [ entry ] = manifest.routes;

    return VirtualHost.fromSpecification({
        hostname: 'example.com',
        routes: mountRoutes({ plugin: 'doc-store', module: entry.module, mount: entry.mount, name: entry.name, routes: routeModule }),
    });
}

// A KeyValueStore stand-in, for the deploy key's failure count.
function makeKeyValueStore() {
    const values = new Map();
    return {
        async get(_context, key) {
            return values.get(key) ?? null;
        },
        async put(_context, key, value) {
            values.set(key, value);
        },
        async delete(_context, key) {
            values.delete(key);
        },
    };
}

async function makeContext(options) {
    const { key, hash } = await generateDeployKey();
    const harness = makeMigrationsContext(Object.assign({
        hash,
        migrations: [ { owner: 'app', id: ID, module: makeModule(async () => ({ done: true, cursor: null, stats: {} })) } ],
    }, options));

    const kv = makeKeyValueStore();
    const getService = harness.context.getService;
    harness.context.getService = (name) => (name === 'KeyValueStore' ? kv : getService(name));

    return Object.assign(harness, { key });
}

function makeRequest(method, bearer, pathnameParams = {}) {
    return {
        method,
        ip: '203.0.113.7',
        pathnameParams,
        headers: new Headers(),
        getAuthorizationBearer: () => bearer,
    };
}

function makeResponse() {
    return { respondWithJSON: (status, body, options) => ({ status, body, options }) };
}


describe('doc-store routes', ({ it }) => {

    it('puts the deploy key check, and only it, on the mount', () => {
        assertEqual('inboundMiddleware,routes', Object.keys(routeModule).join(','));
        assertEqual(1, routeModule.inboundMiddleware.length);
        assertEqual(requireDeployKey, routeModule.inboundMiddleware[0]);
    });

    it('lists with GET and runs with POST, each with one handler and no grant', () => {
        const described = routeModule.routes.map((route) => {
            const targets = route.targets.map((target) => `${ target.methods.join('|') }:${ target.requestHandlers.length }`);
            return `${ route.pattern } ${ route.name } ${ targets.join(',') }`;
        });

        assertEqual('{/} list GET:1\n/:id/run run POST:1', described.join('\n'));
        assertEqual(listMigrations, routeModule.routes[0].targets[0].requestHandlers[0]);
        assertEqual(runMigration, routeModule.routes[1].targets[0].requestHandlers[0]);
    });

    it('mounts at /admin-api/v1/migrations, with and without a trailing slash', () => {
        const [ list, run ] = makeVirtualHost().routes;

        assertEqual('admin-api-migrations/list', list.name);
        assertEqual('admin-api-migrations/run', run.name);
        assertEqual(true, list.matchPathname('/admin-api/v1/migrations') !== null);
        assertEqual(true, list.matchPathname('/admin-api/v1/migrations/') !== null);
        assertEqual(ID, run.matchPathname(`/admin-api/v1/migrations/${ ID }/run`).id);
        assertEqual(null, list.matchPathname('/admin-api/v1'));
    });

    it('answers 401 without the deploy key outside development', async () => {
        const { context, close } = await makeContext();

        try {
            for (const route of makeVirtualHost().routes) {
                const target = route.targets[0];

                for (const bearer of [ null, 'kxdk_wrong' ]) {
                    const request = makeRequest(target.allowedMethods[0], bearer);
                    const error = await catchError(() => target.invokeMiddleware(context, request, makeResponse()));

                    assertEqual(401, error?.httpStatusCode, `${ route.name } ${ bearer }`);
                    assertEqual('DeployKeyRequired', error.code);
                }
            }
        } finally {
            close();
        }
    });

    it('lists migrations for a request carrying the deploy key', async () => {
        const { context, key, close } = await makeContext();

        try {
            const [ list ] = makeVirtualHost().routes;
            const response = await list.targets[0].invokeMiddleware(context, makeRequest('GET', key), makeResponse());

            assertEqual(200, response.status);
            assertEqual(ID, response.body.data[0].id);
            assertEqual('pending', response.body.data[0].attributes.status);
        } finally {
            close();
        }
    });

    it('is open in development when no deploy key hash is set', async () => {
        const { context, close } = await makeContext({ hash: null, environment: 'development' });

        try {
            const [ list ] = makeVirtualHost().routes;
            const response = await list.targets[0].invokeMiddleware(context, makeRequest('GET', null), makeResponse());

            assertEqual(200, response.status);
        } finally {
            close();
        }
    });
});
