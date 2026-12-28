import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from '../../../../lib/vendor/kixx-assert/mod.js';
import { editCloudflareConfig } from '../../../../lib/cloudflare/provision/cloudflare-config-edit.js';
import { decideKVNamespaces, listKVNamespaceIdChanges } from '../../../../lib/cloudflare/provision/kv-namespaces.js';
import { createD1Databases, decideD1Databases, listD1DatabaseIdChanges } from '../../../../lib/cloudflare/provision/d1-databases.js';
import { reportDurableObjects } from '../../../../lib/cloudflare/provision/durable-objects.js';
import { parseJsonc } from '../../../helpers/fake-parsers.js';


const FILEPATH = '/work/my-site/cloudflare-config.jsonc';

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('cloudflare/provision/editCloudflareConfig()', ({ it }) => {
    const text = '{\n    // c\n    "a": { "id": "replace-with-id" },\n    "b": {}\n}\n';

    it('returns the same text when there is no change, without parsing', () => {
        const parse = () => {
            throw new Error('parsed');
        };

        assertEqual(text, editCloudflareConfig({ text, filepath: FILEPATH, parseJsonc: parse, changes: [] }));
    });

    it('replaces a member that exists and inserts one that doesn\'t', () => {
        const edited = editCloudflareConfig({
            text,
            filepath: FILEPATH,
            parseJsonc,
            changes: [
                { path: [ 'a', 'id' ], value: 'one' },
                { path: [ 'b', 'id' ], value: 'two' },
            ],
        });

        assertEqual('{\n    // c\n    "a": { "id": "one" },\n    "b": {\n        "id": "two"\n    }\n}\n', edited);
    });

    it('refuses text the project\'s parser refuses', () => {
        const error = catchError(() => editCloudflareConfig({
            text: '{ nope',
            filepath: FILEPATH,
            parseJsonc,
            changes: [ { path: [ 'a' ], value: 'x' } ],
        }));

        assertEqual('UsageError', error?.name);
        assertMatches(FILEPATH, error.message);
    });

    it('refuses a missing block, naming each member with its hint or value', () => {
        const error = catchError(() => editCloudflareConfig({
            text,
            filepath: FILEPATH,
            parseJsonc,
            changes: [
                { path: [ 'missing', 'id' ], value: '0000', hint: 'replace-with-namespace-id' },
                { path: [ 'accountId' ], value: 'abc' },
            ],
        }));

        assertEqual('UsageError', error?.name);
        assertMatches('Nothing was written', error.message);
        assertMatches('missing.id: "replace-with-namespace-id"', error.message);
        assertMatches('accountId: "abc"', error.message);
    });

    it('refuses an edit the parser reads differently from what was meant', () => {
        // A parser that drops "b" after the edit stands in for a scanner mistake.
        let calls = 0;
        const parse = (source) => {
            calls += 1;
            const value = parseJsonc(source);
            if (calls > 1) {
                delete value.b;
            }
            return value;
        };

        const error = catchError(() => editCloudflareConfig({
            text,
            filepath: FILEPATH,
            parseJsonc: parse,
            changes: [ { path: [ 'a', 'id' ], value: 'one' } ],
        }));

        assertEqual('UsageError', error?.name);
        assertMatches('would change more than those members', error.message);
    });
});

describe('cloudflare/provision/kv-namespaces', ({ it }) => {
    const namespace = (config, namespaceName, namespaceId = null) => ({
        owner: 'kixx',
        config,
        bindingName: config.toUpperCase().replace('.', '_'),
        namespaceName,
        namespaceId,
    });

    it('decides verified, adopted, and created from one listing', () => {
        const decisions = decideKVNamespaces({
            kvNamespaces: [ namespace('A', 'site-a', 'id-a'), namespace('B', 'site-b'), namespace('C', 'site-c') ],
            existing: [ { id: 'id-a', title: 'site-a' }, { id: 'id-b', title: 'site-b' } ],
            environment: 'production',
            configFilepath: FILEPATH,
        });

        assertEqual('verified:id-a,adopted:id-b,created:null', decisions.map(({ action, namespaceId }) => `${ action }:${ namespaceId }`).join(','));
    });

    it('never adopts a namespace another environment records', () => {
        const error = catchError(() => decideKVNamespaces({
            kvNamespaces: [ namespace('A', 'site-a') ],
            existing: [ { id: 'id-a', title: 'site-a' } ],
            recordedElsewhere: [ { namespaceId: 'id-a', path: 'environments.production.A.namespaceId' } ],
            environment: 'staging',
            configFilepath: FILEPATH,
        }));

        assertEqual('UsageError', error.name);
        assertMatches('environments.staging.A.namespaceName', error.message);
        assertMatches('environments.production.A.namespaceId records', error.message);
    });

    it('lists an id change for each namespace not already recorded, with stand-ins when planning', () => {
        const decisions = [
            { config: 'A', namespaceId: 'id-a', action: 'verified' },
            { config: 'B.kv', namespaceId: 'id-b', action: 'adopted' },
            { config: 'C', namespaceId: null, action: 'created' },
        ];

        const planned = listKVNamespaceIdChanges({ decisions, environment: 'staging', standInId: '0000' });

        assertEqual('environments.staging.B.kv.namespaceId,environments.staging.C.namespaceId', planned.map(({ path }) => path.join('.')).join(','));
        assertEqual('0000,0000', planned.map(({ value }) => value).join(','));

        const real = listKVNamespaceIdChanges({ decisions, environment: 'staging' });

        assertEqual('id-b,null', real.map(({ value }) => String(value)).join(','));
    });
});

describe('cloudflare/provision/d1-databases', ({ it }) => {
    const database = (config, databaseName, databaseId = null) => ({
        owner: 'doc-store',
        config,
        bindingName: config,
        databaseName,
        databaseId,
    });

    it('decides verified, adopted, and created from one listing', () => {
        const decisions = decideD1Databases({
            d1Databases: [ database('A', 'site-a', 'id-a'), database('B', 'site-b'), database('C', 'site-c') ],
            existing: [ { id: 'id-a', name: 'site-a' }, { id: 'id-b', name: 'site-b' } ],
            environment: 'production',
            configFilepath: FILEPATH,
        });

        assertEqual(
            'verified:id-a,adopted:id-b,created:null',
            decisions.map(({ action, databaseId }) => `${ action }:${ databaseId }`).join(','),
        );
        assertEqual('doc-store', decisions[0].owner);
    });

    it('refuses a recorded id the account lacks, or whose database has another name', () => {
        const unknown = catchError(() => decideD1Databases({
            d1Databases: [ database('DOCUMENT_STORE', 'site-docs', 'id-gone') ],
            existing: [],
            environment: 'production',
            configFilepath: FILEPATH,
        }));
        const renamed = catchError(() => decideD1Databases({
            d1Databases: [ database('DOCUMENT_STORE', 'site-docs', 'id-a') ],
            existing: [ { id: 'id-a', name: 'other-db' } ],
            environment: 'production',
            configFilepath: FILEPATH,
        }));

        assertEqual('UsageError', unknown?.name);
        assertMatches('environments.production.DOCUMENT_STORE.databaseId', unknown.message);
        assertMatches('not a D1 database in this Cloudflare account', unknown.message);
        assertMatches('the id of the D1 database "other-db"', renamed.message);
        assertMatches('DOCUMENT_STORE.databaseName is "site-docs"', renamed.message);
    });

    it('never adopts a database another environment records', () => {
        const error = catchError(() => decideD1Databases({
            d1Databases: [ database('DOCUMENT_STORE', 'site-docs') ],
            existing: [ { id: 'id-a', name: 'site-docs' } ],
            recordedElsewhere: [ { databaseId: 'id-a', path: 'environments.production.DOCUMENT_STORE.databaseId' } ],
            environment: 'staging',
            configFilepath: FILEPATH,
        }));

        assertEqual('UsageError', error?.name);
        assertMatches('environments.production.DOCUMENT_STORE.databaseId records', error.message);
    });

    it('creates each planned database in order, with its new id', async () => {
        const created = [];
        const client = {
            async createD1Database(name) {
                created.push(name);
                return { id: `new-${ name }`, name };
            },
        };
        const decisions = decideD1Databases({
            d1Databases: [ database('A', 'site-a', 'id-a'), database('B', 'site-b'), database('C', 'site-c') ],
            existing: [ { id: 'id-a', name: 'site-a' } ],
            environment: 'production',
            configFilepath: FILEPATH,
        });

        const results = await createD1Databases({ client, decisions });

        assertEqual('site-b,site-c', created.join(','));
        assertEqual('id-a,new-site-b,new-site-c', results.map(({ databaseId }) => databaseId).join(','));
    });

    it('lists an id change for each database not already recorded, with stand-ins when planning', () => {
        const decisions = [
            { ...database('A', 'site-a', 'id-a'), action: 'verified' },
            { ...database('PLUGIN.database', 'site-b', 'id-b'), action: 'adopted' },
        ];

        const real = listD1DatabaseIdChanges({ decisions, environment: 'production' });
        const planned = listD1DatabaseIdChanges({ decisions, environment: 'production', standInId: '0000' });

        assertEqual(1, real.length);
        assertEqual('environments.production.PLUGIN.database.databaseId', real[0].path.join('.'));
        assertEqual('id-b', real[0].value);
        assertEqual('0000', planned[0].value);
        assertEqual('replace-with-database-id', planned[0].hint);
    });
});

describe('cloudflare/provision/reportDurableObjects()', ({ it }) => {
    it('reports a class present only when this Worker has it', () => {
        const report = reportDurableObjects({
            durableObjects: [
                { owner: 'kixx', className: 'One', config: 'ONE', bindingName: 'ONE' },
                { owner: 'kixx', className: 'Two', config: 'TWO', bindingName: 'TWO' },
                { owner: 'kixx', className: 'Three', config: 'THREE', bindingName: 'THREE' },
            ],
            namespaces: [
                { class: 'One', script: 'my-site' },
                { class: 'Two', script: 'my-site-staging' },
            ],
            workerName: 'my-site',
        });

        assertEqual('present,pending,pending', report.map(({ status }) => status).join(','));
    });
});
