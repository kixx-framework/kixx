import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { openVfsSchema, VFS_SCHEMA_VERSION, ROOT_INODE } from '../../../../../plugins/studio/lib/vfs/schema.js';
import { createSqliteObjectStore, createSqliteRefStore } from '../../../../../plugins/studio/lib/git/stores/sqlite-stores.js';
import { createFakeDurableObjectStorage } from '../../../../fakes/durable-object-storage.js';


const VFS_TABLES = [ 'vfs_changes', 'vfs_dirents', 'vfs_meta', 'vfs_nodes' ];

const HELLO_OID = 'ce013625030ba8dba906f756967f9e9ca394464a';

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function listTables(storage, prefix) {
    return storage.sql.exec(
        'SELECT name FROM sqlite_master WHERE type = \'table\' AND substr(name, 1, length(?1)) = ?1 ORDER BY name',
        prefix,
    ).toArray().map((row) => row.name);
}

function readMeta(storage) {
    const meta = {};
    for (const row of storage.sql.exec('SELECT key, value FROM vfs_meta ORDER BY key').toArray()) {
        meta[row.key] = row.value;
    }
    return meta;
}

function readNodes(storage) {
    return storage.sql.exec('SELECT inode, type, oid, size, mtime, rev FROM vfs_nodes ORDER BY inode').toArray();
}

function listColumns(storage, table) {
    return storage.sql.exec(`SELECT name FROM pragma_table_info('${ table }') ORDER BY cid`).toArray().map((row) => row.name);
}

function hasIndex(storage, name) {
    return storage.sql.exec('SELECT 1 AS found FROM sqlite_master WHERE type = \'index\' AND name = ?', name).toArray().length > 0;
}

// A version 1 database built with the phase 4 DDL, holding /dir/a.txt, /b
// and one tombstone.
function createVersion1Storage() {
    const storage = createFakeDurableObjectStorage();
    const statements = [
        'CREATE TABLE vfs_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID',
        `CREATE TABLE vfs_nodes (
            inode INTEGER PRIMARY KEY,
            type TEXT NOT NULL CHECK (type IN ('file', 'directory')),
            oid TEXT,
            size INTEGER NOT NULL,
            mtime INTEGER NOT NULL,
            rev INTEGER NOT NULL
        )`,
        'CREATE INDEX vfs_nodes_rev ON vfs_nodes (rev)',
        `CREATE TABLE vfs_dirents (
            parent INTEGER NOT NULL,
            name TEXT NOT NULL,
            child INTEGER NOT NULL,
            PRIMARY KEY (parent, name)
        ) WITHOUT ROWID`,
        'CREATE UNIQUE INDEX vfs_dirents_child ON vfs_dirents (child)',
        `CREATE TABLE vfs_changes (
            id INTEGER PRIMARY KEY,
            rev INTEGER NOT NULL,
            path TEXT NOT NULL
        )`,
        'CREATE INDEX vfs_changes_rev ON vfs_changes (rev)',
        'INSERT INTO vfs_meta (key, value) VALUES (\'rev\', 4)',
        'INSERT INTO vfs_meta (key, value) VALUES (\'schema_version\', 1)',
        'INSERT INTO vfs_nodes (inode, type, oid, size, mtime, rev) VALUES (1, \'directory\', NULL, 0, 10, 0)',
        'INSERT INTO vfs_nodes (inode, type, oid, size, mtime, rev) VALUES (2, \'directory\', NULL, 0, 11, 1)',
        `INSERT INTO vfs_nodes (inode, type, oid, size, mtime, rev) VALUES (3, 'file', '${ HELLO_OID }', 6, 12, 2)`,
        `INSERT INTO vfs_nodes (inode, type, oid, size, mtime, rev) VALUES (4, 'file', '${ HELLO_OID }', 6, 13, 3)`,
        'INSERT INTO vfs_dirents (parent, name, child) VALUES (1, \'dir\', 2)',
        'INSERT INTO vfs_dirents (parent, name, child) VALUES (2, \'a.txt\', 3)',
        'INSERT INTO vfs_dirents (parent, name, child) VALUES (1, \'b\', 4)',
        'INSERT INTO vfs_changes (rev, path) VALUES (4, \'/gone\')',
    ];

    for (const statement of statements) {
        storage.sql.exec(statement);
    }
    return storage;
}

// Throws on the first statement that starts with `prefix`, inside the
// migration's transaction.
function makeFailingStorage(storage, prefix) {
    return {
        sql: {
            exec(query, ...bindings) {
                if (query.trimStart().startsWith(prefix)) {
                    throw new Error('injected migration failure');
                }
                return storage.sql.exec(query, ...bindings);
            },
        },
        transactionSync(fn) {
            return storage.transactionSync(fn);
        },
    };
}


describe('vfs/schema openVfsSchema', ({ it }) => {

    it('creates the four tables, the seeds and the root on a fresh storage', () => {
        const storage = createFakeDurableObjectStorage();

        openVfsSchema(storage, { now: () => 1234 });

        assertEqual(VFS_TABLES.join(','), listTables(storage, 'vfs_').join(','));
        assertEqual(2, VFS_SCHEMA_VERSION);

        const meta = readMeta(storage);
        assertEqual(2, meta.schema_version);
        assertEqual(0, meta.rev);
        assertEqual(2, Object.keys(meta).length);

        const nodes = readNodes(storage);
        assertEqual(1, nodes.length);
        assertEqual(ROOT_INODE, nodes[0].inode);
        assertEqual('directory', nodes[0].type);
        assertEqual(null, nodes[0].oid);
        assertEqual(0, nodes[0].size);
        assertEqual(1234, nodes[0].mtime);
        assertEqual(0, nodes[0].rev);

        assertEqual(0, storage.sql.exec('SELECT * FROM vfs_dirents').toArray().length);
        assertEqual(0, storage.sql.exec('SELECT * FROM vfs_changes').toArray().length);
    });

    it('reopens without duplicating seeds or losing data', () => {
        const storage = createFakeDurableObjectStorage();
        openVfsSchema(storage, { now: () => 1 });

        storage.sql.exec('UPDATE vfs_meta SET value = 5 WHERE key = \'rev\'');
        storage.sql.exec('INSERT INTO vfs_nodes (inode, type, oid, size, mtime, rev) VALUES (2, \'directory\', NULL, 0, 1, 5)');
        storage.sql.exec('INSERT INTO vfs_dirents (parent, name, child) VALUES (1, \'a\', 2)');

        openVfsSchema(storage, { now: () => 2 });
        openVfsSchema(storage);

        const meta = readMeta(storage);
        assertEqual(2, meta.schema_version);
        assertEqual(5, meta.rev);

        const nodes = readNodes(storage);
        assertEqual(2, nodes.length);
        assertEqual(1, nodes[0].mtime);
        assertEqual(1, storage.sql.exec('SELECT * FROM vfs_dirents').toArray().length);
    });

    it('refuses a newer schema version and changes nothing', () => {
        const storage = createFakeDurableObjectStorage();
        openVfsSchema(storage);
        storage.sql.exec('UPDATE vfs_meta SET value = 3 WHERE key = \'schema_version\'');

        const caught = catchError(() => openVfsSchema(storage));

        assert(caught, 'expected ENOTSUP');
        assertEqual('VfsError', caught.name);
        assertEqual('ENOTSUP', caught.code);
        assertEqual('open', caught.syscall);
        assertEqual('schema-too-new', caught.data.reason);
        assertEqual(3, caught.data.found);
        assertEqual(2, caught.data.supported);

        assertEqual(3, readMeta(storage).schema_version);
        assertEqual(1, readNodes(storage).length);
    });

    it('rolls a failed migration back completely', () => {
        const storage = createFakeDurableObjectStorage();
        const failing = makeFailingStorage(storage, 'CREATE TABLE vfs_changes');

        const caught = catchError(() => openVfsSchema(failing));

        assertEqual('injected migration failure', caught.message);

        const tables = listTables(storage, 'vfs_');
        assert(tables.every((name) => name === 'vfs_meta'), tables.join(','));
        if (tables.length > 0) {
            assertEqual(0, storage.sql.exec('SELECT * FROM vfs_meta WHERE key = \'schema_version\'').toArray().length);
        }

        // A later open over the healthy storage completes the migration.
        openVfsSchema(storage);
        assertEqual(VFS_TABLES.join(','), listTables(storage, 'vfs_').join(','));
    });

    it('upgrades a version 1 database to version 2, keeping its rows', () => {
        const storage = createVersion1Storage();
        const nodesBefore = JSON.stringify(readNodes(storage));

        openVfsSchema(storage, { now: () => 999 });

        assertEqual(2, readMeta(storage).schema_version);
        assertEqual(4, readMeta(storage).rev);
        assertEqual(nodesBefore, JSON.stringify(readNodes(storage)));
        assertEqual('inode,type,oid,size,mtime,rev,executable', listColumns(storage, 'vfs_nodes').join(','));
        assertEqual('0,0,0,0', storage.sql.exec('SELECT executable FROM vfs_nodes ORDER BY inode').toArray().map((row) => row.executable).join(','));
        assert(hasIndex(storage, 'vfs_nodes_oid'), 'expected the oid index');
        assertEqual(3, storage.sql.exec('SELECT count(*) AS n FROM vfs_dirents').one().n);
        assertEqual('/gone', storage.sql.exec('SELECT path FROM vfs_changes').one().path);
    });

    it('rolls a failed migration 2 back, leaving version 1 intact', () => {
        const storage = createVersion1Storage();
        const failing = makeFailingStorage(storage, 'CREATE INDEX vfs_nodes_oid');

        const caught = catchError(() => openVfsSchema(failing));

        assertEqual('injected migration failure', caught.message);
        assertEqual(1, readMeta(storage).schema_version);
        assertEqual('inode,type,oid,size,mtime,rev', listColumns(storage, 'vfs_nodes').join(','));
        assertEqual(false, hasIndex(storage, 'vfs_nodes_oid'));

        openVfsSchema(storage);
        assertEqual(2, readMeta(storage).schema_version);
    });

    it('enforces the type CHECK and the one-name-per-node UNIQUE index', () => {
        const storage = createFakeDurableObjectStorage();
        openVfsSchema(storage);

        const badType = catchError(() => storage.sql.exec(
            'INSERT INTO vfs_nodes (inode, type, oid, size, mtime, rev) VALUES (2, \'link\', NULL, 0, 0, 0)',
        ));
        assert(badType, 'expected a CHECK violation');
        assert(/CHECK/i.test(badType.message), badType.message);

        storage.sql.exec('INSERT INTO vfs_nodes (inode, type, oid, size, mtime, rev) VALUES (2, \'directory\', NULL, 0, 0, 0)');
        storage.sql.exec('INSERT INTO vfs_dirents (parent, name, child) VALUES (1, \'a\', 2)');

        const hardlink = catchError(() => storage.sql.exec('INSERT INTO vfs_dirents (parent, name, child) VALUES (1, \'b\', 2)'));
        assert(hardlink, 'expected a UNIQUE violation');
        assert(/UNIQUE/i.test(hardlink.message), hardlink.message);

        const duplicateName = catchError(() => storage.sql.exec('INSERT INTO vfs_dirents (parent, name, child) VALUES (1, \'a\', 3)'));
        assert(duplicateName, 'expected a PRIMARY KEY violation');
    });

    it('coexists with the git SQLite stores on one storage', async () => {
        const storage = createFakeDurableObjectStorage();

        const objects = createSqliteObjectStore(storage);
        openVfsSchema(storage);
        const refs = createSqliteRefStore(storage);
        openVfsSchema(storage);

        const oid = await objects.write('blob', new TextEncoder().encode('hello\n'));
        assertEqual('ce013625030ba8dba906f756967f9e9ca394464a', oid);
        assertEqual(true, await refs.update('refs/heads/main', oid, null));

        assertEqual('git_meta,git_object_chunks,git_objects,git_refs', listTables(storage, 'git_').join(','));
        assertEqual(VFS_TABLES.join(','), listTables(storage, 'vfs_').join(','));
        assertEqual(2, readMeta(storage).schema_version);
    });
});
