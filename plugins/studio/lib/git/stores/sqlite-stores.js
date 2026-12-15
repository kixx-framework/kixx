/**
 * `ObjectStore` and `RefStore` implementations on Durable Object SQLite.
 *
 * The stores own four tables, all prefixed `git_` so other code can share
 * the database:
 *
 * - `git_meta (key, value)`: `schema_version`.
 * - `git_objects (oid, type, size, chunk_count, data, touched_at)`: one row
 *   per object, holding the first chunk of its raw (inflated) content.
 *   `touched_at` is the last write of the object, in milliseconds.
 * - `git_object_chunks (oid, seq, data)`: the remaining chunks, `seq` from 1
 *   to `chunk_count - 1`.
 * - `git_refs (name, value)`: refs, `HEAD`, and `shallow/<oid>` records.
 *
 * Every factory creates or upgrades the versioned schema in one transaction,
 * so several store instances over one storage share the same data, and
 * databases written by older code upgrade in place.
 * @module git/stores/sqlite-stores
 */

import { GitError } from '../errors.js';
import { hashObject } from '../object/object.js';


/**
 * The subset of a Durable Object's `ctx.storage` the stores use.
 *
 * Every cursor `sql.exec` returns for a row-returning statement must be fully
 * consumed; workerd fails the whole request otherwise. `transactionSync`
 * must be called as a method of the storage object, and its callback must be
 * synchronous.
 *
 * @typedef {Object} SqliteStorage
 * @property {{exec: function(string, ...*): Iterable<Object>}} sql - `exec(query, ...bindings)`
 *   runs one statement and returns an iterable cursor with `toArray()`
 * @property {function(function(): *): *} transactionSync - Runs the callback
 *   in a transaction, committing on return and rolling back on throw
 */

// The documented row, string and BLOB limit is 2 MB. 1 MiB stays under it
// whichever way MB is read, with room for the other columns.
const MAX_CHUNK_SIZE = 1024 * 1024;

const META_TABLE = `CREATE TABLE IF NOT EXISTS git_meta (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL
) WITHOUT ROWID`;

// Entry i upgrades version i to i + 1, one statement per exec. Version 0 is
// a database without git_meta: empty, or written before the marker existed,
// which is why migration 1 keeps IF NOT EXISTS.
// WARNING: append only. Never edit a migration that has shipped.
const MIGRATIONS = [
    [
        `CREATE TABLE IF NOT EXISTS git_objects (
            oid TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            size INTEGER NOT NULL,
            chunk_count INTEGER NOT NULL,
            data BLOB NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS git_object_chunks (
            oid TEXT NOT NULL,
            seq INTEGER NOT NULL,
            data BLOB NOT NULL,
            PRIMARY KEY (oid, seq)
        )`,
        `CREATE TABLE IF NOT EXISTS git_refs (
            name TEXT PRIMARY KEY,
            value TEXT NOT NULL
        ) WITHOUT ROWID`,
    ],
    [
        'ALTER TABLE git_objects ADD COLUMN touched_at INTEGER NOT NULL DEFAULT 0',
    ],
];

/**
 * The `git_` schema version this code reads and writes: the number of
 * migrations.
 * @type {number}
 */
export const GIT_SCHEMA_VERSION = MIGRATIONS.length;


/**
 * Creates an object store over Durable Object SQLite. Objects are stored raw
 * and split into rows of at most `chunkSize` bytes. A write is one
 * transaction, so a failed write leaves no rows behind. Reads return new
 * arrays.
 *
 * Every write sets the object's `touched_at` to `now()`, including a write
 * of an object already stored (the content is unchanged). Pruning
 * ({@link pruneSqliteObjects}) spares recently touched objects, so a caller
 * that has just written an object can still reference it.
 * @param {SqliteStorage} storage - The Durable Object's `ctx.storage`
 * @param {Object} [options]
 * @param {number} [options.chunkSize=1048576] - Bytes per row; a positive
 *   integer no larger than 1 MiB
 * @param {function(): number} [options.now] - Returns milliseconds since the
 *   epoch; defaults to `Date.now`
 * @returns {import('./store-types.js').ObjectStore}
 * @throws {TypeError} When `storage` lacks `sql.exec` or `transactionSync`,
 *   `chunkSize` is out of range, or `now` is not a function. `write` rejects
 *   with `TypeError` for non-`Uint8Array` data.
 * @throws {GitError} `Unsupported` (`reason: 'schema-too-new'`, `found`,
 *   `supported`) when newer code wrote the database. `write` rejects with
 *   `InvalidArgument` for an unknown type. `read` rejects with `ParseError`
 *   (`data.reason` is `'stored-object-corrupt'`) when the stored chunks
 *   disagree with the object row.
 */
export function createSqliteObjectStore(storage, options) {
    const {
        chunkSize = MAX_CHUNK_SIZE,
        now = () => Date.now(),
    } = options ?? {};

    assertStorage(storage);

    if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_CHUNK_SIZE) {
        throw new TypeError(`chunkSize must be an integer from 1 to ${ MAX_CHUNK_SIZE }`);
    }
    if (typeof now !== 'function') {
        throw new TypeError('now must be a function');
    }

    const { sql } = storage;

    openGitSchema(storage);

    return {
        async has(oid) {
            return sql.exec('SELECT 1 FROM git_objects WHERE oid = ? LIMIT 1', oid).toArray().length > 0;
        },

        async read(oid) {
            // WARNING: no await between the two statements, so the read sees
            // one consistent state.
            const rows = sql.exec('SELECT type, size, chunk_count, data FROM git_objects WHERE oid = ?', oid).toArray();
            if (rows.length === 0) {
                return null;
            }

            const [ row ] = rows;
            const first = toBytes(row.data);

            if (row.chunk_count === 1) {
                if (first.length !== row.size) {
                    throw createCorruptError(oid);
                }

                // Workerd hands each read a new ArrayBuffer; another host's
                // view may share the driver's memory, so it is copied.
                return { type: row.type, data: row.data instanceof ArrayBuffer ? first : first.slice() };
            }

            return { type: row.type, data: readChunkedData(sql, oid, row, first) };
        },

        async write(type, data) {
            if (!(data instanceof Uint8Array)) {
                throw new TypeError('Object data must be a Uint8Array');
            }

            // A copy, so a caller changing its buffer during the await below
            // cannot store bytes that differ from the oid.
            data = data.slice();

            // Hash before any SQL: it validates the type, and the transaction
            // callback below must stay synchronous.
            const oid = await hashObject(type, data);
            const chunkCount = Math.max(1, Math.ceil(data.length / chunkSize));

            const touchedAt = now();

            storage.transactionSync(() => {
                // Refresh the touch time of an existing object, so a prune
                // cannot delete content a caller has just written and is
                // about to reference.
                const existing = sql.exec(
                    'UPDATE git_objects SET touched_at = ? WHERE oid = ? RETURNING oid',
                    touchedAt,
                    oid,
                ).toArray();
                if (existing.length > 0) {
                    return;
                }

                // Views bind exactly their own bytes, so chunks are not copied.
                // An empty view over a zero-length buffer can bind as NULL
                // (node:sqlite does), so empty content binds a fresh array.
                const first = data.length === 0 ? new Uint8Array(0) : data.subarray(0, chunkSize);
                sql.exec(
                    'INSERT INTO git_objects (oid, type, size, chunk_count, data, touched_at) VALUES (?, ?, ?, ?, ?, ?)',
                    oid,
                    type,
                    data.length,
                    chunkCount,
                    first,
                    touchedAt,
                );

                for (let seq = 1; seq < chunkCount; seq += 1) {
                    const start = seq * chunkSize;
                    sql.exec(
                        'INSERT INTO git_object_chunks (oid, seq, data) VALUES (?, ?, ?)',
                        oid,
                        seq,
                        data.subarray(start, start + chunkSize),
                    );
                }
            });

            return oid;
        },
    };
}

/**
 * Creates a ref store over Durable Object SQLite. Each method is a single
 * statement with no await between compare and set, so every compare-and-swap
 * is atomic within the Durable Object. `list` matches plain prefixes (no
 * wildcards) and sorts by the UTF-8 bytes of the name.
 * @param {SqliteStorage} storage - The Durable Object's `ctx.storage`
 * @returns {import('./store-types.js').RefStore}
 * @throws {TypeError} When `storage` lacks `sql.exec` or `transactionSync`.
 *   `update` rejects with `TypeError` when `expected` is undefined.
 * @throws {GitError} `Unsupported` (`reason: 'schema-too-new'`) when newer
 *   code wrote the database
 */
export function createSqliteRefStore(storage) {
    assertStorage(storage);

    const { sql } = storage;
    openGitSchema(storage);

    return {
        async read(name) {
            const rows = sql.exec('SELECT value FROM git_refs WHERE name = ?', name).toArray();
            return rows.length === 0 ? null : rows[0].value;
        },

        async list(prefix) {
            // substr rather than LIKE or GLOB: those treat %, _ and * as
            // wildcards, and LIKE is case-insensitive. BINARY collation
            // orders by UTF-8 bytes, as the contract requires.
            const rows = sql.exec(
                'SELECT name, value FROM git_refs WHERE substr(name, 1, length(?1)) = ?1 ORDER BY name',
                prefix,
            ).toArray();

            return rows.map((row) => ({ name: row.name, value: row.value }));
        },

        async update(name, value, expected) {
            if (expected === undefined) {
                throw new TypeError('update() requires expected: null or the current value');
            }

            // RETURNING, not cursor.rowsWritten: rowsWritten also counts
            // index rows. The cursor must be consumed in workerd.
            let rows;
            if (expected === null) {
                rows = sql.exec(
                    'INSERT INTO git_refs (name, value) VALUES (?, ?) ON CONFLICT (name) DO NOTHING RETURNING name',
                    name,
                    value,
                ).toArray();
            } else {
                rows = sql.exec(
                    'UPDATE git_refs SET value = ? WHERE name = ? AND value = ? RETURNING name',
                    value,
                    name,
                    expected,
                ).toArray();
            }

            return rows.length === 1;
        },

        async delete(name, expected) {
            let rows;
            if (expected === undefined) {
                rows = sql.exec('DELETE FROM git_refs WHERE name = ? RETURNING name', name).toArray();
            } else {
                rows = sql.exec(
                    'DELETE FROM git_refs WHERE name = ? AND value = ? RETURNING name',
                    name,
                    expected,
                ).toArray();
            }

            return rows.length === 1;
        },
    };
}


/**
 * Reads an object's type and size without reading its content.
 * Synchronous, so it can run inside another `transactionSync` callback.
 * @param {SqliteStorage} storage - The Durable Object's `ctx.storage`
 * @param {string} oid
 * @returns {{ type: string, size: number }|null} `null` when the object is
 *   not stored
 */
export function readSqliteObjectInfo(storage, oid) {
    const rows = storage.sql.exec('SELECT type, size FROM git_objects WHERE oid = ?', oid).toArray();
    return rows.length === 0 ? null : { type: rows[0].type, size: rows[0].size };
}

/**
 * Deletes every stored object last touched before `olderThan` for which
 * `isLive` returns false, with its chunk rows, in one transaction. A throw
 * from `isLive` rolls the whole prune back.
 *
 * Liveness is the caller's: this store knows nothing of reachability. The
 * `touched_at` cutoff protects objects written moments ago and not yet
 * referenced, so `olderThan` should trail the current time by a grace period.
 * @param {SqliteStorage} storage - The Durable Object's `ctx.storage`
 * @param {Object} options
 * @param {function(string): boolean} options.isLive - Called synchronously,
 *   inside the transaction, with each candidate oid
 * @param {number} options.olderThan - Milliseconds since the epoch; objects
 *   touched at or after it are kept
 * @returns {Promise<{ deletedObjects: number, deletedChunks: number }>}
 * @throws {TypeError} When `isLive` is not a function or `olderThan` is not
 *   a number
 */
export async function pruneSqliteObjects(storage, options) {
    const { isLive, olderThan } = options ?? {};

    assertStorage(storage);
    if (typeof isLive !== 'function') {
        throw new TypeError('isLive must be a function');
    }
    if (typeof olderThan !== 'number' || Number.isNaN(olderThan)) {
        throw new TypeError('olderThan must be a number');
    }

    const { sql } = storage;

    return storage.transactionSync(() => {
        let deletedObjects = 0;
        let deletedChunks = 0;

        const candidates = sql.exec('SELECT oid FROM git_objects WHERE touched_at < ?', olderThan).toArray();

        for (const { oid } of candidates) {
            if (isLive(oid)) {
                continue;
            }

            // Chunks first, so no reader ever sees chunk rows without their
            // object row; both deletes commit together anyway.
            deletedChunks += sql.exec('DELETE FROM git_object_chunks WHERE oid = ? RETURNING seq', oid).toArray().length;
            deletedObjects += sql.exec('DELETE FROM git_objects WHERE oid = ? RETURNING oid', oid).toArray().length;
        }

        return { deletedObjects, deletedChunks };
    });
}


function openGitSchema(storage) {
    const { sql } = storage;

    storage.transactionSync(() => {
        sql.exec(META_TABLE);

        const rows = sql.exec('SELECT value FROM git_meta WHERE key = \'schema_version\'').toArray();
        const found = rows.length === 0 ? 0 : rows[0].value;

        if (found > GIT_SCHEMA_VERSION) {
            throw new GitError('Unsupported', `git_ schema version ${ found } is newer than ${ GIT_SCHEMA_VERSION }`, {
                data: { reason: 'schema-too-new', found, supported: GIT_SCHEMA_VERSION },
            });
        }

        if (found === GIT_SCHEMA_VERSION) {
            return;
        }

        for (const migration of MIGRATIONS.slice(found)) {
            for (const statement of migration) {
                sql.exec(statement);
            }
        }

        sql.exec(
            'INSERT INTO git_meta (key, value) VALUES (\'schema_version\', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
            GIT_SCHEMA_VERSION,
        );
    });
}

function assertStorage(storage) {
    if (typeof storage?.sql?.exec !== 'function') {
        throw new TypeError('storage must provide sql.exec()');
    }
    if (typeof storage.transactionSync !== 'function') {
        throw new TypeError('storage must provide transactionSync()');
    }
}

function readChunkedData(sql, oid, row, first) {
    const data = new Uint8Array(row.size);
    if (first.length > row.size) {
        throw createCorruptError(oid);
    }
    data.set(first, 0);

    let offset = first.length;
    let expectedSeq = 1;

    for (const chunk of sql.exec('SELECT seq, data FROM git_object_chunks WHERE oid = ? ORDER BY seq', oid)) {
        const bytes = toBytes(chunk.data);

        // Throwing here would leave the cursor half read, which workerd
        // treats as a failed request; note the problem and drain it first.
        if (chunk.seq !== expectedSeq || offset + bytes.length > row.size) {
            expectedSeq = -1;
            continue;
        }

        data.set(bytes, offset);
        offset += bytes.length;
        expectedSeq += 1;
    }

    if (expectedSeq !== row.chunk_count || offset !== row.size) {
        throw createCorruptError(oid);
    }

    return data;
}

// Workerd returns BLOB columns as ArrayBuffer; other hosts may return a view.
function toBytes(value) {
    if (value instanceof ArrayBuffer) {
        return new Uint8Array(value);
    }
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

function createCorruptError(oid) {
    return new GitError('ParseError', `Stored object ${ oid } is corrupt`, {
        data: { reason: 'stored-object-corrupt', oid },
    });
}
