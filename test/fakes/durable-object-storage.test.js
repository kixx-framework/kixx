import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import { createFakeDurableObjectStorage } from './durable-object-storage.js';
import durableObjectStorageConformance from './durable-object-storage-conformance.js';


function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function makeStorage(options) {
    const storage = createFakeDurableObjectStorage(options);
    storage.sql.exec('CREATE TABLE t (k TEXT PRIMARY KEY, v BLOB)');
    return storage;
}

function readKeys(storage) {
    return storage.sql.exec('SELECT k FROM t ORDER BY k').toArray().map((row) => row.k).join(',');
}

function countRows(storage) {
    return storage.sql.exec('SELECT count(*) AS n FROM t').one().n;
}


describe('createFakeDurableObjectStorage', ({ describe }) => {
    durableObjectStorageConformance(describe, () => {
        const storage = createFakeDurableObjectStorage();
        return { storage, close: () => storage.close() };
    });

    describe('with the default path', ({ it }) => {
        it('keeps each storage in its own in-memory database', () => {
            const first = makeStorage();
            const second = makeStorage();

            first.sql.exec('INSERT INTO t (k) VALUES (?)', 'a');

            assertEqual(1, countRows(first));
            assertEqual(0, countRows(second));
        });

        it('rejects statements after close()', () => {
            const storage = makeStorage();

            storage.close();

            assert(catchError(() => storage.sql.exec('SELECT 1 AS n')), 'expected exec() to throw after close()');
        });
    });

    describe('with a file path', ({ before, after, it }) => {
        let directory;

        before(() => {
            directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kixx-fake-durable-object-storage-'));
        });

        after(() => {
            fs.rmSync(directory, { recursive: true, force: true });
        });

        it('reopens with committed rows and without rolled-back ones', () => {
            const filepath = path.join(directory, 'storage.sqlite');

            const first = makeStorage({ path: filepath });
            first.sql.exec('INSERT INTO t (k) VALUES (?)', 'bare');
            first.transactionSync(() => first.sql.exec('INSERT INTO t (k) VALUES (?)', 'committed'));
            catchError(() => first.transactionSync(() => {
                first.sql.exec('INSERT INTO t (k) VALUES (?)', 'rolled-back');
                throw new Error('boom');
            }));
            first.close();

            const second = createFakeDurableObjectStorage({ path: filepath });
            const keys = readKeys(second);
            second.close();

            assertEqual('bare,committed', keys);
        });
    });
});
