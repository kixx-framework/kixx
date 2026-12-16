/**
 * The versioned SQLite schema of a workspace. It owns four tables, all
 * prefixed `ws_` so they share the database with the `git_` and `vfs_`
 * tables:
 *
 * - `ws_meta (key, value)`: `schema_version`, `branch`, and, once cloned,
 *   `synced_commit` (the last synced commit) and `synced_rev` (the VFS rev
 *   that commit describes).
 * - `ws_deferred (path)`: remote changes a sync skipped because a local write
 *   landed on the path during that sync.
 * - `ws_versions (seq, commit_oid, synced_at, superseded_at)`: every commit
 *   the workspace synced to, with when it was synced and when the next one
 *   replaced it (`NULL` for the current version, the synced commit).
 * - `ws_checkpoints (seq, commit_oid, created_at)`: checkpoint commits.
 *
 * `seq` orders rows newest last, so the order never depends on the clock.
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
// The first version was edited before any database existed (S21 OP2).
const MIGRATIONS = [
    [
        'CREATE TABLE ws_deferred (path TEXT PRIMARY KEY) WITHOUT ROWID',
    ],
    [
        `CREATE TABLE ws_versions (
            seq INTEGER PRIMARY KEY,
            commit_oid TEXT NOT NULL UNIQUE,
            synced_at INTEGER NOT NULL,
            superseded_at INTEGER
        )`,
        `CREATE TABLE ws_checkpoints (
            seq INTEGER PRIMARY KEY,
            commit_oid TEXT NOT NULL UNIQUE,
            created_at INTEGER NOT NULL
        )`,
        // The synced commit of a version 1 database becomes the current
        // version, synced at an unknown time (0).
        'INSERT INTO ws_versions (commit_oid, synced_at) SELECT value, 0 FROM ws_meta WHERE key = \'synced_commit\'',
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
 * @typedef {Object} WorkspaceVersion
 * @property {string} commit - A commit the workspace synced to
 * @property {number} syncedAt - Milliseconds since the epoch; 0 when a
 *   schema upgrade recorded it
 * @property {number|null} supersededAt - When the next synced commit
 *   replaced it; `null` for the current version (the synced commit)
 */

/**
 * Records the synced commit and the VFS rev it describes. When the commit
 * changes, the previous version is marked replaced at `now`, the commit
 * becomes the newest, current version (a commit synced to before moves to
 * the newest position), and every checkpoint is deleted. Run it inside the
 * transaction that brought the VFS to that commit.
 * @param {{exec: Function}} sql
 * @param {string} commit
 * @param {number} rev
 * @param {number} now - Milliseconds since the epoch
 * @returns {void}
 */
export function writeSyncedState(sql, commit, rev, now) {
    if (readMetaValue(sql, 'synced_commit') !== commit) {
        sql.exec('UPDATE ws_versions SET superseded_at = ? WHERE superseded_at IS NULL', now);
        sql.exec('DELETE FROM ws_versions WHERE commit_oid = ?', commit);
        sql.exec('INSERT INTO ws_versions (commit_oid, synced_at) VALUES (?, ?)', commit, now);
        // Every checkpoint's parent is the replaced synced commit (OP3).
        sql.exec('DELETE FROM ws_checkpoints');
    }

    writeMetaValue(sql, 'synced_commit', commit);
    writeMetaValue(sql, 'synced_rev', rev);
}

/**
 * Lists the recorded versions, newest first.
 * @param {{exec: Function}} sql
 * @returns {WorkspaceVersion[]}
 */
export function readVersions(sql) {
    return sql.exec('SELECT commit_oid, synced_at, superseded_at FROM ws_versions ORDER BY seq DESC')
        .toArray()
        .map((row) => ({
            commit: row.commit_oid,
            syncedAt: row.synced_at,
            supersededAt: row.superseded_at ?? null,
        }));
}

/**
 * Deletes the versions outside the retention rule: those replaced before
 * `cutoff`, then all but the newest `maxVersions`. The current version is
 * never replaced and always the newest, so neither statement deletes it.
 * Run it inside the caller's transaction.
 * @param {{exec: Function}} sql
 * @param {Object} rule
 * @param {number} rule.cutoff - Milliseconds since the epoch; a version
 *   replaced at exactly this time is kept
 * @param {number} rule.maxVersions - At least 1
 * @returns {number} Rows deleted
 */
export function dropExpiredVersions(sql, rule) {
    const { cutoff, maxVersions } = rule;

    const aged = sql.exec(
        'DELETE FROM ws_versions WHERE superseded_at IS NOT NULL AND superseded_at < ? RETURNING seq',
        cutoff,
    ).toArray();
    const over = sql.exec(
        'DELETE FROM ws_versions WHERE seq NOT IN (SELECT seq FROM ws_versions ORDER BY seq DESC LIMIT ?) RETURNING seq',
        maxVersions,
    ).toArray();

    return aged.length + over.length;
}

/**
 * Deletes the version recorded for a commit, if any.
 * @param {{exec: Function}} sql
 * @param {string} commit
 * @returns {void}
 */
export function deleteVersion(sql, commit) {
    sql.exec('DELETE FROM ws_versions WHERE commit_oid = ?', commit);
}

/**
 * @typedef {Object} WorkspaceCheckpoint
 * @property {string} commit - The checkpoint commit
 * @property {number} createdAt - Milliseconds since the epoch
 */

/**
 * Records a checkpoint commit as the newest (a commit already recorded moves
 * to the newest position), then deletes the oldest beyond `maxCheckpoints`.
 * Run it inside the caller's transaction.
 * @param {{exec: Function}} sql
 * @param {string} commit
 * @param {number} createdAt - Milliseconds since the epoch
 * @param {number} maxCheckpoints - At least 1
 * @returns {void}
 */
export function recordCheckpoint(sql, commit, createdAt, maxCheckpoints) {
    sql.exec('DELETE FROM ws_checkpoints WHERE commit_oid = ?', commit);
    sql.exec('INSERT INTO ws_checkpoints (commit_oid, created_at) VALUES (?, ?)', commit, createdAt);
    sql.exec(
        'DELETE FROM ws_checkpoints WHERE seq NOT IN (SELECT seq FROM ws_checkpoints ORDER BY seq DESC LIMIT ?)',
        maxCheckpoints,
    );
}

/**
 * Lists the checkpoints, newest first.
 * @param {{exec: Function}} sql
 * @returns {WorkspaceCheckpoint[]}
 */
export function readCheckpoints(sql) {
    return sql.exec('SELECT commit_oid, created_at FROM ws_checkpoints ORDER BY seq DESC')
        .toArray()
        .map((row) => ({ commit: row.commit_oid, createdAt: row.created_at }));
}

/**
 * Deletes the checkpoint recorded for a commit, if any.
 * @param {{exec: Function}} sql
 * @param {string} commit
 * @returns {number} Rows deleted: 0 or 1
 */
export function deleteCheckpoint(sql, commit) {
    return sql.exec('DELETE FROM ws_checkpoints WHERE commit_oid = ? RETURNING seq', commit).toArray().length;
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
