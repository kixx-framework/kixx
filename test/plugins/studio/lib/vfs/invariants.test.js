import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { createVirtualFileSystem } from '../../../../../plugins/studio/lib/vfs/file-system.js';
import { checkVfsInvariants } from '../../../../../plugins/studio/lib/vfs/invariants.js';
import { createSqliteObjectStore } from '../../../../../plugins/studio/lib/git/stores/sqlite-stores.js';
import { createFakeDurableObjectStorage } from '../../../../fakes/durable-object-storage.js';


// A tree with known inodes: / (1), /dir (2), /dir/a.txt (3), /b.txt (4).
async function makeTree() {
    const storage = createFakeDurableObjectStorage();
    const objects = createSqliteObjectStore(storage);
    const vfs = createVirtualFileSystem(storage, { objects });

    await vfs.mkdir('/dir');
    await vfs.writeFile('/dir/a.txt', 'a\n');
    await vfs.writeFile('/b.txt', 'b\n');

    return {
        storage,
        objects,
        exec: (query, ...bindings) => storage.sql.exec(query, ...bindings).toArray(),
        check: () => checkVfsInvariants(storage, { objects }),
    };
}

function insertDirectory(exec, inode) {
    exec('INSERT INTO vfs_nodes (inode, type, oid, size, mtime, rev) VALUES (?, \'directory\', NULL, 0, 0, 0)', inode);
}

async function assertReports(pattern, check) {
    const violations = await check();
    const report = violations.join('\n');

    assert(violations.length > 0, `expected a violation matching ${ pattern }`);
    assert(violations.some((violation) => violation.includes(pattern)), `expected "${ pattern }" in:\n${ report }`);
}


describe('vfs/invariants checkVfsInvariants', ({ it }) => {

    it('reports nothing for a clean tree', async () => {
        const { check } = await makeTree();

        assertEqual('', (await check()).join('\n'));
    });

    it('reports nothing for a fresh VFS', async () => {
        const storage = createFakeDurableObjectStorage();
        const objects = createSqliteObjectStore(storage);
        createVirtualFileSystem(storage, { objects });

        assertEqual(0, (await checkVfsInvariants(storage, { objects })).length);
    });

    it('reports missing tables', async () => {
        const storage = createFakeDurableObjectStorage();
        const objects = createSqliteObjectStore(storage);

        await assertReports('table vfs_nodes is missing', () => checkVfsInvariants(storage, { objects }));
    });

    it('reports an orphan node', async () => {
        const { exec, check } = await makeTree();
        insertDirectory(exec, 10);

        await assertReports('node 10 is an orphan', check);
        await assertReports('node 10 is unreachable', check);
    });

    it('reports a dirent to a missing child', async () => {
        const { exec, check } = await makeTree();
        exec('INSERT INTO vfs_dirents (parent, name, child) VALUES (1, \'ghost\', 99)');

        await assertReports('points at missing node 99', check);
    });

    it('reports a dirent whose parent is a file', async () => {
        const { exec, check } = await makeTree();
        insertDirectory(exec, 10);
        exec('INSERT INTO vfs_dirents (parent, name, child) VALUES (4, \'x\', 10)');

        await assertReports('has a file as its parent', check);
    });

    it('reports a dirent whose parent is missing', async () => {
        const { exec, check } = await makeTree();
        insertDirectory(exec, 10);
        exec('INSERT INTO vfs_dirents (parent, name, child) VALUES (50, \'x\', 10)');

        await assertReports('has a missing parent', check);
    });

    it('reports a cycle detached from the root', async () => {
        const { exec, check } = await makeTree();
        insertDirectory(exec, 10);
        insertDirectory(exec, 11);
        exec('INSERT INTO vfs_dirents (parent, name, child) VALUES (10, \'b\', 11)');
        exec('INSERT INTO vfs_dirents (parent, name, child) VALUES (11, \'a\', 10)');

        const violations = await check();
        assert(violations.some((v) => v.includes('node 10 is unreachable')), violations.join('\n'));
        assert(violations.some((v) => v.includes('node 11 is unreachable')), violations.join('\n'));
        assert(!violations.some((v) => v.includes('orphan')), violations.join('\n'));
    });

    it('reports a dirent pointing at the root', async () => {
        const { exec, check } = await makeTree();
        exec('INSERT INTO vfs_dirents (parent, name, child) VALUES (2, \'up\', 1)');

        await assertReports('points at the root inode 1', check);
        await assertReports('node 1 is reached more than once', check);
    });

    it('reports bad names', async () => {
        for (const [ name, reason ] of [ [ '.git', 'git-directory' ], [ 'a/b', 'slash' ], [ '', 'empty-name' ] ]) {
            const { exec, check } = await makeTree();
            exec('UPDATE vfs_dirents SET name = ? WHERE child = 4', name);

            await assertReports(`invalid name (${ reason })`, check);
        }
    });

    it('reports a file with a missing blob', async () => {
        const { exec, check } = await makeTree();
        exec('UPDATE vfs_nodes SET oid = ? WHERE inode = 4', '0123456789abcdef0123456789abcdef01234567');

        await assertReports('blob 0123456789abcdef0123456789abcdef01234567 is missing', check);
    });

    it('reports a size mismatch', async () => {
        const { exec, check } = await makeTree();
        exec('UPDATE vfs_nodes SET size = 3 WHERE inode = 4');

        await assertReports('file node 4 size 3 does not match blob size 2', check);
    });

    it('reports a file whose oid is a tree', async () => {
        const { exec, objects, check } = await makeTree();
        const treeOid = await objects.write('tree', new Uint8Array(0));
        exec('UPDATE vfs_nodes SET oid = ?, size = 0 WHERE inode = 4', treeOid);

        await assertReports('is a tree, not a blob', check);
    });

    it('reports a malformed oid', async () => {
        const { exec, check } = await makeTree();
        exec('UPDATE vfs_nodes SET oid = \'ABC\' WHERE inode = 4');

        await assertReports('file node 4 has an invalid oid', check);
    });

    it('reports a directory with an oid or a size', async () => {
        const { exec, check } = await makeTree();
        exec('UPDATE vfs_nodes SET oid = ?, size = 5 WHERE inode = 2', 'ce013625030ba8dba906f756967f9e9ca394464a');

        await assertReports('directory node 2 has an oid', check);
        await assertReports('directory node 2 has size 5', check);
    });

    it('reports a bad executable value and an executable directory', async () => {
        const { exec, check } = await makeTree();
        exec('UPDATE vfs_nodes SET executable = 2 WHERE type = \'file\'');
        exec('UPDATE vfs_nodes SET executable = 1 WHERE inode = 1');

        await assertReports('has executable 2, expected 0 or 1', check);
        await assertReports('directory node 1 has executable 1, expected 0', check);
    });

    it('reports a node rev above vfs_meta rev', async () => {
        const { exec, check } = await makeTree();
        exec('UPDATE vfs_nodes SET rev = 50 WHERE inode = 3');

        await assertReports('node 3 rev 50 is above vfs_meta rev 3', check);
    });

    it('reports a tombstone rev above vfs_meta rev', async () => {
        const { exec, check } = await makeTree();
        exec('INSERT INTO vfs_changes (rev, path) VALUES (9, \'/gone\')');

        await assertReports('rev 9 is above vfs_meta rev 3', check);
    });

    it('reports a non-canonical or root tombstone path', async () => {
        for (const path of [ '/a/../b', 'relative', '/', '/x/' ]) {
            const { exec, check } = await makeTree();
            exec('INSERT INTO vfs_changes (rev, path) VALUES (1, ?)', path);

            await assertReports('is not a canonical non-root path', check);
        }
    });

    it('reports a wrong schema_version', async () => {
        const { exec, check } = await makeTree();
        exec('UPDATE vfs_meta SET value = 7 WHERE key = \'schema_version\'');

        await assertReports('schema_version is 7, expected 2', check);
    });

    it('reports a bad rev in vfs_meta', async () => {
        const { exec, check } = await makeTree();
        exec('UPDATE vfs_meta SET value = -1 WHERE key = \'rev\'');

        await assertReports('vfs_meta rev is -1', check);
    });

    it('throws TypeError for bad arguments', async () => {
        const storage = createFakeDurableObjectStorage();

        for (const fn of [ () => checkVfsInvariants(null, { objects: {} }), () => checkVfsInvariants(storage, {}) ]) {
            let caught = null;
            try {
                await fn();
            } catch (error) {
                caught = error;
            }
            assertEqual('TypeError', caught?.name);
        }
    });
});
