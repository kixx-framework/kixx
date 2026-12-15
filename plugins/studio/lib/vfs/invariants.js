/**
 * Consistency checks over the `vfs_` tables, for tests and diagnostics.
 * @module vfs/invariants
 */

import { canonicalizePath, validateName } from './paths.js';
import { ROOT_INODE, VFS_SCHEMA_VERSION } from './schema.js';


const OID_PATTERN = /^[0-9a-f]{40}$/;
const VFS_TABLES = [ 'vfs_changes', 'vfs_dirents', 'vfs_meta', 'vfs_nodes' ];


/**
 * Checks the `vfs_` tables and the blobs they reference:
 *
 * - `vfs_meta` holds the current schema version and an integer `rev >= 0`.
 * - The root (inode 1) exists, is a directory, and is no entry's child.
 * - Every other node is exactly one entry's child; every entry's parent is
 *   a directory and its child exists.
 * - Every node is reachable from the root exactly once (no cycles or
 *   orphans).
 * - Every entry name passes `validateName`.
 * - A file has a 40-hex `oid` naming a stored blob of exactly `size` bytes,
 *   and `executable` 0 or 1; a directory has no `oid`, size 0 and
 *   `executable` 0.
 * - No node or tombstone `rev` is above `vfs_meta.rev`, and every tombstone
 *   path is canonical and not the root.
 *
 * All SQL runs before the first await, so the checks see one state.
 * @param {import('./file-system.js').SqliteStorage} storage - The Durable
 *   Object's `ctx.storage`
 * @param {Object} options
 * @param {import('../git/stores/store-types.js').ObjectStore} options.objects -
 *   The store holding the file blobs
 * @returns {Promise<string[]>} One description per violation; empty when the
 *   tables are sound
 * @throws {TypeError} When `storage` or `objects` is invalid. A violation is
 *   reported, never thrown.
 */
export async function checkVfsInvariants(storage, options) {
    const { objects } = options ?? {};

    if (typeof storage?.sql?.exec !== 'function') {
        throw new TypeError('storage must provide sql.exec()');
    }
    if (typeof objects?.read !== 'function') {
        throw new TypeError('options.objects must be an ObjectStore');
    }

    const { sql } = storage;
    const violations = [];

    const tables = sql.exec(
        'SELECT name FROM sqlite_master WHERE type = \'table\' AND substr(name, 1, 4) = \'vfs_\'',
    ).toArray().map((row) => row.name);

    const missingTables = VFS_TABLES.filter((name) => !tables.includes(name));
    if (missingTables.length > 0) {
        return missingTables.map((name) => `table ${ name } is missing`);
    }

    const rev = checkMeta(sql, violations);
    const nodes = readNodes(sql);

    checkRoot(sql, nodes, violations);
    checkDirents(sql, nodes, violations);
    checkReachability(sql, nodes, violations);
    checkTombstones(sql, rev, violations);

    const files = checkNodeFields(nodes, rev, violations);

    // Every SQL statement has run; the blob reads come last.
    await checkBlobs(objects, files, violations);

    return violations;
}


function checkMeta(sql, violations) {
    const meta = new Map();
    for (const row of sql.exec('SELECT key, value FROM vfs_meta').toArray()) {
        meta.set(row.key, row.value);
    }

    if (meta.get('schema_version') !== VFS_SCHEMA_VERSION) {
        violations.push(`vfs_meta schema_version is ${ meta.get('schema_version') }, expected ${ VFS_SCHEMA_VERSION }`);
    }

    const rev = meta.get('rev');
    if (!Number.isInteger(rev) || rev < 0) {
        violations.push(`vfs_meta rev is ${ rev }, expected a non-negative integer`);
        return null;
    }
    return rev;
}

function readNodes(sql) {
    const nodes = new Map();
    for (const row of sql.exec('SELECT inode, type, oid, size, rev, executable FROM vfs_nodes').toArray()) {
        nodes.set(row.inode, row);
    }
    return nodes;
}

function checkRoot(sql, nodes, violations) {
    const root = nodes.get(ROOT_INODE);
    if (!root) {
        violations.push('root inode 1 is missing');
    } else if (root.type !== 'directory') {
        violations.push('root inode 1 is not a directory');
    }

    for (const row of sql.exec('SELECT parent, name FROM vfs_dirents WHERE child = ?', ROOT_INODE).toArray()) {
        violations.push(`dirent ${ describeDirent(row) } points at the root inode 1`);
    }
}

function checkDirents(sql, nodes, violations) {
    const children = new Set();

    for (const row of sql.exec('SELECT parent, name, child FROM vfs_dirents').toArray()) {
        const parent = nodes.get(row.parent);

        if (!parent) {
            violations.push(`dirent ${ describeDirent(row) } has a missing parent`);
        } else if (parent.type !== 'directory') {
            violations.push(`dirent ${ describeDirent(row) } has a file as its parent`);
        }

        if (!nodes.has(row.child)) {
            violations.push(`dirent ${ describeDirent(row) } points at missing node ${ row.child }`);
        }

        if (children.has(row.child)) {
            violations.push(`node ${ row.child } is the child of more than one dirent`);
        }
        children.add(row.child);

        try {
            validateName(row.name);
        } catch (error) {
            violations.push(`dirent ${ describeDirent(row) } has an invalid name (${ error.data?.reason ?? error.message })`);
        }
    }

    for (const inode of nodes.keys()) {
        if (inode !== ROOT_INODE && !children.has(inode)) {
            violations.push(`node ${ inode } is an orphan with no dirent`);
        }
    }
}

// Breadth first from the root, one SELECT per directory. A node reached
// twice means a cycle; a node never reached is detached from the root.
function checkReachability(sql, nodes, violations) {
    if (!nodes.has(ROOT_INODE)) {
        return;
    }

    const visited = new Set([ ROOT_INODE ]);
    const queue = [ ROOT_INODE ];

    while (queue.length > 0) {
        const inode = queue.shift();

        for (const row of sql.exec('SELECT child FROM vfs_dirents WHERE parent = ?', inode).toArray()) {
            if (visited.has(row.child)) {
                violations.push(`node ${ row.child } is reached more than once from the root (cycle)`);
                continue;
            }
            visited.add(row.child);

            if (nodes.get(row.child)?.type === 'directory') {
                queue.push(row.child);
            }
        }
    }

    for (const inode of nodes.keys()) {
        if (!visited.has(inode)) {
            violations.push(`node ${ inode } is unreachable from the root`);
        }
    }
}

function checkTombstones(sql, rev, violations) {
    for (const row of sql.exec('SELECT id, rev, path FROM vfs_changes').toArray()) {
        if (rev !== null && !(row.rev <= rev)) {
            violations.push(`tombstone ${ row.id } rev ${ row.rev } is above vfs_meta rev ${ rev }`);
        }

        let canonical = null;
        try {
            canonical = canonicalizePath(row.path).path;
        } catch {
            // Reported below as not canonical.
        }

        if (canonical !== row.path || canonical === '/') {
            violations.push(`tombstone ${ row.id } path ${ JSON.stringify(row.path) } is not a canonical non-root path`);
        }
    }
}

// Returns Map<oid, file nodes> for the blob checks.
function checkNodeFields(nodes, rev, violations) {
    const files = new Map();

    for (const node of nodes.values()) {
        if (rev !== null && !(node.rev <= rev)) {
            violations.push(`node ${ node.inode } rev ${ node.rev } is above vfs_meta rev ${ rev }`);
        }

        if (node.type === 'directory') {
            if (node.oid !== null) {
                violations.push(`directory node ${ node.inode } has an oid`);
            }
            if (node.size !== 0) {
                violations.push(`directory node ${ node.inode } has size ${ node.size }, expected 0`);
            }
            if (node.executable !== 0) {
                violations.push(`directory node ${ node.inode } has executable ${ node.executable }, expected 0`);
            }
            continue;
        }

        if (node.executable !== 0 && node.executable !== 1) {
            violations.push(`file node ${ node.inode } has executable ${ JSON.stringify(node.executable) }, expected 0 or 1`);
        }

        if (typeof node.oid !== 'string' || !OID_PATTERN.test(node.oid)) {
            violations.push(`file node ${ node.inode } has an invalid oid ${ JSON.stringify(node.oid) }`);
            continue;
        }
        if (!Number.isInteger(node.size) || node.size < 0) {
            violations.push(`file node ${ node.inode } has an invalid size ${ node.size }`);
            continue;
        }

        if (!files.has(node.oid)) {
            files.set(node.oid, []);
        }
        files.get(node.oid).push(node);
    }

    return files;
}

async function checkBlobs(objects, files, violations) {
    for (const [ oid, nodes ] of files) {
        const object = await objects.read(oid);

        for (const node of nodes) {
            if (object === null) {
                violations.push(`file node ${ node.inode } blob ${ oid } is missing`);
            } else if (object.type !== 'blob') {
                violations.push(`file node ${ node.inode } oid ${ oid } is a ${ object.type }, not a blob`);
            } else if (object.data.length !== node.size) {
                violations.push(`file node ${ node.inode } size ${ node.size } does not match blob size ${ object.data.length }`);
            }
        }
    }
}

function describeDirent(row) {
    return `(${ row.parent }, ${ JSON.stringify(row.name) })`;
}
