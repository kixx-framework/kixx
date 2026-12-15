import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import WorkspaceStorage from '../../../../../../plugins/studio/adapters/node/lib/workspace-storage.js';
import { createVirtualFileSystem } from '../../../../../../plugins/studio/lib/vfs/file-system.js';
import { checkVfsInvariants } from '../../../../../../plugins/studio/lib/vfs/invariants.js';
import { createSqliteObjectStore } from '../../../../../../plugins/studio/lib/git/stores/sqlite-stores.js';
import durableObjectStorageConformance from '../../../../../fakes/durable-object-storage-conformance.js';
import { vfsConformance } from '../../../lib/vfs/vfs-conformance.js';


function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function readKeys(storage) {
    return storage.sql.exec('SELECT k FROM t ORDER BY k').toArray().map((row) => row.k).join(',');
}


describe('WorkspaceStorage', ({ before, after, describe }) => {
    let directory;
    let fileCount = 0;
    const opened = [];

    // Each storage is a new file in one temporary directory. Every one is
    // closed before the directory is removed.
    function openStorage() {
        fileCount += 1;
        const storage = new WorkspaceStorage({ path: path.join(directory, `storage-${ fileCount }.sqlite`) });
        opened.push(storage);
        return storage;
    }

    before(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kixx-workspace-storage-'));
    });

    after(() => {
        for (const storage of opened) {
            catchError(() => storage.close());
        }
        fs.rmSync(directory, { recursive: true, force: true });
    });

    durableObjectStorageConformance(describe, () => {
        const storage = openStorage();
        return { storage, close: () => storage.close() };
    });

    describe('constructor', ({ it }) => {
        it('requires a non-empty string path', () => {
            for (const options of [ undefined, {}, { path: '' }, { path: 42 }, { path: null } ]) {
                const caught = catchError(() => new WorkspaceStorage(options));

                assertEqual('TypeError', caught?.name, JSON.stringify(options));
            }
        });

        it('opens an in-memory database at :memory:', () => {
            const storage = new WorkspaceStorage({ path: ':memory:' });

            assertEqual(1, storage.sql.exec('SELECT 1 AS n').one().n);
            storage.close();
        });
    });

    describe('with a file path', ({ it }) => {
        it('reopens with committed rows and without rolled-back ones', () => {
            const filepath = path.join(directory, 'reopen.sqlite');

            const first = new WorkspaceStorage({ path: filepath });
            first.sql.exec('CREATE TABLE t (k TEXT PRIMARY KEY, v BLOB)');
            first.sql.exec('INSERT INTO t (k) VALUES (?)', 'bare');
            first.transactionSync(() => first.sql.exec('INSERT INTO t (k) VALUES (?)', 'committed'));
            catchError(() => first.transactionSync(() => {
                first.sql.exec('INSERT INTO t (k) VALUES (?)', 'rolled-back');
                throw new Error('boom');
            }));
            first.close();

            const second = new WorkspaceStorage({ path: filepath });
            const keys = readKeys(second);
            second.close();

            assertEqual('bare,committed', keys);
        });

        it('rejects statements after close()', () => {
            const storage = openStorage();

            storage.close();

            assert(catchError(() => storage.sql.exec('SELECT 1 AS n')), 'expected exec() to throw after close()');
        });
    });

    // The engine itself, running on the adapter (WFS-4).
    describe('as the engine\'s VFS storage', ({ describe }) => {
        vfsConformance(describe, (options) => {
            const storage = openStorage();
            const objects = createSqliteObjectStore(storage);
            const vfs = createVirtualFileSystem(storage, { ...options, objects });

            return {
                storage,
                objects,
                vfs,
                checkInvariants: () => checkVfsInvariants(storage, { objects }),
            };
        });
    });
});
