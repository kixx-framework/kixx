/**
 * Synchronous bodies of the virtual file system's operations over the `vfs_`
 * tables. Not part of the public entry point: the workspace library imports
 * it to compose larger transactions.
 *
 * Every function takes a target from {@link createTarget} and either a bare
 * `sql` handle (reads) or a {@link TransactionContext} (writes, which must
 * run inside `storage.transactionSync`). Nothing here awaits.
 * @module vfs/tree
 */

import { VfsError } from './errors.js';
import { ROOT_INODE } from './schema.js';


/**
 * @typedef {Object} Target
 * @property {string} syscall - The calling method, recorded on errors
 * @property {string} path - The canonical path
 * @property {string[]} segments - The path's names, root first
 * @property {string} [dest] - The destination path, for `rename` errors
 */

/**
 * @typedef {Object} NodeRow
 * @property {number} inode
 * @property {string} type - `'file' | 'directory'`
 * @property {string|null} oid - The git blob oid for files; `null` for
 *   directories
 * @property {number} size
 * @property {number} mtime
 * @property {number} rev
 * @property {number} executable - 1 for a `100755` file, else 0
 */

/**
 * @typedef {Object} TransactionContext
 * @property {{exec: function(string, ...*): Iterable<Object>}} sql - The
 *   storage's `sql`
 * @property {number} now - The transaction's time, in milliseconds since the
 *   epoch
 * @property {function(): number} nextRev - Bumps `vfs_meta.rev` on the first
 *   call and returns the same rev on later calls
 */

const NODE_COLUMNS = 'n.inode, n.type, n.oid, n.size, n.mtime, n.rev, n.executable';

// Every inode in the subtree rooted at ?1, the root included.
const SUBTREE_CTE = 'WITH RECURSIVE sub(inode) AS (SELECT ?1 UNION ALL SELECT d.child FROM vfs_dirents d JOIN sub ON d.parent = sub.inode)';

// The most names a canonical path can hold (4,096 bytes, '/' plus one byte
// per name).
const MAX_DEPTH = 2048;


/**
 * @typedef {Object} ChangedNode
 * @property {string} path - The node's current canonical path
 * @property {string} type - `'file' | 'directory'`
 * @property {string|null} oid - The blob oid of a file; `null` for a
 *   directory
 * @property {number} size
 * @property {number} rev
 * @property {boolean} isExecutable - True for a `100755` file; false for a
 *   directory
 */

/**
 * @typedef {Object} FileEntry
 * @property {string} path - The file's canonical path
 * @property {string} oid - The blob oid
 * @property {number} size
 * @property {boolean} isExecutable
 */

/**
 * @typedef {Object} Changes
 * @property {number} rev - The current rev
 * @property {Array<{path: string, rev: number}>} removed - Tombstones above
 *   the given rev, ordered by rev and then by insertion
 * @property {ChangedNode[]} changed - Nodes created, rewritten or moved
 *   above the given rev, ordered by rev and then by inode
 */

/**
 * Builds a target from a canonical path.
 * @param {string} syscall - The calling method
 * @param {import('./paths.js').CanonicalPath} canonical - The canonical path
 * @param {string} [dest] - The destination path, recorded on `rename` errors
 * @returns {Target}
 */
export function createTarget(syscall, canonical, dest) {
    const target = { syscall, path: canonical.path, segments: canonical.segments };
    if (dest !== undefined) {
        target.dest = dest;
    }
    return target;
}

/**
 * Creates the context for one transaction. Call it inside the transaction
 * callback, so a rev bump rolls back with everything else.
 * @param {import('./file-system.js').SqliteStorage} storage
 * @param {number} now - Milliseconds since the epoch
 * @returns {TransactionContext}
 */
export function createTransactionContext(storage, now) {
    const { sql } = storage;
    let rev = null;

    return {
        sql,
        now,
        nextRev() {
            // Lazy, so a transaction that changes nothing leaves rev alone.
            if (rev === null) {
                rev = sql.exec('UPDATE vfs_meta SET value = value + 1 WHERE key = \'rev\' RETURNING value').one().value;
            }
            return rev;
        },
    };
}

/**
 * Resolves a target's parent directory and the target itself.
 * @param {{exec: Function}} sql
 * @param {Target} target
 * @returns {{parent: NodeRow|null, node: NodeRow|null}} `parent` is `null`
 *   only for the root, whose `node` is the root; otherwise `node` is `null`
 *   when the final name is missing
 * @throws {VfsError} `ENOENT` when a non-final segment is missing, `ENOTDIR`
 *   when one is a file
 */
export function resolveTarget(sql, target) {
    let node = readNode(sql, ROOT_INODE);
    let parent = null;

    for (const name of target.segments) {
        if (node === null) {
            throw createError('ENOENT', target);
        }
        if (node.type !== 'directory') {
            throw createError('ENOTDIR', target);
        }

        parent = node;
        node = lookupEntry(sql, parent.inode, name);
    }

    return { parent, node };
}

/**
 * Resolves a target that must exist.
 * @param {{exec: Function}} sql
 * @param {Target} target
 * @returns {NodeRow}
 * @throws {VfsError} `ENOENT` or `ENOTDIR`
 */
export function resolveExisting(sql, target) {
    const { node } = resolveTarget(sql, target);
    if (node === null) {
        throw createError('ENOENT', target);
    }
    return node;
}

/**
 * Resolves the file a read returns.
 * @param {{exec: Function}} sql
 * @param {Target} target
 * @returns {NodeRow} A file node
 * @throws {VfsError} `ENOENT`, `ENOTDIR` or `EISDIR`
 */
export function resolveFile(sql, target) {
    const node = resolveExisting(sql, target);
    if (node.type !== 'file') {
        throw createError('EISDIR', target);
    }
    return node;
}

/**
 * Lists a directory's entries, sorted by the UTF-8 bytes of their names.
 * @param {{exec: Function}} sql
 * @param {Target} target
 * @returns {Array<{name: string, type: string}>}
 * @throws {VfsError} `ENOENT` or `ENOTDIR`
 */
export function listDirectory(sql, target) {
    const node = resolveExisting(sql, target);
    if (node.type !== 'directory') {
        throw createError('ENOTDIR', target);
    }

    // BINARY collation compares the stored UTF-8 bytes.
    return sql.exec(
        'SELECT d.name, n.type FROM vfs_dirents d JOIN vfs_nodes n ON n.inode = d.child WHERE d.parent = ? ORDER BY d.name',
        node.inode,
    ).toArray().map((row) => ({ name: row.name, type: row.type }));
}

/**
 * Checks that a file can be written at the target and resolves where.
 * `writeFile` calls it before writing the blob, and again in the
 * transaction, because other requests can change the tree in between.
 * @param {{exec: Function}} sql
 * @param {Target} target
 * @returns {{parent: NodeRow, node: NodeRow|null}} The parent directory and
 *   the existing file, or `null` when the file is new
 * @throws {VfsError} `EISDIR` for the root or a directory, `ENOENT` for a
 *   missing parent, `ENOTDIR` for a parent that is a file
 */
export function resolveWritableFile(sql, target) {
    const { parent, node } = resolveTarget(sql, target);

    if (parent === null || node?.type === 'directory') {
        throw createError('EISDIR', target);
    }

    return { parent, node };
}

/**
 * Like {@link resolveWritableFile}, but refuses an existing file unless
 * `isOverwrite` is true. `writeFile` calls it before writing the blob and
 * again in the transaction, so a create-only write cannot replace a file
 * another request created in between.
 * @param {{exec: Function}} sql
 * @param {Target} target
 * @param {boolean} isOverwrite
 * @returns {{parent: NodeRow, node: NodeRow|null}}
 * @throws {VfsError} As {@link resolveWritableFile}, or `EEXIST` for an
 *   existing file when `isOverwrite` is false
 */
export function resolveFileToWrite(sql, target, isOverwrite) {
    const resolved = resolveWritableFile(sql, target);

    if (!isOverwrite && resolved.node !== null) {
        throw createError('EEXIST', target);
    }

    return resolved;
}

/**
 * Sets a file's executable flag. Stamps the node's rev only when the flag
 * changes, so setting the current value uses no rev. The bytes, size and
 * `mtime` stay as they are.
 * @param {TransactionContext} context
 * @param {Target} target
 * @param {boolean} isExecutable
 * @returns {void}
 * @throws {VfsError} `ENOENT`, `ENOTDIR` through a file, `EISDIR` for a
 *   directory or the root
 */
export function setExecutableFlag(context, target, isExecutable) {
    const { sql } = context;
    const node = resolveFile(sql, target);
    const executable = toFlag(isExecutable);

    if (node.executable === executable) {
        return;
    }

    sql.exec('UPDATE vfs_nodes SET rev = ?, executable = ? WHERE inode = ?', context.nextRev(), executable, node.inode);
}

/**
 * Creates or overwrites a file. An overwrite keeps the inode and leaves the
 * parent's `mtime`; a new file updates it.
 *
 * Without `isExecutable`, an overwrite keeps the file's executable flag and
 * a new file is not executable; that is what `writeFile` does. The sync
 * layer passes the flag, from the git mode.
 * @param {TransactionContext} context
 * @param {Target} target
 * @param {string} oid - The blob oid, already written to the object store
 * @param {number} size - The blob size in bytes
 * @param {boolean} [isExecutable] - Sets the flag when given
 * @returns {void}
 * @throws {VfsError} As {@link resolveWritableFile}
 */
export function setFile(context, target, oid, size, isExecutable) {
    const { sql, now } = context;
    const { parent, node } = resolveWritableFile(sql, target);
    const rev = context.nextRev();

    if (node) {
        const executable = isExecutable === undefined ? node.executable : toFlag(isExecutable);
        sql.exec(
            'UPDATE vfs_nodes SET oid = ?, size = ?, mtime = ?, rev = ?, executable = ? WHERE inode = ?',
            oid,
            size,
            now,
            rev,
            executable,
            node.inode,
        );
        return;
    }

    insertNode(context, parent.inode, target.segments.at(-1), { type: 'file', oid, size, executable: toFlag(isExecutable) });
}

/**
 * Creates a directory, and with `recursive` its missing ancestors, in the
 * caller's transaction. An existing directory with `recursive` changes
 * nothing, so no rev is used.
 * @param {TransactionContext} context
 * @param {Target} target
 * @param {boolean} isRecursive
 * @returns {void}
 * @throws {VfsError} Without `recursive`: `EEXIST` when the target exists
 *   (the root included), `ENOENT` for a missing parent, `ENOTDIR` through a
 *   file. With `recursive`: `EEXIST` when the target is a file, `ENOTDIR`
 *   when an ancestor is.
 */
export function makeDirectory(context, target, isRecursive) {
    const { sql } = context;

    if (!isRecursive) {
        const { parent, node } = resolveTarget(sql, target);
        if (node !== null) {
            throw createError('EEXIST', target);
        }
        insertNode(context, parent.inode, target.segments.at(-1), { type: 'directory', oid: null, size: 0 });
        return;
    }

    let node = readNode(sql, ROOT_INODE);
    const { segments } = target;

    for (let i = 0; i < segments.length; i += 1) {
        const isLast = i === segments.length - 1;
        const child = lookupEntry(sql, node.inode, segments[i]);

        if (child === null) {
            const inode = insertNode(context, node.inode, segments[i], { type: 'directory', oid: null, size: 0 });
            node = { inode, type: 'directory' };
        } else if (child.type !== 'directory') {
            throw createError(isLast ? 'EEXIST' : 'ENOTDIR', target);
        } else {
            node = child;
        }
    }
}

/**
 * Removes a file or directory and records one tombstone for its path. With
 * `recursive`, a directory's whole subtree is removed by SQL, binding one
 * value however large the subtree is.
 * @param {TransactionContext} context
 * @param {Target} target
 * @param {boolean} isRecursive
 * @returns {void}
 * @throws {VfsError} `EINVAL` (`'root'`) for the root, `ENOENT`, `ENOTDIR`
 *   through a file, `ENOTEMPTY` for a non-empty directory without
 *   `recursive`
 */
export function removeEntry(context, target, isRecursive) {
    const { sql, now } = context;

    if (target.segments.length === 0) {
        throw createError('EINVAL', target, { reason: 'root' });
    }

    const { parent, node } = resolveTarget(sql, target);
    if (node === null) {
        throw createError('ENOENT', target);
    }
    if (node.type === 'directory' && !isRecursive && hasEntries(sql, node.inode)) {
        throw createError('ENOTEMPTY', target);
    }

    const rev = context.nextRev();

    // Nodes go first: the second walk still sees every dirent it needs.
    sql.exec(`${ SUBTREE_CTE } DELETE FROM vfs_nodes WHERE inode IN (SELECT inode FROM sub)`, node.inode);
    sql.exec(`${ SUBTREE_CTE } DELETE FROM vfs_dirents WHERE parent IN (SELECT inode FROM sub)`, node.inode);
    sql.exec('DELETE FROM vfs_dirents WHERE parent = ? AND name = ?', parent.inode, target.segments.at(-1));

    sql.exec('UPDATE vfs_nodes SET mtime = ? WHERE inode = ?', now, parent.inode);
    recordTombstone(sql, rev, target.path);
}

/**
 * Moves one entry, keeping its inode. A file replaces a file and a
 * directory replaces an empty directory. Stamps the moved node's rev (not
 * its descendants'), touches both parents' `mtime`, and records a tombstone
 * for the source path. Renaming a path to itself changes nothing.
 * @param {TransactionContext} context
 * @param {Target} from - The source, with `dest` set for errors
 * @param {Target} to - The destination
 * @returns {void}
 * @throws {VfsError} With `path` set to the source and `dest` to the
 *   destination: `EINVAL` (`'root'`) when either is the root, `EINVAL`
 *   (`'into-self'`) when the destination is inside the source, `ENOENT` for
 *   a missing source or destination parent, `ENOTDIR` through a file or for
 *   a directory over a file, `EISDIR` for a file over a directory,
 *   `ENOTEMPTY` over a non-empty directory
 */
export function moveEntry(context, from, to) {
    const { sql, now } = context;

    if (from.segments.length === 0 || to.segments.length === 0) {
        throw createError('EINVAL', from, { reason: 'root' });
    }

    const source = resolveTarget(sql, from);
    if (source.node === null) {
        throw createError('ENOENT', from);
    }
    if (from.path === to.path) {
        return;
    }
    // There are no links, so a lexical prefix test is exact.
    if (to.path.startsWith(`${ from.path }/`)) {
        throw createError('EINVAL', from, { reason: 'into-self' });
    }

    // Resolve the destination with the source's error fields, so every
    // rename error reports both paths the same way.
    const destination = resolveTarget(sql, { ...from, segments: to.segments });

    const replaced = destination.node;
    if (replaced !== null) {
        if (source.node.type === 'file' && replaced.type === 'directory') {
            throw createError('EISDIR', from);
        }
        if (source.node.type === 'directory' && replaced.type === 'file') {
            throw createError('ENOTDIR', from);
        }
        if (replaced.type === 'directory' && hasEntries(sql, replaced.inode)) {
            throw createError('ENOTEMPTY', from);
        }
    }

    const rev = context.nextRev();

    // The replaced node is a file or an empty directory: one row each.
    if (replaced !== null) {
        sql.exec('DELETE FROM vfs_dirents WHERE child = ?', replaced.inode);
        sql.exec('DELETE FROM vfs_nodes WHERE inode = ?', replaced.inode);
    }

    sql.exec(
        'UPDATE vfs_dirents SET parent = ?, name = ? WHERE parent = ? AND name = ?',
        destination.parent.inode,
        to.segments.at(-1),
        source.parent.inode,
        from.segments.at(-1),
    );
    sql.exec('UPDATE vfs_nodes SET rev = ? WHERE inode = ?', rev, source.node.inode);
    sql.exec('UPDATE vfs_nodes SET mtime = ? WHERE inode = ? OR inode = ?', now, source.parent.inode, destination.parent.inode);

    recordTombstone(sql, rev, from.path);
}

/**
 * Reports what changed above a rev: the paths that stopped existing and the
 * nodes created, rewritten or moved, with their current paths. A changed
 * directory was created or moved, so every node below it may be at a new
 * path even when its own rev is older.
 *
 * The report is complete only for `since` at or above the last rev passed to
 * {@link pruneTombstones}: older tombstones are gone.
 * @param {{exec: Function}} sql
 * @param {number} since - A rev; a non-negative integer
 * @returns {Changes}
 */
export function listChanges(sql, since) {
    const { value: rev } = sql.exec('SELECT value FROM vfs_meta WHERE key = \'rev\'').one();

    const removed = sql.exec(
        'SELECT path, rev FROM vfs_changes WHERE rev > ? ORDER BY rev, id',
        since,
    ).toArray().map((row) => ({ path: row.path, rev: row.rev }));

    // Walks each changed node's dirents up to the root, prepending names. The
    // depth bound stops the walk on a corrupt cycle: a path of at most 4,096
    // bytes has at most 2,048 names.
    const changed = sql.exec(
        `WITH RECURSIVE up(start, parent, path, depth) AS (
            SELECT d.child, d.parent, '/' || d.name, 1 FROM vfs_dirents d JOIN vfs_nodes n ON n.inode = d.child WHERE n.rev > ?
            UNION ALL
            SELECT up.start, d.parent, '/' || d.name || up.path, up.depth + 1 FROM up JOIN vfs_dirents d ON d.child = up.parent WHERE up.depth < ${ MAX_DEPTH }
        )
        SELECT up.path, n.type, n.oid, n.size, n.rev, n.executable FROM up JOIN vfs_nodes n ON n.inode = up.start WHERE up.parent = ${ ROOT_INODE } ORDER BY n.rev, n.inode`,
        since,
    ).toArray().map((row) => ({
        path: row.path,
        type: row.type,
        oid: row.oid,
        size: row.size,
        rev: row.rev,
        isExecutable: row.executable === 1,
    }));

    return { rev, removed, changed };
}

/**
 * Lists the file at a path, or every file below a directory, with its
 * current path. A missing path, or one through a file, gives nothing.
 * @param {{exec: Function}} sql
 * @param {string} path - A canonical path; `'/'` lists every file
 * @returns {FileEntry[]} Sorted by the UTF-8 bytes of the path
 */
export function listFilesAt(sql, path) {
    const segments = path === '/' ? [] : path.slice(1).split('/');

    let node = readNode(sql, ROOT_INODE);
    for (const name of segments) {
        if (node === null || node.type !== 'directory') {
            return [];
        }
        node = lookupEntry(sql, node.inode, name);
    }

    if (node === null) {
        return [];
    }
    if (node.type === 'file') {
        return [ { path, oid: node.oid, size: node.size, isExecutable: node.executable === 1 } ];
    }

    // Walks down from the directory, appending names. BINARY collation
    // orders the paths by their UTF-8 bytes.
    return sql.exec(
        `WITH RECURSIVE down(inode, path, depth) AS (
            SELECT d.child, ?2 || '/' || d.name, 1 FROM vfs_dirents d WHERE d.parent = ?1
            UNION ALL
            SELECT d.child, down.path || '/' || d.name, down.depth + 1 FROM down JOIN vfs_dirents d ON d.parent = down.inode WHERE down.depth < ${ MAX_DEPTH }
        )
        SELECT down.path, n.oid, n.size, n.executable FROM down JOIN vfs_nodes n ON n.inode = down.inode WHERE n.type = 'file' ORDER BY down.path`,
        node.inode,
        path === '/' ? '' : path,
    ).toArray().map((row) => ({ path: row.path, oid: row.oid, size: row.size, isExecutable: row.executable === 1 }));
}

/**
 * Tests whether any file references a blob. An indexed lookup, so prune can
 * call it per candidate inside its delete transaction.
 * @param {{exec: Function}} sql
 * @param {string} oid
 * @returns {boolean}
 */
export function isOidReferenced(sql, oid) {
    return sql.exec('SELECT 1 AS found FROM vfs_nodes WHERE oid = ? LIMIT 1', oid).toArray().length > 0;
}

/**
 * Tests whether the root directory has no entries.
 * @param {{exec: Function}} sql
 * @returns {boolean}
 */
export function isRootEmpty(sql) {
    return !hasEntries(sql, ROOT_INODE);
}

/**
 * Deletes the tombstones at or below a rev. Afterwards `listChanges` (and
 * `changesSince`) is complete only for revs at or above `rev`. Run it inside
 * the caller's transaction; it does not bump the rev.
 * @param {{exec: Function}} sql
 * @param {number} rev
 * @returns {number} The number of tombstones deleted
 */
export function pruneTombstones(sql, rev) {
    return sql.exec('DELETE FROM vfs_changes WHERE rev <= ? RETURNING id', rev).toArray().length;
}

/**
 * Builds a `VfsError` for a target.
 * @param {string} code
 * @param {Target} target
 * @param {Object} [data]
 * @returns {VfsError}
 */
export function createError(code, target, data) {
    return new VfsError(code, { syscall: target.syscall, path: target.path, dest: target.dest, data });
}


function readNode(sql, inode) {
    const rows = sql.exec(`SELECT ${ NODE_COLUMNS } FROM vfs_nodes n WHERE n.inode = ?`, inode).toArray();
    return rows.length === 0 ? null : rows[0];
}

function hasEntries(sql, inode) {
    return sql.exec('SELECT 1 AS found FROM vfs_dirents WHERE parent = ? LIMIT 1', inode).toArray().length > 0;
}

function recordTombstone(sql, rev, path) {
    sql.exec('INSERT INTO vfs_changes (rev, path) VALUES (?, ?)', rev, path);
}

function toFlag(isExecutable) {
    return isExecutable === true ? 1 : 0;
}

function lookupEntry(sql, parentInode, name) {
    const rows = sql.exec(
        `SELECT ${ NODE_COLUMNS } FROM vfs_dirents d JOIN vfs_nodes n ON n.inode = d.child WHERE d.parent = ? AND d.name = ?`,
        parentInode,
        name,
    ).toArray();
    return rows.length === 0 ? null : rows[0];
}

// Inserts a node and its dirent, stamps the new node with the transaction's
// rev, and touches the parent's mtime but not its rev: a node's rev marks a
// change to that node, so bumping the parent would make changesSince report
// the directory itself whenever a child is added.
function insertNode(context, parentInode, name, fields) {
    const { sql, now } = context;
    const rev = context.nextRev();

    const { inode } = sql.exec(
        'INSERT INTO vfs_nodes (type, oid, size, mtime, rev, executable) VALUES (?, ?, ?, ?, ?, ?) RETURNING inode',
        fields.type,
        fields.oid,
        fields.size,
        now,
        rev,
        fields.executable ?? 0,
    ).one();

    sql.exec('INSERT INTO vfs_dirents (parent, name, child) VALUES (?, ?, ?)', parentInode, name, inode);
    sql.exec('UPDATE vfs_nodes SET mtime = ? WHERE inode = ?', now, parentInode);

    return inode;
}
