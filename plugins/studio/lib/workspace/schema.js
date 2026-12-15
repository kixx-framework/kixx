/**
 * The versioned SQLite schema of a workspace. It owns three tables, all
 * prefixed `ws_` so they share the database with the `git_` and `vfs_`
 * tables:
 *
 * - `ws_meta (key, value)`: `schema_version`, `branch`, and, once cloned,
 *   `synced_commit` (the last synced commit) and `synced_rev` (the VFS rev
 *   that commit describes).
 * - `ws_conflicts (id, path, branch, local_commit, remote_commit,
 *   created_at)`: one row per local change that lost a conflict.
 * - `ws_deferred (path)`: remote changes a sync skipped because a local write
 *   landed on the path during that sync.
 *
 * The synced state lives here, not in git refs, so it changes in the same
 * transaction as the VFS.
 * @module workspace/schema
 */

import { GitError } from '../git/index.js';


const META_TABLE = `CREATE TABLE IF NOT EXISTS ws_meta (
    key TEXT PRIMARY KEY,
    value
) WITHOUT ROWID`;

// Entry i upgrades version i to i + 1, one statement per exec.
// WARNING: append only. Never edit a migration that has shipped.
const MIGRATIONS = [
    [
        `CREATE TABLE ws_conflicts (
            id INTEGER PRIMARY KEY,
            path TEXT NOT NULL,
            branch TEXT NOT NULL,
            local_commit TEXT NOT NULL,
            remote_commit TEXT NOT NULL,
            created_at INTEGER NOT NULL
        )`,
        'CREATE TABLE ws_deferred (path TEXT PRIMARY KEY) WITHOUT ROWID',
    ],
];

/**
 * The schema version this code reads and writes: the number of migrations.
 * @type {number}
 */
export const WORKSPACE_SCHEMA_VERSION = MIGRATIONS.length;


/**
 * @typedef {Object} WorkspaceMeta
 * @property {string} branch - The short branch name
 * @property {string|null} syncedCommit - The last synced commit; `null`
 *   until the first clone completes
 * @property {number|null} syncedRev - The VFS rev of `syncedCommit`; `null`
 *   until cloned
 */

/**
 * @typedef {Object} ConflictRecord
 * @property {string} path - The canonical VFS path of the local change that
 *   lost
 * @property {string} branch - The full ref of the conflict branch
 * @property {string} localCommit - The original local commit
 * @property {string} remoteCommit - The remote tip it lost to
 * @property {number} createdAt - Milliseconds since the epoch
 */


/**
 * Creates or upgrades the `ws_` tables and records the branch on first open,
 * in one transaction.
 * @param {import('../vfs/file-system.js').SqliteStorage} storage
 * @param {Object} options
 * @param {string} options.branch - The short branch name
 * @returns {void}
 * @throws {GitError} `Unsupported` (`reason: 'schema-too-new'`, `found`,
 *   `supported`) when newer code wrote the database; `InvalidArgument`
 *   (`reason: 'branch-mismatch'`, `expected`, `actual`) when the database
 *   belongs to another branch
 */
export function openWorkspaceSchema(storage, options) {
    const { branch } = options ?? {};
    const { sql } = storage;

    storage.transactionSync(() => {
        sql.exec(META_TABLE);

        const found = readMetaValue(sql, 'schema_version') ?? 0;

        if (found > WORKSPACE_SCHEMA_VERSION) {
            throw new GitError('Unsupported', `ws_ schema version ${ found } is newer than ${ WORKSPACE_SCHEMA_VERSION }`, {
                data: { reason: 'schema-too-new', found, supported: WORKSPACE_SCHEMA_VERSION },
            });
        }

        for (const migration of MIGRATIONS.slice(found)) {
            for (const statement of migration) {
                sql.exec(statement);
            }
        }
        if (found < WORKSPACE_SCHEMA_VERSION) {
            writeMetaValue(sql, 'schema_version', WORKSPACE_SCHEMA_VERSION);
        }

        const storedBranch = readMetaValue(sql, 'branch');
        if (storedBranch === null) {
            writeMetaValue(sql, 'branch', branch);
        } else if (storedBranch !== branch) {
            throw new GitError('InvalidArgument', `Workspace belongs to branch ${ storedBranch }, not ${ branch }`, {
                data: { reason: 'branch-mismatch', expected: storedBranch, actual: branch },
            });
        }
    });
}

/**
 * Reads the workspace's branch and synced state.
 * @param {{exec: Function}} sql
 * @returns {WorkspaceMeta}
 */
export function readWorkspaceMeta(sql) {
    return {
        branch: readMetaValue(sql, 'branch'),
        syncedCommit: readMetaValue(sql, 'synced_commit'),
        syncedRev: readMetaValue(sql, 'synced_rev'),
    };
}

/**
 * Records the synced commit and the VFS rev it describes. Run it inside the
 * transaction that brought the VFS to that commit.
 * @param {{exec: Function}} sql
 * @param {string} commit
 * @param {number} rev
 * @returns {void}
 */
export function writeSyncedState(sql, commit, rev) {
    writeMetaValue(sql, 'synced_commit', commit);
    writeMetaValue(sql, 'synced_rev', rev);
}

/**
 * Lists the deferred paths.
 * @param {{exec: Function}} sql
 * @returns {string[]} Canonical VFS paths, sorted by their UTF-8 bytes
 */
export function readDeferredPaths(sql) {
    return sql.exec('SELECT path FROM ws_deferred ORDER BY path').toArray().map((row) => row.path);
}

/**
 * Replaces every deferred path. Run it inside the caller's transaction.
 * @param {{exec: Function}} sql
 * @param {string[]} paths - Canonical VFS paths
 * @returns {void}
 */
export function replaceDeferredPaths(sql, paths) {
    sql.exec('DELETE FROM ws_deferred');
    for (const path of paths) {
        sql.exec('INSERT INTO ws_deferred (path) VALUES (?) ON CONFLICT (path) DO NOTHING', path);
    }
}

/**
 * Lists the conflict records, oldest first.
 * @param {{exec: Function}} sql
 * @returns {ConflictRecord[]}
 */
export function readConflictRecords(sql) {
    return sql.exec(
        'SELECT path, branch, local_commit, remote_commit, created_at FROM ws_conflicts ORDER BY id',
    ).toArray().map((row) => ({
        path: row.path,
        branch: row.branch,
        localCommit: row.local_commit,
        remoteCommit: row.remote_commit,
        createdAt: row.created_at,
    }));
}

/**
 * Inserts conflict records. Run it inside the caller's transaction.
 * @param {{exec: Function}} sql
 * @param {ConflictRecord[]} records
 * @returns {void}
 */
export function insertConflictRecords(sql, records) {
    for (const record of records) {
        sql.exec(
            'INSERT INTO ws_conflicts (path, branch, local_commit, remote_commit, created_at) VALUES (?, ?, ?, ?, ?)',
            record.path,
            record.branch,
            record.localCommit,
            record.remoteCommit,
            record.createdAt,
        );
    }
}

/**
 * Deletes the conflict records of the given paths, or every record when
 * `paths` is `null`. Run it inside the caller's transaction.
 * @param {{exec: Function}} sql
 * @param {string[]|null} paths - Canonical VFS paths
 * @returns {number} The number of records deleted
 */
export function deleteConflictRecords(sql, paths) {
    if (paths === null) {
        return sql.exec('DELETE FROM ws_conflicts RETURNING id').toArray().length;
    }

    let count = 0;
    for (const path of new Set(paths)) {
        count += sql.exec('DELETE FROM ws_conflicts WHERE path = ? RETURNING id', path).toArray().length;
    }
    return count;
}


function readMetaValue(sql, key) {
    const rows = sql.exec('SELECT value FROM ws_meta WHERE key = ?', key).toArray();
    return rows.length === 0 ? null : rows[0].value;
}

function writeMetaValue(sql, key, value) {
    sql.exec(
        'INSERT INTO ws_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
        key,
        value,
    );
}
