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


async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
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

    // Cloudflare's documented alarm rules. How an alarm fires is tested in
    // durable-object.test.js.
    describe('alarms', ({ it }) => {
        it('has no alarm until one is set, and leaves no table behind', async () => {
            const storage = createFakeDurableObjectStorage();

            await storage.deleteAlarm();

            assertEqual(null, await storage.getAlarm());
            assertEqual(0, storage.sql.exec('SELECT count(*) AS n FROM sqlite_master').one().n);
        });

        it('returns a promise from each method', async () => {
            const storage = createFakeDurableObjectStorage();
            const promises = [ storage.setAlarm(1), storage.getAlarm(), storage.deleteAlarm() ];

            for (const promise of promises) {
                assert(promise instanceof Promise, 'expected a Promise');
            }

            assertEqual(undefined, await promises[0]);
        });

        it('takes a number of milliseconds or a Date, and gives milliseconds', async () => {
            const storage = createFakeDurableObjectStorage();
            const time = Date.UTC(2026, 11, 31, 12);

            await storage.setAlarm(time);
            assertEqual(time, await storage.getAlarm());

            await storage.setAlarm(new Date(time + 1));
            assertEqual(time + 1, await storage.getAlarm());
        });

        it('rejects any other time, and keeps the alarm that is set', async () => {
            const storage = createFakeDurableObjectStorage();
            await storage.setAlarm(1000);

            const values = [ undefined, null, '2000', NaN, Infinity, new Date(NaN), {}, true ];

            for (const value of values) {
                const caught = await catchAsyncError(() => storage.setAlarm(value));

                assertEqual('TypeError', caught?.name, `for ${ String(value) }`);
            }

            assertEqual(1000, await storage.getAlarm());
        });

        it('holds one alarm: a later setAlarm() replaces it, sooner or not', async () => {
            const storage = createFakeDurableObjectStorage();

            await storage.setAlarm(2000);
            await storage.setAlarm(3000);
            assertEqual(3000, await storage.getAlarm());

            await storage.setAlarm(1000);
            assertEqual(1000, await storage.getAlarm());
        });

        it('unsets the alarm with deleteAlarm()', async () => {
            const storage = createFakeDurableObjectStorage();

            await storage.setAlarm(1000);
            await storage.deleteAlarm();

            assertEqual(null, await storage.getAlarm());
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

        it('reopens with the alarm that was set', async () => {
            const filepath = path.join(directory, 'alarm.sqlite');

            const first = createFakeDurableObjectStorage({ path: filepath });
            await first.setAlarm(1234);
            first.close();

            const second = createFakeDurableObjectStorage({ path: filepath });
            const time = await second.getAlarm();
            second.close();

            assertEqual(1234, time);
        });
    });
});
