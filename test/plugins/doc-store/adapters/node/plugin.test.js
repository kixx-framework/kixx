import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { describe, MockTracker } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';

import { register } from '../../../../../plugins/doc-store/adapters/node/plugin.js';
import Logger from '../../../../../kixx/logger/logger.js';


const tempDirs = [];
const engines = [];

async function makeTempDir() {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-dse-plugin-'));
    tempDirs.push(dir);
    return dir;
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function catchRejection(promise) {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    return null;
}

function makeLogger() {
    return new Logger({ name: 'Test', level: 'NONE' });
}


describe('doc-store Node.js adapter plugin', ({ after, it }) => {

    after(async () => {
        for (const engine of engines) {
            engine.close();
        }
        for (const dir of tempDirs) {
            await fsp.rm(dir, { recursive: true, force: true });
        }
    });

    it('registers the engine and the database service, sharing one connection', async () => {
        const directory = await makeTempDir();
        const sqlitePath = path.join(directory, 'document_store.sqlite');
        const registered = new Map();
        const tracker = new MockTracker();
        const resolveFilepath = tracker.fn(() => sqlitePath);

        const context = {
            config: {
                env: { DOCUMENT_STORE: { path: '../data/document_store.sqlite' } },
                resolveFilepath,
            },
            logger: makeLogger(),
            registerService(name, service) {
                registered.set(name, service);
            },
        };

        register(context);

        const engine = registered.get('DocumentStoreEngine');
        const database = registered.get('DocStoreDatabase');
        engines.push(engine);
        engine.setIndexDefinitions([]);

        assertEqual('DocumentStoreEngine,DocStoreDatabase', Array.from(registered.keys()).join(','));
        assertEqual(1, resolveFilepath.mock.callCount());
        assertEqual('../data/document_store.sqlite', resolveFilepath.mock.getCall(0).arguments[0]);

        const handle = database.getDatabase({});
        assertEqual(false, fs.existsSync(sqlitePath), 'register() and getDatabase() open no database');

        await engine.put({ logger: makeLogger() }, { type: 'Note', id: 'n1', title: 'Hello' });
        assertEqual(true, fs.existsSync(sqlitePath), 'the first operation opens the database');

        // The database service reads what the engine wrote: one connection.
        const row = await handle.prepare('SELECT id FROM documents WHERE type = ?').bind('Note').first();
        assertEqual('n1', row.id);
        assertEqual(engine.getConnection(), engine.getConnection());

        await handle.prepare('CREATE TABLE widgets (id TEXT PRIMARY KEY)').run();
        await handle.prepare('INSERT INTO widgets (id) VALUES (?)').bind('w1').run();
        const [ widget ] = engine.getConnection().prepare('SELECT id FROM widgets').all();
        assertEqual('w1', widget.id);

        engine.close();

        const error = await catchRejection(handle.prepare('SELECT 1').all());
        assertEqual('AssertionError', error?.name, 'the engine\'s close() closes the shared connection');
        assertMatches('has been closed', error.message);
    });

    it('throws during registration when the application config path is missing', () => {
        const registered = {};
        const context = {
            config: {
                env: {},
                resolveFilepath(filepath) {
                    return filepath;
                },
            },
            logger: makeLogger(),
            registerService(name, service) {
                registered.name = name;
                registered.service = service;
            },
        };

        const error = catchError(() => register(context));

        assert(error, 'expected registration to throw');
        assertEqual('AssertionError', error.name);
        assertMatches('DOCUMENT_STORE.path', error.message);
    });

    it('throws during registration when resolveFilepath is missing', () => {
        const registered = {};
        const context = {
            config: {
                env: { DOCUMENT_STORE: { path: '../data/document_store.sqlite' } },
            },
            logger: makeLogger(),
            registerService(name, service) {
                registered.name = name;
                registered.service = service;
            },
        };

        const error = catchError(() => register(context));

        assert(error, 'expected registration to throw');
        assertEqual('AssertionError', error.name);
        assertMatches('resolveFilepath', error.message);
    });
});
