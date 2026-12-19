import { describe, MockTracker } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { createVirtualFileSystem } from '../../../../../plugins/studio/lib/vfs/file-system.js';
import { checkVfsInvariants } from '../../../../../plugins/studio/lib/vfs/invariants.js';
import { createMemoryObjectStore } from '../../../../../plugins/studio/lib/git/stores/memory-stores.js';
import { createSqliteObjectStore } from '../../../../../plugins/studio/lib/git/stores/sqlite-stores.js';
import { createFakeDurableObjectStorage } from '../../../../fakes/durable-object-storage.js';
import { vfsConformance } from './vfs-conformance.js';


const HELLO_BLOB_OID = 'ce013625030ba8dba906f756967f9e9ca394464a';

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function makeSubject(options) {
    const storage = createFakeDurableObjectStorage();
    const objects = createSqliteObjectStore(storage);
    const vfs = createVirtualFileSystem(storage, { ...options, objects });

    return {
        storage,
        objects,
        vfs,
        checkInvariants: () => checkVfsInvariants(storage, { objects }),
    };
}

function countRows(storage, table) {
    return storage.sql.exec(`SELECT count(*) AS n FROM ${ table }`).one().n;
}

function readRev(storage) {
    return storage.sql.exec('SELECT value FROM vfs_meta WHERE key = \'rev\'').one().value;
}

function countNodes(storage) {
    return storage.sql.exec('SELECT count(*) AS n FROM vfs_nodes').one().n;
}

// Throws once on the first statement containing `fragment`.
function makeFailingStorage(storage, fragment) {
    let hasFailed = false;

    return {
        sql: {
            exec(query, ...bindings) {
                if (!hasFailed && query.includes(fragment)) {
                    hasFailed = true;
                    throw new Error('injected statement failure');
                }
                return storage.sql.exec(query, ...bindings);
            },
        },
        transactionSync(fn) {
            return storage.transactionSync(fn);
        },
    };
}


describe('vfs/file-system createVirtualFileSystem', ({ describe }) => {

    describe('over the fake with the SQLite object store', ({ describe }) => {
        vfsConformance(describe, makeSubject);
    });

    describe('over the fake with the memory object store', ({ describe }) => {
        vfsConformance(describe, (options) => {
            const storage = createFakeDurableObjectStorage();
            const objects = createMemoryObjectStore();
            const vfs = createVirtualFileSystem(storage, { ...options, objects });

            return { objects, vfs, checkInvariants: () => checkVfsInvariants(storage, { objects }) };
        });
    });

    describe('Node-only behavior', ({ it }) => {

        it('sets mtime from the injected clock on a new file and its parent', async () => {
            const storage = createFakeDurableObjectStorage();
            const objects = createMemoryObjectStore();
            let time = 1000;
            const vfs = createVirtualFileSystem(storage, { objects, now: () => time });

            assertEqual(1000, (await vfs.stat('/')).mtime);

            time = 2000;
            await vfs.mkdir('/dir');
            time = 3000;
            await vfs.writeFile('/dir/a.txt', 'a');

            assertEqual(2000, (await vfs.stat('/')).mtime);
            assertEqual(3000, (await vfs.stat('/dir')).mtime);
            assertEqual(3000, (await vfs.stat('/dir/a.txt')).mtime);

            // An overwrite changes the file's mtime, not the parent's.
            time = 4000;
            await vfs.writeFile('/dir/a.txt', 'b');
            assertEqual(4000, (await vfs.stat('/dir/a.txt')).mtime);
            assertEqual(3000, (await vfs.stat('/dir')).mtime);
        });

        it('leaves an orphan blob and no metadata when the dirent INSERT throws', async () => {
            const storage = createFakeDurableObjectStorage();
            const objects = createSqliteObjectStore(storage);
            const failing = makeFailingStorage(storage, 'INSERT INTO vfs_dirents');
            const vfs = createVirtualFileSystem(failing, { objects });

            const caught = await catchAsyncError(() => vfs.writeFile('/hello.txt', 'hello\n'));

            assertEqual('injected statement failure', caught?.message);
            assertEqual(1, countNodes(storage));
            assertEqual(0, readRev(storage));
            assertEqual(true, await objects.has(HELLO_BLOB_OID));
            assertEqual('', (await checkVfsInvariants(storage, { objects })).join('\n'));

            // The storage recovers: the next write succeeds.
            await vfs.writeFile('/hello.txt', 'hello\n');
            assertEqual(1, (await vfs.stat('/hello.txt')).rev);
        });

        it('changes no metadata when objects.write rejects', async () => {
            const storage = createFakeDurableObjectStorage();
            const objects = {
                async read() {
                    return null;
                },
                async write() {
                    throw new Error('injected object failure');
                },
            };
            const vfs = createVirtualFileSystem(storage, { objects });

            const caught = await catchAsyncError(() => vfs.writeFile('/a.txt', 'a'));

            assertEqual('injected object failure', caught?.message);
            assertEqual(1, countNodes(storage));
            assertEqual(0, readRev(storage));
        });

        it('writes no blob when the pre-check fails', async () => {
            const tracker = new MockTracker();
            const storage = createFakeDurableObjectStorage();
            const objects = createMemoryObjectStore();
            tracker.method(objects, 'write', objects.write);
            const vfs = createVirtualFileSystem(storage, { objects });

            await vfs.mkdir('/dir');
            const errors = [
                await catchAsyncError(() => vfs.writeFile('/missing/a.txt', 'a')),
                await catchAsyncError(() => vfs.writeFile('/dir', 'a')),
                await catchAsyncError(() => vfs.writeFile('/', 'a')),
            ];

            assertEqual('ENOENT,EISDIR,EISDIR', errors.map((error) => error?.code).join(','));
            assertEqual(0, objects.write.mock.callCount());
            tracker.reset();
        });

        it('re-resolves after the blob write and rejects when the parent vanished', async () => {
            const storage = createFakeDurableObjectStorage();
            const memory = createMemoryObjectStore();
            const objects = {
                read: memory.read,
                async write(type, data) {
                    // Another request removes /dir while the blob is written.
                    storage.sql.exec('DELETE FROM vfs_dirents WHERE parent = 1 AND name = \'dir\'');
                    storage.sql.exec('DELETE FROM vfs_nodes WHERE inode = 2');
                    return await memory.write(type, data);
                },
            };
            const vfs = createVirtualFileSystem(storage, { objects });
            await vfs.mkdir('/dir');

            const caught = await catchAsyncError(() => vfs.writeFile('/dir/a.txt', 'a'));

            assertEqual('VfsError', caught?.name);
            assertEqual('ENOENT', caught.code);
            assertEqual('/dir/a.txt', caught.path);
            assertEqual(1, countNodes(storage));
            assertEqual(1, readRev(storage));
            assertEqual('', (await checkVfsInvariants(storage, { objects: memory })).join('\n'));
        });

        it('rejects a create-only write with EEXIST when the file appears during the blob write', async () => {
            const storage = createFakeDurableObjectStorage();
            const memory = createMemoryObjectStore();
            let vfs = null;
            let isRacing = true;
            const objects = {
                read: memory.read,
                async write(type, data) {
                    // Another request creates the file while the blob is
                    // written.
                    if (isRacing) {
                        isRacing = false;
                        await vfs.writeFile('/a.txt', 'other\n');
                    }
                    return await memory.write(type, data);
                },
            };
            vfs = createVirtualFileSystem(storage, { objects });

            const caught = await catchAsyncError(() => vfs.writeFile('/a.txt', 'mine\n', { overwrite: false }));

            assertEqual('VfsError', caught?.name);
            assertEqual('EEXIST', caught.code);
            assertEqual('/a.txt', caught.path);
            assertEqual('writeFile', caught.syscall);
            assertEqual('other\n', await vfs.readFile('/a.txt', { encoding: 'utf8' }));
            assertEqual(1, readRev(storage));
            assertEqual('', (await checkVfsInvariants(storage, { objects: memory })).join('\n'));
        });

        it('writes no blob when a create-only write finds the file', async () => {
            const tracker = new MockTracker();
            const storage = createFakeDurableObjectStorage();
            const objects = createMemoryObjectStore();
            const vfs = createVirtualFileSystem(storage, { objects });
            await vfs.writeFile('/a.txt', 'a');
            tracker.method(objects, 'write', objects.write);

            const caught = await catchAsyncError(() => vfs.writeFile('/a.txt', 'b', { overwrite: false }));

            assertEqual('EEXIST', caught?.code);
            assertEqual(0, objects.write.mock.callCount());
            tracker.reset();
        });

        it('reports EIO for a missing blob and for a non-blob oid', async () => {
            const { storage, objects, vfs } = makeSubject();
            await vfs.writeFile('/a.txt', 'a');
            await vfs.writeFile('/b.txt', 'b');

            storage.sql.exec('UPDATE vfs_nodes SET oid = ? WHERE inode = 2', '0123456789abcdef0123456789abcdef01234567');
            const treeOid = await objects.write('tree', new Uint8Array(0));
            storage.sql.exec('UPDATE vfs_nodes SET oid = ? WHERE inode = 3', treeOid);

            const missing = await catchAsyncError(() => vfs.readFile('/a.txt'));
            assertEqual('EIO', missing?.code);
            assertEqual('missing-blob', missing.data.reason);
            assertEqual('readFile', missing.syscall);

            const notBlob = await catchAsyncError(() => vfs.readFile('/b.txt'));
            assertEqual('EIO', notBlob?.code);
            assertEqual('not-a-blob', notBlob.data.reason);
        });

        it('shares state between instances over one storage', async () => {
            const { storage, objects, vfs } = makeSubject();
            await vfs.writeFile('/a.txt', 'a');

            const other = createVirtualFileSystem(storage, { objects });
            assertEqual('a', await other.readFile('/a.txt', { encoding: 'utf8' }));
            await other.mkdir('/d');
            assertEqual(2, (await vfs.stat('/d')).rev);
        });

        it('sets mtime on the parents of rm and rename, not on the moved node', async () => {
            const storage = createFakeDurableObjectStorage();
            const objects = createMemoryObjectStore();
            let time = 1000;
            const vfs = createVirtualFileSystem(storage, { objects, now: () => time });

            await vfs.mkdir('/x');
            await vfs.mkdir('/y');
            await vfs.writeFile('/x/a', 'a');
            await vfs.writeFile('/x/b', 'b');

            time = 2000;
            await vfs.rename('/x/a', '/y/a');
            assertEqual(2000, (await vfs.stat('/x')).mtime);
            assertEqual(2000, (await vfs.stat('/y')).mtime);
            assertEqual(1000, (await vfs.stat('/y/a')).mtime);

            time = 3000;
            await vfs.rm('/x/b');
            assertEqual(3000, (await vfs.stat('/x')).mtime);
            assertEqual(2000, (await vfs.stat('/y')).mtime);
        });

        it('removes a subtree of more than 250 nodes with rm -r', async () => {
            const { storage, vfs, checkInvariants } = makeSubject();

            await vfs.writeFile('/keep', 'k');
            for (let i = 0; i < 10; i += 1) {
                await vfs.mkdir(`/tree/d${ i }/sub`, { recursive: true });
                for (let j = 0; j < 25; j += 1) {
                    await vfs.writeFile(`/tree/d${ i }/${ j % 2 === 0 ? 'sub/' : '' }f${ j }`, `${ i }-${ j }`);
                }
            }
            // 1 tree + 10 dirs + 10 subs + 250 files, plus the root and /keep.
            assertEqual(273, countNodes(storage));

            await vfs.rm('/tree', { recursive: true });

            assertEqual(2, countNodes(storage));
            assertEqual(1, countRows(storage, 'vfs_dirents'));
            assertEqual(1, countRows(storage, 'vfs_changes'));
            assertEqual('keep', (await vfs.readdir('/')).join(','));
            assertEqual('', (await checkInvariants()).join('\n'));
        }, { timeout: 8000 });

        it('leaves the subtree and rev intact when the dirent DELETE of rm -r throws', async () => {
            const { storage, objects, vfs } = makeSubject();
            await vfs.mkdir('/d/e', { recursive: true });
            await vfs.writeFile('/d/e/a', 'a');
            const rev = readRev(storage);
            const failing = createVirtualFileSystem(makeFailingStorage(storage, 'DELETE FROM vfs_dirents WHERE parent IN'), { objects });

            const caught = await catchAsyncError(() => failing.rm('/d', { recursive: true }));

            assertEqual('injected statement failure', caught?.message);
            assertEqual(rev, readRev(storage));
            assertEqual(4, countNodes(storage));
            assertEqual(0, countRows(storage, 'vfs_changes'));
            assertEqual('a', await vfs.readFile('/d/e/a', { encoding: 'utf8' }));
            assertEqual('', (await checkVfsInvariants(storage, { objects })).join('\n'));
        });

        it('leaves both paths as they were when the rename dirent UPDATE throws', async () => {
            const { storage, objects, vfs } = makeSubject();
            await vfs.writeFile('/a', 'a');
            await vfs.writeFile('/b', 'b');
            const rev = readRev(storage);
            const failing = createVirtualFileSystem(makeFailingStorage(storage, 'UPDATE vfs_dirents SET parent'), { objects });

            const caught = await catchAsyncError(() => failing.rename('/a', '/b'));

            assertEqual('injected statement failure', caught?.message);
            assertEqual(rev, readRev(storage));
            assertEqual('a', await vfs.readFile('/a', { encoding: 'utf8' }));
            assertEqual('b', await vfs.readFile('/b', { encoding: 'utf8' }));
            assertEqual(0, countRows(storage, 'vfs_changes'));
            assertEqual('', (await checkVfsInvariants(storage, { objects })).join('\n'));
        });

        it('writes no blobs and deletes none on rm and rename', async () => {
            const tracker = new MockTracker();
            const { storage, objects, vfs } = makeSubject();
            await vfs.mkdir('/d');
            await vfs.writeFile('/d/a', 'a');
            await vfs.writeFile('/b', 'b');
            await vfs.writeFile('/c', 'c');
            const oids = [ '/d/a', '/b', '/c' ];
            for (let i = 0; i < oids.length; i += 1) {
                oids[i] = (await vfs.stat(oids[i])).oid;
            }
            const objectRows = countRows(storage, 'git_objects');
            tracker.method(objects, 'write', objects.write);

            await vfs.rename('/b', '/c');
            await vfs.rename('/d', '/e');
            await vfs.rm('/e', { recursive: true });
            await vfs.rm('/c');

            assertEqual(0, objects.write.mock.callCount());
            assertEqual(objectRows, countRows(storage, 'git_objects'));
            for (const oid of oids) {
                assertEqual(true, await objects.has(oid), oid);
            }
            tracker.reset();
        });

        it('throws TypeError for bad construction arguments', () => {
            const objects = createMemoryObjectStore();
            const cases = [
                () => createVirtualFileSystem(null, { objects }),
                () => createVirtualFileSystem({ sql: {} }, { objects }),
                () => createVirtualFileSystem({ sql: { exec() {} } }, { objects }),
                () => createVirtualFileSystem(createFakeDurableObjectStorage()),
                () => createVirtualFileSystem(createFakeDurableObjectStorage(), { objects: {} }),
                () => createVirtualFileSystem(createFakeDurableObjectStorage(), { objects, maxFileSize: 0 }),
                () => createVirtualFileSystem(createFakeDurableObjectStorage(), { objects, maxFileSize: 1.5 }),
                () => createVirtualFileSystem(createFakeDurableObjectStorage(), { objects, maxFileSize: '16' }),
                () => createVirtualFileSystem(createFakeDurableObjectStorage(), { objects, now: 5 }),
            ];

            for (const fn of cases) {
                const caught = catchError(fn);
                assertEqual('TypeError', caught?.name);
            }
        });

        it('rejects with TypeError for bad data, paths and options', async () => {
            const { vfs } = makeSubject();
            const cases = [
                () => vfs.writeFile('/a', 5),
                () => vfs.writeFile('/a', null),
                () => vfs.writeFile('/a', new ArrayBuffer(1)),
                () => vfs.writeFile('/a', [ 1 ]),
                () => vfs.stat(undefined),
                () => vfs.readFile('/a', { encoding: 'latin1' }),
                () => vfs.writeFile('/a', 'x', { overwrite: 'no' }),
                () => vfs.writeFile('/a', 'x', { overwrite: null }),
                () => vfs.setExecutable('/a', 'true'),
                () => vfs.setExecutable('/a'),
                () => vfs.setExecutable(5, true),
            ];

            for (const fn of cases) {
                const caught = await catchAsyncError(fn);
                assertEqual('TypeError', caught?.name);
            }
        });

        it('opens the schema and refuses a newer database', () => {
            const storage = createFakeDurableObjectStorage();
            const objects = createMemoryObjectStore();
            createVirtualFileSystem(storage, { objects });
            storage.sql.exec('UPDATE vfs_meta SET value = 99 WHERE key = \'schema_version\'');

            const caught = catchError(() => createVirtualFileSystem(storage, { objects }));

            assert(caught, 'expected ENOTSUP');
            assertEqual('ENOTSUP', caught.code);
            assertEqual('schema-too-new', caught.data.reason);
        });
    });
});
