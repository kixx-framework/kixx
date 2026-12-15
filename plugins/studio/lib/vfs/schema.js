/**
 * The versioned SQLite schema of the virtual file system. It owns four
 * tables, all prefixed `vfs_` so the `git_` tables can share the database:
 *
 * - `vfs_meta (key, value)`: `schema_version` and the `rev` counter.
 * - `vfs_nodes (inode, type, oid, size, mtime, rev, executable)`: one row
 *   per file or directory; the root is inode 1. A file's `oid` is the git
 *   blob oid of its content; a directory's is NULL. `executable` is 1 for a
 *   file git stores as `100755`, else 0. `oid` is indexed, so prune can ask
 *   whether any file references a blob.
 * - `vfs_dirents (parent, name, child)`: one row per directory entry. Every
 *   node except the root is the child of exactly one entry.
 * - `vfs_changes (id, rev, path)`: tombstones for paths that stopped
 *   existing.
 *
 * The version covers only the `vfs_` tables; the `git_` tables belong to
 * the git library (`git/`).
 * @module vfs/schema
 */

import { VfsError } from './errors.js';


/**
 * Root directory inode.
 * @type {number}
 */
export const ROOT_INODE = 1;

const META_TABLE = `CREATE TABLE IF NOT EXISTS vfs_meta (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL
) WITHOUT ROWID`;

// Entry i upgrades version i to i + 1. Each is a list of statements, run one
// per exec; a statement is SQL text, or a function of `{ now }` returning
// `[ query, ...bindings ]` for seeds that need runtime values.
// WARNING: append only. Never edit a migration that has shipped.
const MIGRATIONS = [
    [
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
        'INSERT INTO vfs_meta (key, value) VALUES (\'rev\', 0)',
        ({ now }) => [
            'INSERT INTO vfs_nodes (inode, type, oid, size, mtime, rev) VALUES (?, \'directory\', NULL, 0, ?, 0)',
            ROOT_INODE,
            now,
        ],
    ],
    [
        'ALTER TABLE vfs_nodes ADD COLUMN executable INTEGER NOT NULL DEFAULT 0',
        'CREATE INDEX vfs_nodes_oid ON vfs_nodes (oid)',
    ],
];

/**
 * The schema version this code reads and writes: the number of migrations.
 * @type {number}
 */
export const VFS_SCHEMA_VERSION = MIGRATIONS.length;


/**
 * Creates or upgrades the `vfs_` tables in one transaction. Reopening an
 * up-to-date database changes nothing. A failing migration rolls the whole
 * upgrade back.
 * @param {import('./file-system.js').SqliteStorage} storage - The Durable
 *   Object's `ctx.storage`
 * @param {Object} [options]
 * @param {function(): number} [options.now] - Returns milliseconds since the
 *   epoch, for the root directory's `mtime`
 * @returns {void}
 * @throws {VfsError} `ENOTSUP` with `data` `{ reason: 'schema-too-new',
 *   found, supported }` when the database was written by newer code
 */
export function openVfsSchema(storage, options) {
    const { now = () => Date.now() } = options ?? {};
    const { sql } = storage;

    storage.transactionSync(() => {
        sql.exec(META_TABLE);

        const rows = sql.exec('SELECT value FROM vfs_meta WHERE key = \'schema_version\'').toArray();
        const found = rows.length === 0 ? 0 : rows[0].value;

        if (found > VFS_SCHEMA_VERSION) {
            throw new VfsError('ENOTSUP', {
                syscall: 'open',
                data: { reason: 'schema-too-new', found, supported: VFS_SCHEMA_VERSION },
            });
        }

        if (found === VFS_SCHEMA_VERSION) {
            return;
        }

        const context = { now: now() };

        for (const migration of MIGRATIONS.slice(found)) {
            for (const statement of migration) {
                if (typeof statement === 'function') {
                    const [ query, ...bindings ] = statement(context);
                    sql.exec(query, ...bindings);
                } else {
                    sql.exec(statement);
                }
            }
        }

        sql.exec(
            'INSERT INTO vfs_meta (key, value) VALUES (\'schema_version\', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
            VFS_SCHEMA_VERSION,
        );
    });
}
