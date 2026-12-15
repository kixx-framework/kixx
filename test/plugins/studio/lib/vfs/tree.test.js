import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';
import { createVirtualFileSystem } from '../../../../../plugins/studio/lib/vfs/file-system.js';
import { checkVfsInvariants } from '../../../../../plugins/studio/lib/vfs/invariants.js';
import { canonicalizePath } from '../../../../../plugins/studio/lib/vfs/paths.js';
import {
    createTarget,
    createTransactionContext,
    isOidReferenced,
    isRootEmpty,
    listFilesAt,
    pruneTombstones,
    setFile,
} from '../../../../../plugins/studio/lib/vfs/tree.js';
import { createSqliteObjectStore } from '../../../../../plugins/studio/lib/git/stores/sqlite-stores.js';
import { createFakeDurableObjectStorage } from '../../../../fakes/durable-object-storage.js';


const textEncoder = new TextEncoder();

function makeSubject() {
    const storage = createFakeDurableObjectStorage();
    const objects = createSqliteObjectStore(storage);
    const vfs = createVirtualFileSystem(storage, { objects, now: () => 1000 });

    // Writes a blob and sets a file through tree.js, as the sync layer will.
    async function setFileWithFlag(path, content, isExecutable) {
        const bytes = textEncoder.encode(content);
        const oid = await objects.write('blob', bytes);
        const target = createTarget('writeFile', canonicalizePath(path));

        storage.transactionSync(() => {
            setFile(createTransactionContext(storage, 2000), target, oid, bytes.length, isExecutable);
        });
        return oid;
    }

    async function assertClean() {
        assertEqual('', (await checkVfsInvariants(storage, { objects })).join('\n'));
    }

    return { storage, objects, vfs, sql: storage.sql, setFileWithFlag, assertClean };
}

function describeFiles(files) {
    return files.map((file) => `${ file.path } ${ file.size } ${ file.isExecutable ? 'x' : '-' }`).join(',');
}


describe('vfs/tree workspace helpers', ({ describe }) => {
    describe('setFile with an executable flag', ({ it }) => {
        it('sets the flag, and writeFile and rename keep it', async () => {
            const { vfs, setFileWithFlag, assertClean } = makeSubject();

            await setFileWithFlag('/run.sh', 'echo\n', true);
            const created = await vfs.stat('/run.sh');
            assertEqual(true, created.isExecutable);

            await vfs.writeFile('/run.sh', 'echo two\n');
            const overwritten = await vfs.stat('/run.sh');
            assertEqual(true, overwritten.isExecutable);
            assertEqual(created.inode, overwritten.inode);

            await vfs.mkdir('/bin');
            await vfs.rename('/run.sh', '/bin/run.sh');
            assertEqual(true, (await vfs.stat('/bin/run.sh')).isExecutable);

            const changes = await vfs.changesSince(0);
            assertEqual('/bin/run.sh true', changes.changed.filter((node) => node.type === 'file').map((node) => `${ node.path } ${ node.isExecutable }`).join(','));

            await assertClean();
        });

        it('clears the flag when false is given, and keeps it when the flag is omitted', async () => {
            const { vfs, setFileWithFlag, assertClean } = makeSubject();

            await setFileWithFlag('/a.sh', 'a\n', true);
            await setFileWithFlag('/a.sh', 'a2\n');
            assertEqual(true, (await vfs.stat('/a.sh')).isExecutable);

            await setFileWithFlag('/a.sh', 'a3\n', false);
            assertEqual(false, (await vfs.stat('/a.sh')).isExecutable);

            await assertClean();
        });

        it('creates a new file as not executable, whether by writeFile or setFile without a flag', async () => {
            const { vfs, setFileWithFlag, assertClean } = makeSubject();

            await vfs.writeFile('/plain.txt', 'p\n');
            await setFileWithFlag('/other.txt', 'o\n');

            assertEqual(false, (await vfs.stat('/plain.txt')).isExecutable);
            assertEqual(false, (await vfs.stat('/other.txt')).isExecutable);
            await assertClean();
        });
    });

    describe('listFilesAt', ({ it }) => {
        async function makeTree() {
            const subject = makeSubject();
            const { vfs, setFileWithFlag } = subject;

            await vfs.mkdir('/a/b/c', { recursive: true });
            await vfs.writeFile('/a.txt', 'top\n');
            await vfs.writeFile('/a/b/one.txt', '1\n');
            await vfs.writeFile('/a/b/c/two.txt', '22\n');
            await setFileWithFlag('/a/run.sh', 'run\n', true);
            await vfs.mkdir('/empty');

            return subject;
        }

        it('lists every file below the root, sorted by UTF-8 bytes', async () => {
            const { sql } = await makeTree();

            assertEqual(
                '/a.txt 4 -,/a/b/c/two.txt 3 -,/a/b/one.txt 2 -,/a/run.sh 4 x',
                describeFiles(listFilesAt(sql, '/')),
            );
        });

        it('lists the files below a directory with their oids', async () => {
            const { sql, vfs } = await makeTree();
            const files = listFilesAt(sql, '/a/b');

            assertEqual('/a/b/c/two.txt 3 -,/a/b/one.txt 2 -', describeFiles(files));
            assertEqual((await vfs.stat('/a/b/one.txt')).oid, files[1].oid);
        });

        it('returns the file itself for a file path', async () => {
            const { sql, vfs } = await makeTree();
            const files = listFilesAt(sql, '/a/run.sh');

            assertEqual('/a/run.sh 4 x', describeFiles(files));
            assertEqual((await vfs.stat('/a/run.sh')).oid, files[0].oid);
        });

        it('returns nothing for a missing path, a path through a file, or an empty directory', async () => {
            const { sql } = await makeTree();

            assertEqual(0, listFilesAt(sql, '/missing').length);
            assertEqual(0, listFilesAt(sql, '/a/missing/x').length);
            assertEqual(0, listFilesAt(sql, '/a.txt/x').length);
            assertEqual(0, listFilesAt(sql, '/empty').length);
        });
    });

    describe('isOidReferenced and isRootEmpty', ({ it }) => {
        it('tracks whether any file references a blob', async () => {
            const { sql, vfs, objects } = makeSubject();
            await vfs.writeFile('/a', 'shared\n');
            await vfs.writeFile('/b', 'shared\n');
            const { oid } = await vfs.stat('/a');
            const unreferenced = await objects.write('blob', textEncoder.encode('loose\n'));

            assertEqual(true, isOidReferenced(sql, oid));
            assertEqual(false, isOidReferenced(sql, unreferenced));

            await vfs.rm('/a');
            assertEqual(true, isOidReferenced(sql, oid));

            await vfs.writeFile('/b', 'changed\n');
            assertEqual(false, isOidReferenced(sql, oid));
        });

        it('reports whether the root has entries', async () => {
            const { sql, vfs } = makeSubject();
            assertEqual(true, isRootEmpty(sql));

            await vfs.mkdir('/d');
            assertEqual(false, isRootEmpty(sql));

            await vfs.rm('/d');
            assertEqual(true, isRootEmpty(sql));
        });
    });

    describe('pruneTombstones', ({ it }) => {
        it('deletes tombstones at or below a rev and keeps later ones', async () => {
            const { storage, sql, vfs, assertClean } = makeSubject();
            await vfs.writeFile('/a', 'a');
            await vfs.writeFile('/b', 'b');
            await vfs.rm('/a');
            const firstRemoval = (await vfs.changesSince(0)).rev;
            await vfs.rename('/b', '/c');

            const deleted = storage.transactionSync(() => pruneTombstones(sql, firstRemoval));

            assertEqual(1, deleted);
            assertEqual(JSON.stringify([ { path: '/b', rev: firstRemoval + 1 } ]), JSON.stringify((await vfs.changesSince(0)).removed));
            assertEqual(0, pruneTombstones(sql, firstRemoval));
            await assertClean();
        });
    });
});
