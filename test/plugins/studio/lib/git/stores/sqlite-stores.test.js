import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import {
    createSqliteObjectStore,
    createSqliteRefStore,
    pruneSqliteObjects,
    readSqliteObjectInfo,
} from '../../../../../../plugins/studio/lib/git/stores/sqlite-stores.js';
import { toHex } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';
import { hashObject } from '../../../../../../plugins/studio/lib/git/object/object.js';
import { createFakeDurableObjectStorage } from '../../../../../fakes/durable-object-storage.js';
import { objectStoreConformance } from './object-store-conformance.js';
import { refStoreConformance } from './ref-store-conformance.js';


const MIB = 1024 * 1024;
const OID_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HELLO_OID = 'ce013625030ba8dba906f756967f9e9ca394464a';

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

// Deterministic bytes, so a misplaced chunk changes the content.
function makeBytes(length, seed) {
    const bytes = new Uint8Array(length);
    let state = seed ?? 1;
    for (let i = 0; i < length; i += 1) {
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        bytes[i] = state >>> 24;
    }
    return bytes;
}

function countRows(storage, table, oid) {
    return storage.sql.exec(`SELECT count(*) AS n FROM ${ table } WHERE oid = ?`, oid).one().n;
}

function readChunkCount(storage, oid) {
    return storage.sql.exec('SELECT chunk_count FROM git_objects WHERE oid = ?', oid).one().chunk_count;
}

function readSchemaVersion(storage) {
    const rows = storage.sql.exec('SELECT value FROM git_meta WHERE key = \'schema_version\'').toArray();
    return rows.length === 0 ? null : rows[0].value;
}

function listColumns(storage, table) {
    return storage.sql.exec(`SELECT name FROM pragma_table_info('${ table }') ORDER BY cid`).toArray().map((row) => row.name);
}

function listTables(storage) {
    return storage.sql.exec(
        'SELECT name FROM sqlite_master WHERE type = \'table\' AND substr(name, 1, 4) = \'git_\' ORDER BY name',
    ).toArray().map((row) => row.name);
}

// A storage whose driver returns each BLOB column as a view over one reused
// buffer, as a host other than workerd may. Only one-row reads stay intact.
function createSharedViewStorage() {
    const storage = createFakeDurableObjectStorage();
    const shared = new ArrayBuffer(64);

    const toSharedView = (row) => {
        if (!(row.data instanceof ArrayBuffer)) {
            return row;
        }
        const view = new Uint8Array(shared, 0, row.data.byteLength);
        view.set(new Uint8Array(row.data));
        return { ...row, data: view };
    };

    const exec = (...args) => {
        const rows = storage.sql.exec(...args).toArray().map(toSharedView);
        return {
            toArray: () => rows,
            one: () => rows[0],
            [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
    };

    return Object.assign(Object.create(storage), { sql: Object.assign(Object.create(storage.sql), { exec }) });
}

function readTouchedAt(storage, oid) {
    return storage.sql.exec('SELECT touched_at FROM git_objects WHERE oid = ?', oid).one().touched_at;
}

// The phase 3 tables, exactly as that code created them, with one object
// and one ref, and no git_meta.
function createPhase3Storage() {
    const storage = createFakeDurableObjectStorage();
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS git_objects (
        oid TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        size INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL,
        data BLOB NOT NULL
    )`);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS git_object_chunks (
        oid TEXT NOT NULL,
        seq INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (oid, seq)
    )`);
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS git_refs (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL
    ) WITHOUT ROWID`);

    // "hello\n" as a blob, split over two rows as a 4-byte chunk size would.
    storage.sql.exec(
        'INSERT INTO git_objects (oid, type, size, chunk_count, data) VALUES (?, ?, ?, ?, ?)',
        HELLO_OID,
        'blob',
        6,
        2,
        new TextEncoder().encode('hell'),
    );
    storage.sql.exec('INSERT INTO git_object_chunks (oid, seq, data) VALUES (?, ?, ?)', HELLO_OID, 1, new TextEncoder().encode('o\n'));
    storage.sql.exec('INSERT INTO git_refs (name, value) VALUES (?, ?)', 'refs/heads/main', OID_A);

    return storage;
}

// Wraps a storage so every statement starting with `prefix` throws, or only
// the Nth one when `nth` is given.
function makeStatementFailingStorage(storage, prefix, nth) {
    let count = 0;

    return {
        sql: {
            exec(query, ...bindings) {
                if (query.trimStart().startsWith(prefix)) {
                    count += 1;
                    if (nth === undefined || count === nth) {
                        throw new Error('injected statement failure');
                    }
                }
                return storage.sql.exec(query, ...bindings);
            },
        },
        transactionSync(fn) {
            return storage.transactionSync(fn);
        },
    };
}

// Wraps a storage so its Nth insert into git_object_chunks throws once.
function makeFailingStorage(storage, failOnInsert) {
    let inserts = 0;
    let hasFailed = false;

    return {
        sql: {
            exec(query, ...bindings) {
                if (query.startsWith('INSERT INTO git_object_chunks')) {
                    inserts += 1;
                    if (inserts === failOnInsert && !hasFailed) {
                        hasFailed = true;
                        throw new Error('injected chunk insert failure');
                    }
                }
                return storage.sql.exec(query, ...bindings);
            },
        },
        transactionSync(fn) {
            return storage.transactionSync(fn);
        },
    };
}


describe('git/stores/sqlite-stores', ({ describe }) => {
    describe('createSqliteObjectStore', ({ it, describe }) => {
        describe('default chunk size', ({ describe }) => {
            objectStoreConformance(describe, () => createSqliteObjectStore(createFakeDurableObjectStorage()));
        });

        describe('chunkSize 4', ({ describe }) => {
            objectStoreConformance(describe, () => createSqliteObjectStore(createFakeDurableObjectStorage(), { chunkSize: 4 }));
        });

        it('stores the bytes it hashed when the caller changes its buffer during write', async () => {
            // One chunk, then two.
            for (const chunkSize of [ undefined, 4 ]) {
                const store = createSqliteObjectStore(createFakeDurableObjectStorage(), { chunkSize });
                const data = new TextEncoder().encode('hello\n');

                const pending = store.write('blob', data);
                data.fill(0);
                const oid = await pending;
                const object = await store.read(oid);

                assertEqual(HELLO_OID, oid, `chunkSize ${ chunkSize }`);
                assertEqual('hello\n', new TextDecoder().decode(object.data), `chunkSize ${ chunkSize }`);
            }
        });

        it('round-trips an empty blob as one row', async () => {
            const storage = createFakeDurableObjectStorage();
            const store = createSqliteObjectStore(storage, { chunkSize: 4 });

            const oid = await store.write('blob', new Uint8Array(0));
            const object = await store.read(oid);

            assertEqual(0, object.data.length);
            assertEqual(1, readChunkCount(storage, oid));
            assertEqual(0, countRows(storage, 'git_object_chunks', oid));
        });

        it('splits objects at chunk boundaries and reads them back', async () => {
            const storage = createFakeDurableObjectStorage();
            const store = createSqliteObjectStore(storage, { chunkSize: 4 });
            const cases = [
                { length: 4, chunks: 1 },
                { length: 5, chunks: 2 },
                { length: 14, chunks: 4 },
            ];

            for (const { length, chunks } of cases) {
                const data = makeBytes(length, length);
                const oid = await store.write('blob', data);
                const object = await store.read(oid);

                assertEqual(toHex(data), toHex(object.data), `length ${ length }`);
                assertEqual(chunks, readChunkCount(storage, oid), `length ${ length }`);
                assertEqual(chunks - 1, countRows(storage, 'git_object_chunks', oid), `length ${ length }`);
            }
        });

        it('resolves a new array on every read, in one chunk or several', async () => {
            const store = createSqliteObjectStore(createFakeDurableObjectStorage(), { chunkSize: 4 });

            for (const length of [ 3, 14 ]) {
                const data = makeBytes(length, length);
                const oid = await store.write('blob', data);

                const first = (await store.read(oid)).data;
                const second = (await store.read(oid)).data;
                assert(first.buffer !== second.buffer, `length ${ length }: the two reads share a buffer`);

                first.fill(0);
                assertEqual(toHex(data), toHex((await store.read(oid)).data), `length ${ length }`);
            }
        });

        it('copies a one-chunk read when the driver returns a view over shared memory', async () => {
            const store = createSqliteObjectStore(createSharedViewStorage());
            const data = makeBytes(10, 3);
            const oid = await store.write('blob', data);

            const first = (await store.read(oid)).data;
            const second = (await store.read(oid)).data;
            assert(first.buffer !== second.buffer, 'the two reads share a buffer');

            first.fill(0);
            assertEqual(toHex(data), toHex(second));
            assertEqual(toHex(data), toHex((await store.read(oid)).data));
        });

        it('stores a 2.5 MiB object in 3 rows with the default chunk size', async () => {
            const storage = createFakeDurableObjectStorage();
            const store = createSqliteObjectStore(storage);
            const data = makeBytes(2.5 * MIB, 7);

            const oid = await store.write('blob', data);
            const object = await store.read(oid);

            assertEqual(3, readChunkCount(storage, oid));
            assertEqual(2, countRows(storage, 'git_object_chunks', oid));
            assertEqual(toHex(data), toHex(object.data));
        });

        it('reads data written by an earlier store over the same storage', async () => {
            const storage = createFakeDurableObjectStorage();
            const data = makeBytes(9, 3);

            const oid = await createSqliteObjectStore(storage, { chunkSize: 4 }).write('blob', data);
            await createSqliteRefStore(storage).update('refs/heads/main', OID_A, null);

            const objects = createSqliteObjectStore(storage, { chunkSize: 4 });
            const refs = createSqliteRefStore(storage);

            assertEqual(true, await objects.has(oid));
            assertEqual(toHex(data), toHex((await objects.read(oid)).data));
            assertEqual(OID_A, await refs.read('refs/heads/main'));
        });

        it('leaves no rows when a chunk insert fails, and a retry succeeds', async () => {
            const storage = createFakeDurableObjectStorage();
            const store = createSqliteObjectStore(makeFailingStorage(storage, 2), { chunkSize: 4 });
            const data = makeBytes(13, 5);

            const caught = await catchAsyncError(() => store.write('blob', data));
            assert(caught, 'expected the write to reject');
            assertEqual('injected chunk insert failure', caught.message);

            const blobOid = await hashObject('blob', data);
            assertEqual(false, await store.has(blobOid));
            assertEqual(null, await store.read(blobOid));
            assertEqual(0, countRows(storage, 'git_objects', blobOid));
            assertEqual(0, countRows(storage, 'git_object_chunks', blobOid));

            assertEqual(blobOid, await store.write('blob', data));
            assertEqual(toHex(data), toHex((await store.read(blobOid)).data));
            assertEqual(3, countRows(storage, 'git_object_chunks', blobOid));
        });

        it('throws TypeError for non-byte data', async () => {
            const store = createSqliteObjectStore(createFakeDurableObjectStorage());
            const caught = await catchAsyncError(() => store.write('blob', 'text'));

            assertEqual('TypeError', caught.name);
        });

        it('throws TypeError for a bad chunkSize', () => {
            for (const chunkSize of [ 0, -1, 1.5, MIB + 1, '4' ]) {
                const caught = catchError(() => createSqliteObjectStore(createFakeDurableObjectStorage(), { chunkSize }));

                assert(caught, `expected chunkSize ${ chunkSize } to throw`);
                assertEqual('TypeError', caught.name);
            }
        });

        it('throws TypeError for a storage without sql or transactionSync', () => {
            const storage = createFakeDurableObjectStorage();

            assertEqual('TypeError', catchError(() => createSqliteObjectStore({})).name);
            assertEqual('TypeError', catchError(() => createSqliteObjectStore({ sql: storage.sql })).name);
        });

        it('throws ParseError when a chunk row is missing', async () => {
            const storage = createFakeDurableObjectStorage();
            const store = createSqliteObjectStore(storage, { chunkSize: 4 });
            const oid = await store.write('blob', makeBytes(10, 9));

            storage.sql.exec('DELETE FROM git_object_chunks WHERE oid = ? AND seq = 1', oid);
            const caught = await catchAsyncError(() => store.read(oid));

            assert(caught, 'expected the read to reject');
            assertEqual('GitError', caught.name);
            assertEqual('ParseError', caught.code);
            assertEqual('stored-object-corrupt', caught.data.reason);
            assertEqual(oid, caught.data.oid);
        });
    });

    describe('schema versioning', ({ it }) => {
        it('creates schema version 2 on a fresh storage', () => {
            const storage = createFakeDurableObjectStorage();
            createSqliteObjectStore(storage);

            assertEqual(2, readSchemaVersion(storage));
            assertEqual('git_meta,git_object_chunks,git_objects,git_refs', listTables(storage).join(','));
            assertEqual('oid,type,size,chunk_count,data,touched_at', listColumns(storage, 'git_objects').join(','));
        });

        it('creates the schema from the ref store alone, and reopening changes nothing', () => {
            const storage = createFakeDurableObjectStorage();
            createSqliteRefStore(storage);
            createSqliteObjectStore(storage);
            createSqliteRefStore(storage);

            assertEqual(2, readSchemaVersion(storage));
            assertEqual(1, storage.sql.exec('SELECT count(*) AS n FROM git_meta').one().n);
        });

        it('upgrades a phase 3 database in place, keeping its rows', async () => {
            const storage = createPhase3Storage();
            const objects = createSqliteObjectStore(storage, { chunkSize: 4 });
            const refs = createSqliteRefStore(storage);

            assertEqual(2, readSchemaVersion(storage));
            assertEqual(0, readTouchedAt(storage, HELLO_OID));
            assertEqual('hello\n', new TextDecoder().decode((await objects.read(HELLO_OID)).data));
            assertEqual(OID_A, await refs.read('refs/heads/main'));
        });

        it('refuses a newer schema version and changes nothing', () => {
            const storage = createFakeDurableObjectStorage();
            storage.sql.exec('CREATE TABLE git_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID');
            storage.sql.exec('INSERT INTO git_meta (key, value) VALUES (\'schema_version\', 3)');

            for (const open of [ () => createSqliteObjectStore(storage), () => createSqliteRefStore(storage) ]) {
                const caught = catchError(open);

                assert(caught, 'expected the open to throw');
                assertEqual('GitError', caught.name);
                assertEqual('Unsupported', caught.code);
                assertEqual('schema-too-new', caught.data.reason);
                assertEqual(3, caught.data.found);
                assertEqual(2, caught.data.supported);
            }

            assertEqual('git_meta', listTables(storage).join(','));
            assertEqual(3, readSchemaVersion(storage));
        });

        it('rolls back the whole upgrade when migration 2 fails', async () => {
            const storage = createPhase3Storage();
            const failing = makeStatementFailingStorage(storage, 'ALTER TABLE');

            const caught = catchError(() => createSqliteObjectStore(failing));
            assert(caught, 'expected the open to throw');
            assertEqual('injected statement failure', caught.message);

            assertEqual('git_object_chunks,git_objects,git_refs', listTables(storage).join(','));
            assertEqual('oid,type,size,chunk_count,data', listColumns(storage, 'git_objects').join(','));

            const objects = createSqliteObjectStore(storage);
            assertEqual(2, readSchemaVersion(storage));
            assertEqual('hello\n', new TextDecoder().decode((await objects.read(HELLO_OID)).data));
        });
    });

    describe('touch time', ({ it }) => {
        it('sets touched_at on insert and refreshes it on an idempotent write', async () => {
            let time = 1000;
            const storage = createFakeDurableObjectStorage();
            const store = createSqliteObjectStore(storage, { chunkSize: 4, now: () => time });
            const data = makeBytes(10, 4);

            const oid = await store.write('blob', data);
            assertEqual(1000, readTouchedAt(storage, oid));

            time = 5000;
            assertEqual(oid, await store.write('blob', data));

            assertEqual(5000, readTouchedAt(storage, oid));
            assertEqual(1, countRows(storage, 'git_objects', oid));
            assertEqual(2, countRows(storage, 'git_object_chunks', oid));
            assertEqual(toHex(data), toHex((await store.read(oid)).data));
        });

        it('throws TypeError when now is not a function', () => {
            const caught = catchError(() => createSqliteObjectStore(createFakeDurableObjectStorage(), { now: 5 }));

            assertEqual('TypeError', caught.name);
        });
    });

    describe('readSqliteObjectInfo', ({ it }) => {
        it('returns the type and size, or null for a missing object', async () => {
            const storage = createFakeDurableObjectStorage();
            const store = createSqliteObjectStore(storage, { chunkSize: 4 });
            const oid = await store.write('blob', makeBytes(11, 2));

            const info = readSqliteObjectInfo(storage, oid);

            assertEqual('blob', info.type);
            assertEqual(11, info.size);
            assertEqual(null, readSqliteObjectInfo(storage, OID_A));
        });
    });

    describe('pruneSqliteObjects', ({ it }) => {
        // Four blobs: two old (one spanning 3 chunk rows), two recent.
        async function makePrunableStore() {
            let time = 100;
            const storage = createFakeDurableObjectStorage();
            const store = createSqliteObjectStore(storage, { chunkSize: 4, now: () => time });

            const oldDead = await store.write('blob', makeBytes(10, 11));
            const oldLive = await store.write('blob', makeBytes(3, 12));
            time = 300;
            const newDead = await store.write('blob', makeBytes(9, 13));
            const newLive = await store.write('blob', makeBytes(2, 14));

            return { storage, store, oldDead, oldLive, newDead, newLive };
        }

        it('deletes only non-live objects touched before the cutoff, with their chunks', async () => {
            const { storage, store, oldDead, oldLive, newDead, newLive } = await makePrunableStore();
            const live = new Set([ oldLive, newLive ]);
            const asked = [];

            const result = await pruneSqliteObjects(storage, {
                olderThan: 200,
                isLive(oid) {
                    asked.push(oid);
                    return live.has(oid);
                },
            });

            assertEqual(1, result.deletedObjects);
            assertEqual(2, result.deletedChunks);
            assertEqual([ oldDead, oldLive ].sort().join(','), asked.sort().join(','));

            assertEqual(false, await store.has(oldDead));
            assertEqual(null, await store.read(oldDead));
            assertEqual(0, countRows(storage, 'git_object_chunks', oldDead));

            for (const oid of [ oldLive, newDead, newLive ]) {
                assertEqual(true, await store.has(oid));
                assert((await store.read(oid)).data.length > 0);
            }
            assertEqual(2, countRows(storage, 'git_object_chunks', newDead));
        });

        it('keeps an old object whose touch time a rewrite refreshed', async () => {
            const { storage, store, oldDead } = await makePrunableStore();
            await createSqliteObjectStore(storage, { chunkSize: 4, now: () => 400 }).write('blob', makeBytes(10, 11));

            const result = await pruneSqliteObjects(storage, { olderThan: 200, isLive: () => false });

            assertEqual(1, result.deletedObjects);
            assertEqual(true, await store.has(oldDead));
        });

        it('rolls everything back when a delete fails midway', async () => {
            const { storage, store, oldDead, oldLive } = await makePrunableStore();
            const failing = makeStatementFailingStorage(storage, 'DELETE FROM git_objects', 2);

            const caught = await catchAsyncError(() => pruneSqliteObjects(failing, { olderThan: 200, isLive: () => false }));

            assert(caught, 'expected the prune to reject');
            assertEqual('injected statement failure', caught.message);
            assertEqual(4, storage.sql.exec('SELECT count(*) AS n FROM git_objects').one().n);
            assertEqual(2, countRows(storage, 'git_object_chunks', oldDead));
            assertEqual(toHex(makeBytes(10, 11)), toHex((await store.read(oldDead)).data));
            assertEqual(true, await store.has(oldLive));
        });

        it('rolls everything back when isLive throws', async () => {
            const { storage, oldLive } = await makePrunableStore();

            const caught = await catchAsyncError(() => pruneSqliteObjects(storage, {
                olderThan: 200,
                isLive(oid) {
                    if (oid === oldLive) {
                        throw new Error('isLive failed');
                    }
                    return false;
                },
            }));

            assert(caught, 'expected the prune to reject');
            assertEqual(4, storage.sql.exec('SELECT count(*) AS n FROM git_objects').one().n);
            assertEqual(4, storage.sql.exec('SELECT count(*) AS n FROM git_object_chunks').one().n);
        });

        it('throws TypeError for bad options', async () => {
            const storage = createFakeDurableObjectStorage();
            createSqliteObjectStore(storage);

            for (const options of [ undefined, { olderThan: 1 }, { isLive: () => false }, { isLive: () => false, olderThan: NaN } ]) {
                const caught = await catchAsyncError(() => pruneSqliteObjects(storage, options));

                assert(caught, 'expected a TypeError');
                assertEqual('TypeError', caught.name);
            }
        });
    });

    describe('createSqliteRefStore', ({ it, describe }) => {
        refStoreConformance(describe, () => createSqliteRefStore(createFakeDurableObjectStorage()));

        it('throws TypeError when update omits expected', async () => {
            const store = createSqliteRefStore(createFakeDurableObjectStorage());
            const caught = await catchAsyncError(() => store.update('refs/heads/main', 'x'));

            assertEqual('TypeError', caught.name);
        });

        it('throws TypeError for a storage without sql or transactionSync', () => {
            assertEqual('TypeError', catchError(() => createSqliteRefStore(null)).name);
            assertEqual('TypeError', catchError(() => createSqliteRefStore({ sql: createFakeDurableObjectStorage().sql })).name);
        });
    });
});

