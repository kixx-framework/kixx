import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { runMigration } from '../../../../../../plugins/doc-store/lib/migrations/request-handlers/run-migration.js';
import InvalidCursorError from '../../../../../../plugins/doc-store/lib/document-store/invalid-cursor-error.js';
import { JSON_API_CONTENT_TYPE } from '../../../../../../kixx/http-router/http-router.js';
import { deployKeyActor } from '../../../../../../kixx/deploy-key/mod.js';
import { catchError, makeMigrationsContext, makeModule } from '../migrations-harness.js';


const ID = '2026-12-17-backfill';

function makeRequest(attributes, options = {}) {
    const { contentType = JSON_API_CONTENT_TYPE, type = 'MigrationRun', id = ID } = options;

    return {
        pathnameParams: { id },
        getContentMediaType: () => contentType,
        json: async () => ({ data: { type, attributes } }),
    };
}

function makeResponse() {
    return { respondWithJSON: (status, body, options) => ({ status, body, options }) };
}

function setup(migrate, options) {
    return makeMigrationsContext(Object.assign({
        migrations: [ { owner: 'app', id: ID, module: makeModule(migrate) } ],
    }, options));
}


describe('Admin API runMigration handler', ({ it }) => {
    it('runs one batch and answers a MigrationRun resource', async () => {
        const { context, ledger, close } = setup(async () => ({ done: true, cursor: null, stats: { scanned: 2 } }));

        try {
            const result = await runMigration(context, makeRequest({}), makeResponse());

            assertEqual(200, result.status);
            assertEqual(JSON_API_CONTENT_TYPE, result.options.contentType);
            assertEqual(JSON.stringify({
                data: {
                    type: 'MigrationRun',
                    attributes: { done: true, cursor: null, stats: { scanned: 2 }, status: 'applied', dryRun: false },
                    id: ID,
                },
            }), JSON.stringify(result.body));

            const record = await ledger.getByMigrationId(context, ID);
            assertEqual(deployKeyActor(context).id, record.get('startedBy'), 'the deploy key actor started it');
        } finally {
            close();
        }
    });

    it('runs a dry batch with the caller\'s cursor', async () => {
        const calls = [];
        const { context, close } = setup(async (_context, args) => {
            calls.push(args);
            return { done: false, cursor: 'page-2', stats: {} };
        });

        try {
            const result = await runMigration(context, makeRequest({ dryRun: true, cursor: 'page-1' }), makeResponse());

            assertEqual('dry-run', result.body.data.attributes.status);
            assertEqual('page-2', result.body.data.attributes.cursor);
            assertEqual(JSON.stringify([ { cursor: 'page-1', dryRun: true } ]), JSON.stringify(calls));
        } finally {
            close();
        }
    });

    it('answers 400 for an invalid dry-run cursor', async () => {
        const { context, close } = setup(async () => {
            throw new InvalidCursorError();
        });

        try {
            const error = await catchError(() => runMigration(context, makeRequest({ dryRun: true, cursor: 'x' }), makeResponse()));
            assertEqual('BadRequestError', error?.name);
            assertEqual(400, error.httpStatusCode);
        } finally {
            close();
        }
    });

    it('rejects invalid attributes, a wrong type, and a wrong media type', async () => {
        const { context, close } = setup(async () => ({ done: true, cursor: null, stats: {} }));

        try {
            for (const attributes of [ { dryRun: 'yes' }, { force: 1 }, { cursor: 7 }, { dryRun: true, force: true } ]) {
                const error = await catchError(() => runMigration(context, makeRequest(attributes), makeResponse()));
                assertEqual('ValidationError', error?.name, JSON.stringify(attributes));
            }

            let error = await catchError(() => runMigration(context, makeRequest({}, { type: 'Migration' }), makeResponse()));
            assertEqual(409, error?.httpStatusCode);

            error = await catchError(() => runMigration(context, makeRequest({}, { contentType: 'application/json' }), makeResponse()));
            assertEqual(415, error?.httpStatusCode);
        } finally {
            close();
        }
    });

    it('answers 404 for an undeclared id', async () => {
        const { context, close } = setup(async () => ({ done: true, cursor: null, stats: {} }));

        try {
            const error = await catchError(() => runMigration(context, makeRequest({}, { id: '2026-01-01-missing' }), makeResponse()));
            assertEqual(404, error?.httpStatusCode);
        } finally {
            close();
        }
    });
});
