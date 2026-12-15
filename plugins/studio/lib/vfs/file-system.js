/**
 * The virtual file system: a directory tree in Durable Object SQLite whose
 * file bytes are git blobs in an `ObjectStore`.
 * @module vfs/file-system
 */

import { VfsError } from './errors.js';
import { canonicalizePath } from './paths.js';
import { openVfsSchema } from './schema.js';
import { globFiles, grepFiles } from './search.js';
import {
    createError,
    createTarget,
    createTransactionContext,
    listChanges,
    listDirectory,
    makeDirectory,
    moveEntry,
    removeEntry,
    resolveExisting,
    resolveFile,
    resolveFileToWrite,
    setExecutableFlag,
    setFile,
} from './tree.js';


/**
 * The subset of a Durable Object's `ctx.storage` the VFS uses.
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

/**
 * @typedef {Object} VfsStat
 * @property {string} type - `'file' | 'directory'`
 * @property {number} inode - Stable across overwrites and renames
 * @property {number} size - Bytes for a file; 0 for a directory
 * @property {number} mtime - Milliseconds since the epoch
 * @property {number} rev - The rev of the transaction that last created,
 *   rewrote or moved the node
 * @property {string|null} oid - The git blob oid of a file; `null` for a
 *   directory
 * @property {boolean} isExecutable - True for a file git stores as `100755`;
 *   false for a directory. `writeFile` keeps it on overwrite and `rename`
 *   keeps it; `setExecutable` and the sync layer set it.
 */

/**
 * @typedef {Object} VfsDirent
 * @property {string} name
 * @property {string} type - `'file' | 'directory'`
 */

/**
 * The file system API. Paths are absolute and canonicalized (empty and `.`
 * segments dropped, `..` applied, a trailing `/` ignored); every method
 * rejects with `VfsError` `EINVAL` for a path it cannot accept (see
 * `canonicalizePath` in `vfs/paths.js`) and with `TypeError` for a
 * non-string path. Each mutation runs in one SQLite transaction and, when
 * it changes something, bumps the rev once.
 * @typedef {Object} VirtualFileSystem
 * @property {function(string, Object=): Promise<(Uint8Array|string)>} readFile -
 *   `readFile(path, { encoding })`: the file's bytes, or a string when
 *   `encoding` is `'utf8'` (invalid UTF-8 decodes to U+FFFD). Callers must
 *   not mutate the returned array. Rejects with `ENOENT`, `ENOTDIR`,
 *   `EISDIR`, or `EIO` (`data.reason` `'missing-blob'` or `'not-a-blob'`).
 * @property {function(string, (string|Uint8Array), Object=): Promise<void>} writeFile -
 *   `writeFile(path, data, { overwrite })`: creates or overwrites a file (an
 *   overwrite keeps the inode and the executable flag). With `overwrite:
 *   false` (default `true`) an existing file rejects with `EEXIST`, checked
 *   in the same transaction as the write. A string is stored as UTF-8. Does
 *   not create parents. Callers must not mutate `data` afterwards; the
 *   object store may keep it. Rejects with `TypeError` for other data or a
 *   non-boolean `overwrite`, `EISDIR` for the root or a directory, `ENOENT`
 *   for a missing parent, `ENOTDIR` through a file, or `EFBIG` over
 *   `maxFileSize`.
 * @property {function(string, boolean): Promise<void>} setExecutable -
 *   `setExecutable(path, isExecutable)`: sets a file's executable flag (git
 *   mode `100755` when true, `100644` when false). Stamps the file's rev
 *   only when the flag changes. Rejects with `TypeError` for a non-boolean
 *   flag, `ENOENT`, `ENOTDIR` through a file, or `EISDIR` for a directory
 *   or the root.
 * @property {function(string, Object=): Promise<void>} mkdir -
 *   `mkdir(path, { recursive })`: creates a directory. Without `recursive`,
 *   rejects with `EEXIST` when the path exists (the root included) and
 *   `ENOENT` for a missing parent. With `recursive`, creates missing
 *   ancestors, does nothing for an existing directory, and rejects with
 *   `EEXIST` when the path is a file or `ENOTDIR` when an ancestor is.
 * @property {function(string, Object=): Promise<(string[]|VfsDirent[])>} readdir -
 *   `readdir(path, { withFileTypes })`: entry names sorted by their UTF-8
 *   bytes, or {@link VfsDirent} objects with `withFileTypes`. Rejects with
 *   `ENOENT` or `ENOTDIR`.
 * @property {function(string): Promise<VfsStat>} stat - Rejects with
 *   `ENOENT` or `ENOTDIR`
 * @property {function(string, Object=): Promise<void>} rm -
 *   `rm(path, { recursive })`: removes a file or an empty directory, or with
 *   `recursive` a whole subtree, recording one tombstone for `path`. Rejects
 *   with `EINVAL` (`'root'`) for the root, `ENOENT`, `ENOTDIR` through a
 *   file, or `ENOTEMPTY` for a non-empty directory without `recursive`.
 * @property {function(string, string): Promise<void>} rename -
 *   `rename(from, to)`: moves an entry, keeping its inode, and records a
 *   tombstone for `from`. Only the moved node's rev is stamped. A file
 *   replaces a file; a directory replaces an empty directory. Renaming a
 *   path to itself does nothing. Errors carry `path` (`from`) and `dest`
 *   (`to`): `EINVAL` (`'root'` or `'into-self'`), `ENOENT` for a missing
 *   source or destination parent, `ENOTDIR` through a file or for a
 *   directory over a file, `EISDIR` for a file over a directory, and
 *   `ENOTEMPTY` over a non-empty directory.
 * @property {function(number): Promise<VfsChanges>} changesSince -
 *   `changesSince(rev)`: what changed after `rev`. Complete only for `rev` at
 *   or above the last rev whose tombstones were pruned (the sync layer prunes
 *   at its synced rev). Rejects with `TypeError` unless `rev` is a
 *   non-negative integer.
 * @property {function(string, Object=): Promise<import('./search.js').GlobResult>} glob -
 *   `glob(pattern, { maxResults })`: the files whose path, relative to the
 *   root, matches a Git-style glob (see `vfs/glob.js`) over the whole path.
 *   A leading `/` is ignored. Files only, sorted by the UTF-8 bytes of the
 *   path, at most `maxResults` (default 1,000) with `truncated` set when
 *   more matched. Reads no blob. Rejects with `TypeError` for a non-string
 *   pattern or a `maxResults` that isn't a positive integer, and `EINVAL`
 *   (`'bad-pattern'`, with `data.pattern`) for an empty pattern, one over
 *   4,096 UTF-16 code units, an unterminated `[`, or a trailing lone `\`.
 * @property {function(string, Object=): Promise<import('./search.js').GrepResult>} grep -
 *   `grep(pattern, { path, glob, ignoreCase, fixedStrings, maxMatches,
 *   maxBytes, maxFileBytes })`: the lines matching a JavaScript `RegExp`
 *   (compiled with `u`, plus `i` with `ignoreCase`; a literal with
 *   `fixedStrings`) in the files at or below `path` (default `'/'`) whose
 *   root-relative path matches `glob`. Files in UTF-8 byte order of the
 *   path, lines in file order. Skips files over `maxFileBytes` (default
 *   1 MiB) without reading them, and binary files (a NUL in the first 8,000
 *   bytes). Stops at `maxMatches` (default 200) matching lines or before
 *   reading more than `maxBytes` (default 32 MiB), with `truncatedBy` set.
 *   See `grepFiles` in `vfs/search.js`. Rejects with `TypeError` for a bad
 *   option, `EINVAL` (`'bad-pattern'`) for a bad pattern or glob, and
 *   `ENOENT` or `ENOTDIR` for a missing `path`.
 */

/**
 * The change-tracking report. To bring a copy of the files at rev `since`
 * up to date: remove every `removed` path and everything below it, then set
 * every `changed` file, and every file now below a `changed` directory, to
 * its current oid. A changed directory was created or moved.
 * @typedef {Object} VfsChanges
 * @property {number} rev - The current rev
 * @property {Array<{path: string, rev: number}>} removed - Paths that
 *   stopped existing (one per `rm`, the source of each `rename`), ordered by
 *   rev
 * @property {Array<{path: string, type: string, oid: (string|null), size: number, rev: number, isExecutable: boolean}>} changed -
 *   Nodes created, rewritten or moved, at their current paths, ordered by
 *   rev and then inode
 */

// WARNING: an HTTP layer that caps upload bodies at this size duplicates
// it (workspace/README.md, "Serving over HTTP"); keep them equal.
const DEFAULT_MAX_FILE_SIZE = 16 * 1024 * 1024;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();


/**
 * Creates a virtual file system over Durable Object SQLite, creating or
 * upgrading its `vfs_` tables. File bytes are written as git blobs through
 * `options.objects`. Several instances over one storage share all state; the
 * VFS keeps no cache. Every method is async and every mutation is one
 * transaction that bumps `rev` once, or not at all when nothing changes.
 * Paths are absolute and canonicalized; a bad path rejects with `EINVAL`.
 * @param {SqliteStorage} storage - The Durable Object's `ctx.storage`
 * @param {Object} options
 * @param {import('../git/stores/store-types.js').ObjectStore} options.objects -
 *   Where file bytes are stored, normally the same store the git repo uses
 * @param {number} [options.maxFileSize=16777216] - Largest file `writeFile`
 *   accepts, in bytes; a positive integer
 * @param {function(): number} [options.now] - Returns milliseconds since the
 *   epoch; defaults to `Date.now()`
 * @returns {VirtualFileSystem}
 * @throws {TypeError} When `storage`, `objects`, `maxFileSize` or `now` is
 *   invalid. Every method rejects with `TypeError` for a non-string path.
 * @throws {import('./errors.js').VfsError} `ENOTSUP` (`'schema-too-new'`)
 *   when the database was written by newer code. Methods reject with
 *   `VfsError` as documented on {@link VirtualFileSystem}.
 */
export function createVirtualFileSystem(storage, options) {
    const {
        objects,
        maxFileSize = DEFAULT_MAX_FILE_SIZE,
        now = () => Date.now(),
    } = options ?? {};

    if (typeof storage?.sql?.exec !== 'function' || typeof storage.transactionSync !== 'function') {
        throw new TypeError('storage must provide sql.exec() and transactionSync()');
    }
    if (typeof objects?.read !== 'function' || typeof objects.write !== 'function') {
        throw new TypeError('options.objects must be an ObjectStore');
    }
    if (!Number.isInteger(maxFileSize) || maxFileSize < 1) {
        throw new TypeError('options.maxFileSize must be a positive integer');
    }
    if (typeof now !== 'function') {
        throw new TypeError('options.now must be a function');
    }

    openVfsSchema(storage, { now });

    const { sql } = storage;

    function toTarget(syscall, path) {
        return createTarget(syscall, canonicalizePath(path, syscall));
    }

    // Every rename error reports both paths, including a bad destination's.
    function toRenameTargets(from, to) {
        let source = null;
        try {
            source = canonicalizePath(from, 'rename');
            const destination = canonicalizePath(to, 'rename');
            return [
                createTarget('rename', source, destination.path),
                createTarget('rename', destination),
            ];
        } catch (error) {
            if (error.name !== 'VfsError') {
                throw error;
            }
            throw new VfsError(error.code, { syscall: 'rename', path: source?.path ?? from, dest: to, data: error.data });
        }
    }

    function transact(fn) {
        return storage.transactionSync(() => fn(createTransactionContext(storage, now())));
    }

    return {
        async readFile(path, readOptions) {
            const { encoding } = readOptions ?? {};
            if (encoding !== undefined && encoding !== 'utf8') {
                throw new TypeError('encoding must be undefined or \'utf8\'');
            }

            const target = toTarget('readFile', path);
            const { oid } = resolveFile(sql, target);

            const object = await objects.read(oid);
            if (object === null) {
                throw createError('EIO', target, { reason: 'missing-blob', oid });
            }
            if (object.type !== 'blob') {
                throw createError('EIO', target, { reason: 'not-a-blob', oid });
            }

            return encoding === 'utf8' ? textDecoder.decode(object.data) : object.data;
        },

        async writeFile(path, data, writeOptions) {
            const { overwrite = true } = writeOptions ?? {};

            if (typeof data !== 'string' && !(data instanceof Uint8Array)) {
                throw new TypeError('data must be a string or a Uint8Array');
            }
            if (typeof overwrite !== 'boolean') {
                throw new TypeError('overwrite must be a boolean');
            }

            const target = toTarget('writeFile', path);
            const bytes = typeof data === 'string' ? textEncoder.encode(data) : data;

            if (bytes.length > maxFileSize) {
                throw createError('EFBIG', target, { size: bytes.length, maxFileSize });
            }

            // Fail the common errors before writing a blob that nothing
            // would reference.
            resolveFileToWrite(sql, target, overwrite);

            const oid = await objects.write('blob', bytes);

            // The tree may have changed during the await, so both checks run
            // again. A throw here leaves the blob unreferenced until an
            // object-store prune (such as the workspace's) removes it.
            transact((context) => {
                resolveFileToWrite(context.sql, target, overwrite);
                setFile(context, target, oid, bytes.length);
            });
        },

        async setExecutable(path, isExecutable) {
            if (typeof isExecutable !== 'boolean') {
                throw new TypeError('isExecutable must be a boolean');
            }

            const target = toTarget('setExecutable', path);

            transact((context) => setExecutableFlag(context, target, isExecutable));
        },

        async mkdir(path, mkdirOptions) {
            const { recursive = false } = mkdirOptions ?? {};
            const target = toTarget('mkdir', path);

            transact((context) => makeDirectory(context, target, recursive === true));
        },

        async readdir(path, readdirOptions) {
            const { withFileTypes = false } = readdirOptions ?? {};
            const entries = listDirectory(sql, toTarget('readdir', path));

            return withFileTypes === true ? entries : entries.map((entry) => entry.name);
        },

        async rm(path, rmOptions) {
            const { recursive = false } = rmOptions ?? {};
            const target = toTarget('rm', path);

            transact((context) => removeEntry(context, target, recursive === true));
        },

        async rename(from, to) {
            const [ source, destination ] = toRenameTargets(from, to);

            transact((context) => moveEntry(context, source, destination));
        },

        async changesSince(since) {
            if (!Number.isInteger(since) || since < 0) {
                throw new TypeError('rev must be a non-negative integer');
            }
            return listChanges(sql, since);
        },

        async glob(pattern, globOptions) {
            return globFiles(sql, pattern, globOptions);
        },

        async grep(pattern, grepOptions) {
            return grepFiles(sql, objects, pattern, grepOptions);
        },

        async stat(path) {
            const node = resolveExisting(sql, toTarget('stat', path));

            return {
                type: node.type,
                inode: node.inode,
                size: node.size,
                mtime: node.mtime,
                rev: node.rev,
                oid: node.oid,
                isExecutable: node.executable === 1,
            };
        },
    };
}
