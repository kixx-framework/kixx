import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import {
    AssertionError,
    isUndefined,
    isBoolean,
    isString,
    isNonEmptyString,
    isPlainObject,
    assert,
    assertNonEmptyString,
} from '../../../../../kixx/assertions/mod.js';
import { OperationalError } from '../../../../../kixx/errors/mod.js';
import { generateShortId } from '../../../../../kixx/utils/crypto.js';
import { assertValidBody, assertValidKey } from '../../../lib/object-store/validate-arguments.js';

/**
 * @typedef {import('../../../../../kixx/context/request-context.js').default} RequestContext
 * @typedef {import('../../../lib/object-store/object-store-interface.js').ObjectMeta} ObjectMeta
 * @typedef {import('../../../lib/object-store/object-store-interface.js').ObjectBody} ObjectBody
 * @typedef {import('../../../lib/object-store/object-store-interface.js').ObjectList} ObjectList
 */

// A bucket name or filesystem directory segment is restricted to a conservative
// filename-safe set so it maps onto a single directory without traversal.
const SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

// The values `list()` may be asked to populate beyond the guaranteed fields.
const INCLUDABLE_FIELDS = [ 'contentType', 'customMetadata' ];

const DEFAULT_LIST_LIMIT = 1000;
const MAX_LIST_LIMIT = 1000;

// Subdirectory of the object root that holds the SQLite manifest and staged
// temp files. Dot-prefixed so it never collides with a configured bucket
// directory (bucket names reject a leading dot).
const MANIFEST_FILENAME = '.manifest.sqlite';
const TEMP_DIRNAME = '.tmp';

// How long a write blocks waiting for another process's lock before SQLite
// raises SQLITE_BUSY. The manifest is shared across processes on the machine, so
// the busy timeout lets a contended writer retry rather than fail immediately.
const BUSY_TIMEOUT_MS = 5000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Node.js filesystem-backed object store.
 *
 * The Node.js port of the object store contract. Object bytes are stored as files
 * under `root/<bucket-directory>/<key>`, and per-object metadata
 * (`content_type`, `etag`, `content_length`, `uploaded`, `custom_metadata`) lives
 * in a SQLite manifest keyed by `(bucket, key)`, because a plain filesystem
 * cannot hold content type or custom metadata. The manifest is the authoritative
 * index: `head()` and `list()` read only the manifest, and `get()` consults the
 * manifest before opening the body file.
 *
 * Writes avoid exposing partial state: the body is streamed to a temp file while
 * its bytes are hashed and counted, and the temp file is fsynced. Then, in one
 * synchronous transaction under the manifest's write lock, the manifest row is
 * upserted and the temp file is atomically renamed into place, just before the
 * commit. A failed row write touches no file, and a failed rename rolls the row
 * back, so either leaves the stored object as it was. Only a commit that fails, or
 * a crash, after the rename is exposed: a new object's file is then a benign
 * orphan (no manifest row, so it is invisible to the store), but an overwritten
 * object has its new bytes under its old metadata until it is stored again.
 * `delete()` removes the row and then the body file in one such transaction, and
 * touches no file when there was no row. A failed removal rolls the row back. A
 * crash after the removal and before the commit leaves a row without its file;
 * deleting the object again clears it.
 *
 * The object root and bucket allow-list are resolved from immutable application
 * config during plugin registration and passed into the constructor. The
 * manifest connection is opened lazily in WAL mode with a busy timeout so
 * concurrent writers from other processes retry instead of failing with
 * `SQLITE_BUSY`. Body bytes never pass through SQLite, so only metadata writes
 * serialize on the manifest.
 *
 * Reads are read-after-write consistent on the local machine, satisfying the
 * contract's strong-consistency guarantee.
 *
 * @implements {import('../../../lib/object-store/object-store-interface.js').ObjectStoreInterface}
 * @see ObjectStore in ../../cloudflare/lib/object-store.js for the Cloudflare R2 implementation
 */
export default class ObjectStore {

    #logger = null;

    #database = null;
    #ownsDatabase = false;
    #root = null;
    #buckets = null;
    #manifestPath = null;
    #tempDirectory = null;
    #sqliteOptions = null;

    #directoriesReady = false;
    #prepared = false;
    #closed = false;

    /**
     * @param {Object} options - Store configuration
     * @param {import('../../../../../kixx/logger/logger.js').default} options.logger - Root logger used to create an ObjectStore child logger
     * @param {string} options.path - Object root directory
     * @param {Object} options.buckets - Bucket allow-list (`{ [bucketName]: { directory } }`)
     * @param {Object} [options.sqliteOptions] - Options forwarded to the `DatabaseSync` constructor when opening the manifest
     * @param {import('node:sqlite').DatabaseSync} [options.database] - Pre-opened manifest connection to use instead of opening one
     * @param {boolean} [options.ownsDatabase] - Whether `close()` should close the connection. Defaults to false when
     *   `database` is supplied and true otherwise.
     * @throws {AssertionError} When logger, path, or buckets are missing or invalid
     */
    constructor(options) {
        const {
            logger,
            path: root,
            buckets,
            sqliteOptions,
            database,
            ownsDatabase,
        } = options ?? {};

        assert(logger, 'ObjectStore requires a logger');
        assertNonEmptyString(root, 'ObjectStore requires a path');
        assert(isPlainObject(buckets), 'ObjectStore requires buckets');

        if (database) {
            // An injected connection is owned by the caller unless explicitly claimed.
            this.#database = database;
            this.#ownsDatabase = isBoolean(ownsDatabase) ? ownsDatabase : false;
        } else {
            this.#ownsDatabase = isBoolean(ownsDatabase) ? ownsDatabase : true;
        }

        this.#root = root;
        this.#buckets = this.#resolveBuckets(root, buckets);
        this.#manifestPath = path.join(root, MANIFEST_FILENAME);
        this.#tempDirectory = path.join(root, TEMP_DIRNAME);
        this.#sqliteOptions = sqliteOptions ?? {};
        this.#logger = logger.createChild('ObjectStore');
    }

    /**
     * Stores a body under `bucket`/`key`, creating or overwriting any existing
     * object.
     *
     * @param {RequestContext} _context - Request context accepted for store interface compatibility
     * @param {string} bucket - Configured bucket name
     * @param {string} key - Object key
     * @param {ReadableStream|ArrayBuffer|ArrayBufferView|string|Blob} body - Object body; must be non-null
     * @param {import('../../../lib/object-store/object-store-interface.js').ObjectPutOptions} [options] - Write options
     * @returns {Promise<ObjectMeta>} Metadata for the stored object
     * @throws {AssertionError} When the bucket, key, body, or options are invalid
     * @throws {OperationalError} With code `ObjectContentLengthMismatch` when the body has another length than
     *   `options.contentLength`; with code `ObjectKeyConflict` when a stored key and this one can't both be files;
     *   otherwise when the file system or the manifest fails
     */
    async put(_context, bucket, key, body, options) {
        const bucketDirectory = this.#resolveBucketDirectory(bucket);
        assertValidKey(key);

        const expectedContentLength = options?.contentLength;
        assertValidBody(body, expectedContentLength);

        const contentType = this.#resolveContentType(options);
        const customMetadata = this.#resolveCustomMetadata(options);

        let readable;
        if (body instanceof ReadableStream) {
            readable = Readable.fromWeb(body);
        } else if (body instanceof Blob) {
            readable = Readable.fromWeb(body.stream());
        } else if (isString(body)) {
            // A single-element array yields the whole byte view as one stream
            // chunk; passing the typed array directly would stream it as bytes.
            readable = Readable.from([ textEncoder.encode(body) ]);
        } else if (body instanceof ArrayBuffer) {
            readable = Readable.from([ new Uint8Array(body) ]);
        } else {
            // Copy only the view's own region so unrelated bytes from a shared
            // buffer are not persisted.
            readable = Readable.from([ new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)) ]);
        }

        this.#logger.debug('put() writing object', { bucket, key });

        const db = this.#getDatabase();
        const filePath = this.#resolveFilePath(bucketDirectory, key);

        // Stage the body to a temp file, hashing and counting as it streams.
        const { tempPath, etag, contentLength } = await this.#writeBodyToTemp(
            readable,
            expectedContentLength,
        );

        const uploaded = Date.now();
        try {
            // The check, the row, and the rename are one step to every other
            // writer, in this process or another. Nothing here may await.
            this.#runExclusive(db, () => {
                this.#assertNoKeyConflict(db, bucket, key);

                db.prepare(`
                    INSERT INTO objects (bucket, key, folded_key, content_type, etag, content_length, uploaded, custom_metadata)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(bucket, key) DO UPDATE SET
                        content_type = excluded.content_type,
                        etag = excluded.etag,
                        content_length = excluded.content_length,
                        uploaded = excluded.uploaded,
                        custom_metadata = excluded.custom_metadata
                `).run(
                    bucket,
                    key,
                    foldKey(key),
                    contentType ?? null,
                    etag,
                    contentLength,
                    uploaded,
                    isUndefined(customMetadata) ? null : JSON.stringify(customMetadata),
                );

                // Last, because a rollback can't undo a rename.
                fs.mkdirSync(path.dirname(filePath), { recursive: true });
                fs.renameSync(tempPath, filePath);
            });
        } catch (cause) {
            await this.#unlinkQuietly(tempPath);
            if (cause.code === 'ObjectKeyConflict') {
                throw cause;
            }
            throw new OperationalError(
                `ObjectStore failed to store object "${ bucket }/${ key }"`,
                { cause },
            );
        }

        return {
            key,
            contentType,
            contentLength,
            etag,
            uploaded: new Date(uploaded),
            customMetadata,
        };
    }

    /**
     * Retrieves the object body and metadata for `bucket`/`key`.
     *
     * @param {RequestContext} _context - Request context accepted for store interface compatibility
     * @param {string} bucket - Configured bucket name
     * @param {string} key - Object key
     * @returns {Promise<ObjectBody|null>} The object body and metadata, or null when absent
     * @throws {AssertionError} When the bucket or key is invalid
     */
    async get(_context, bucket, key) {
        const bucketDirectory = this.#resolveBucketDirectory(bucket);
        assertValidKey(key);
        this.#logger.debug('get() loading object', { bucket, key });

        const db = this.#getDatabase();
        const row = this.#readRow(db, bucket, key);

        if (!row) {
            return null;
        }

        const filePath = this.#resolveFilePath(bucketDirectory, key);

        let nodeStream;
        try {
            // The manifest is authoritative; a missing body file means the store is
            // in an inconsistent state, surfaced as an operational failure.
            await fsp.stat(filePath);
            nodeStream = fs.createReadStream(filePath);
        } catch (cause) {
            throw new OperationalError(
                `ObjectStore could not open the body for "${ bucket }/${ key }"`,
                { cause },
            );
        }

        const meta = this.#rowToMeta(row);
        meta.body = Readable.toWeb(nodeStream);
        return meta;
    }

    /**
     * Retrieves only the metadata for `bucket`/`key`, without the body.
     *
     * @param {RequestContext} _context - Request context accepted for store interface compatibility
     * @param {string} bucket - Configured bucket name
     * @param {string} key - Object key
     * @returns {Promise<ObjectMeta|null>} The object metadata, or null when absent
     * @throws {AssertionError} When the bucket or key is invalid
     */
    async head(_context, bucket, key) {
        this.#resolveBucketDirectory(bucket);
        assertValidKey(key);
        this.#logger.debug('head() loading metadata', { bucket, key });

        const db = this.#getDatabase();
        const row = this.#readRow(db, bucket, key);

        return row ? this.#rowToMeta(row) : null;
    }

    /**
     * Deletes `bucket`/`key`. Resolves with no value, and deleting an absent key
     * is a successful no-op.
     *
     * @param {RequestContext} _context - Request context accepted for store interface compatibility
     * @param {string} bucket - Configured bucket name
     * @param {string} key - Object key
     * @returns {Promise<void>}
     * @throws {AssertionError} When the bucket or key is invalid
     */
    async delete(_context, bucket, key) {
        const bucketDirectory = this.#resolveBucketDirectory(bucket);
        assertValidKey(key);
        this.#logger.debug('delete() removing object', { bucket, key });

        const db = this.#getDatabase();
        const filePath = this.#resolveFilePath(bucketDirectory, key);

        try {
            // One step to every other writer. Nothing here may await.
            this.#runExclusive(db, () => {
                const { changes } = db.prepare('DELETE FROM objects WHERE bucket = ? AND key = ?').run(bucket, key);

                // The path of a key that isn't stored may be another object's
                // file, where the file system ignores letter case, or a
                // directory that holds others.
                if (changes > 0) {
                    fs.rmSync(filePath, { force: true });
                    this.#removeEmptyDirectories(bucketDirectory, path.dirname(filePath));
                }
            });
        } catch (cause) {
            throw new OperationalError(
                `ObjectStore failed to delete object "${ bucket }/${ key }"`,
                { cause },
            );
        }
    }

    /**
     * Lists objects in `bucket`, ordered lexicographically by key.
     *
     * @param {RequestContext} _context - Request context accepted for store interface compatibility
     * @param {string} bucket - Configured bucket name
     * @param {import('../../../lib/object-store/object-store-interface.js').ObjectListOptions} [options] - List options
     * @returns {Promise<ObjectList>} A keyset-paginated page of objects
     * @throws {AssertionError} When the bucket or options are invalid
     */
    async list(_context, bucket, options) {
        this.#resolveBucketDirectory(bucket);
        const {
            prefix,
            cursor,
            limit,
            delimiter,
            include: requestedInclude,
        } = options ?? {};

        if (!isUndefined(prefix)) {
            assert(isString(prefix), 'ObjectStore list "prefix" must be a string when provided');
        }
        if (!isUndefined(delimiter)) {
            assertNonEmptyString(delimiter, 'ObjectStore list "delimiter" must be a non-empty string when provided');
        }

        let resolvedLimit = DEFAULT_LIST_LIMIT;
        if (!isUndefined(limit)) {
            assert(
                Number.isInteger(limit) && limit > 0,
                'ObjectStore list "limit" must be a positive integer',
            );
            resolvedLimit = Math.min(limit, MAX_LIST_LIMIT);
        }

        const include = { contentType: false, customMetadata: false };
        if (!isUndefined(requestedInclude)) {
            assert(Array.isArray(requestedInclude), 'ObjectStore list "include" must be an array when provided');
            for (const field of requestedInclude) {
                assert(
                    INCLUDABLE_FIELDS.includes(field),
                    `ObjectStore list "include" must contain only ${ INCLUDABLE_FIELDS.join(', ') }`,
                );
                include[field] = true;
            }
        }

        const resolvedPrefix = prefix ?? '';
        const resolvedDelimiter = isUndefined(delimiter) ? null : delimiter;
        const startAfter = isUndefined(cursor) ? null : decodeCursor(cursor);

        this.#logger.debug('list() listing objects', {
            bucket,
            prefix: resolvedPrefix,
            delimiter: resolvedDelimiter,
        });

        const db = this.#getDatabase();

        // The query path is synchronous SQLite work; the async signature keeps the
        // method portable with the streaming adapters.
        try {
            return resolvedDelimiter
                ? this.#listGrouped(db, bucket, {
                    prefix: resolvedPrefix,
                    delimiter: resolvedDelimiter,
                    limit: resolvedLimit,
                    include,
                    startAfter,
                })
                : this.#listSimple(db, bucket, {
                    prefix: resolvedPrefix,
                    limit: resolvedLimit,
                    include,
                    startAfter,
                });
        } catch (cause) {
            throw new OperationalError(
                `ObjectStore failed to list objects in bucket "${ bucket }"`,
                { cause },
            );
        }
    }

    /**
     * Releases the SQLite manifest connection when the store owns it. Safe to call
     * more than once.
     *
     * @returns {void}
     */
    close() {
        if (this.#closed) {
            return;
        }
        this.#closed = true;

        if (this.#ownsDatabase && this.#database) {
            this.#database.close();
        }
        this.#database = null;
        this.#prepared = false;
    }

    // Lists objects without delimiter grouping, paginating with a single
    // keyset query that over-fetches by one row to detect truncation.
    #listSimple(db, bucket, args) {
        const { prefix, limit, include, startAfter } = args;

        const rows = this.#queryListBatch(db, bucket, prefix, startAfter, limit + 1);
        const truncated = rows.length > limit;
        const page = truncated ? rows.slice(0, limit) : rows;

        return {
            objects: page.map((row) => this.#rowToListEntry(row, include)),
            truncated,
            cursor: truncated ? encodeCursor(page[page.length - 1].key) : undefined,
            delimitedPrefixes: [],
        };
    }

    // Lists objects with delimiter grouping. Keys sharing a prefix up to the
    // delimiter collapse into a single common prefix that counts toward `limit`.
    // Rows are scanned in key order in batches; because group members are
    // contiguous, the cursor anchor naturally advances to the last key of the
    // current group as duplicate-group members are skipped, so a resumed page
    // never re-emits a common prefix.
    #listGrouped(db, bucket, args) {
        const { prefix, delimiter, limit, include, startAfter } = args;

        const objects = [];
        const delimitedPrefixes = [];
        const seenPrefixes = new Set();
        let entryCount = 0;
        let lastAcceptedAnchor = null;
        let lowerBound = startAfter;
        let truncated = false;
        let cursor;
        let done = false;

        while (!done) {
            const rows = this.#queryListBatch(db, bucket, prefix, lowerBound, MAX_LIST_LIMIT);
            if (rows.length === 0) {
                break;
            }

            for (const row of rows) {
                const key = row.key;
                lowerBound = key;

                const remainder = key.slice(prefix.length);
                const delimiterIndex = remainder.indexOf(delimiter);

                if (delimiterIndex === -1) {
                    // A plain object entry (no delimiter after the prefix).
                    if (entryCount === limit) {
                        truncated = true;
                        cursor = encodeCursor(lastAcceptedAnchor);
                        done = true;
                        break;
                    }
                    objects.push(this.#rowToListEntry(row, include));
                    entryCount += 1;
                    lastAcceptedAnchor = key;
                    continue;
                }

                const commonPrefix = prefix + remainder.slice(0, delimiterIndex + delimiter.length);
                if (seenPrefixes.has(commonPrefix)) {
                    // Still inside an already-emitted group: extend the anchor so a
                    // resumed page starts past the whole group.
                    lastAcceptedAnchor = key;
                    continue;
                }

                if (entryCount === limit) {
                    truncated = true;
                    cursor = encodeCursor(lastAcceptedAnchor);
                    done = true;
                    break;
                }
                seenPrefixes.add(commonPrefix);
                delimitedPrefixes.push(commonPrefix);
                entryCount += 1;
                lastAcceptedAnchor = key;
            }

            // A short batch means the bucket is exhausted for this prefix.
            if (!done && rows.length < MAX_LIST_LIMIT) {
                done = true;
            }
        }

        return {
            objects,
            truncated,
            cursor,
            delimitedPrefixes,
        };
    }

    // One batch of rows in key order. SQLite compares keys byte by byte, so the
    // prefix is a range of keys, and its match is exact, letter case included.
    #queryListBatch(db, bucket, prefix, lowerBound, batchSize) {
        const conditions = [ 'bucket = ?' ];
        const params = [ bucket ];
        if (prefix) {
            conditions.push('key >= ?');
            params.push(prefix);

            const upperBound = getPrefixUpperBound(prefix);

            if (upperBound) {
                conditions.push('key < ?');
                params.push(upperBound);
            }
        }
        if (lowerBound !== null) {
            conditions.push('key > ?');
            params.push(lowerBound);
        }
        params.push(batchSize);

        return db.prepare(`
            SELECT key, content_type, etag, content_length, uploaded, custom_metadata
            FROM objects
            WHERE ${ conditions.join(' AND ') }
            ORDER BY key ASC
            LIMIT ?
        `).all(...params);
    }

    #readRow(db, bucket, key) {
        try {
            return db
                .prepare('SELECT key, content_type, etag, content_length, uploaded, custom_metadata FROM objects WHERE bucket = ? AND key = ?')
                .get(bucket, key);
        } catch (cause) {
            throw new OperationalError(
                `ObjectStore failed to read metadata for "${ bucket }/${ key }"`,
                { cause },
            );
        }
    }

    /**
     * Refuses a key that can't be a file beside the stored ones. A file and a
     * directory can't share a name, and on many file systems two names that
     * differ only by case, or by how Unicode writes a character, are one. The
     * answer is the same on every file system, so a site behaves on a Linux
     * host as it does on a laptop.
     * @throws {OperationalError} With code `ObjectKeyConflict`
     */
    #assertNoKeyConflict(db, bucket, key) {
        const foldedKey = foldKey(key);
        const segments = foldedKey.split('/');

        // The key itself, then every directory above it.
        const paths = segments.map((_, index) => segments.slice(0, index + 1).join('/'));

        // "0" is the character after "/", so the range is every key under this one.
        const row = db.prepare(`
            SELECT key FROM objects
            WHERE bucket = ? AND key <> ?
                AND (folded_key IN (${ paths.map(() => '?').join(', ') }) OR (folded_key > ? AND folded_key < ?))
            LIMIT 1
        `).get(bucket, key, ...paths, `${ foldedKey }/`, `${ foldedKey }0`);

        if (row) {
            throw new OperationalError(
                `ObjectStore can't store "${ bucket }/${ key }" beside the stored key "${ row.key }"`,
                { code: 'ObjectKeyConflict' },
            );
        }
    }

    // Runs a synchronous function while this connection holds the manifest's
    // one write lock.
    #runExclusive(db, fn) {
        db.exec('BEGIN IMMEDIATE');

        try {
            fn();
            db.exec('COMMIT');
        } catch (error) {
            try {
                db.exec('ROLLBACK');
            } catch {
                // SQLite ends the transaction itself on some errors, a full disk
                // among them. The first error is the one to report.
            }
            throw error;
        }
    }

    // An empty directory would keep its name from becoming a key.
    #removeEmptyDirectories(bucketDirectory, directory) {
        for (let current = directory; current !== bucketDirectory; current = path.dirname(current)) {
            try {
                fs.rmdirSync(current);
            } catch {
                // It holds other objects, or is already gone.
                return;
            }
        }
    }

    #rowToMeta(row) {
        return {
            key: row.key,
            contentType: isNonEmptyString(row.content_type) ? row.content_type : undefined,
            contentLength: row.content_length,
            etag: row.etag,
            uploaded: new Date(row.uploaded),
            customMetadata: this.#decodeCustomMetadata(row.custom_metadata),
        };
    }

    #rowToListEntry(row, include) {
        const entry = {
            key: row.key,
            contentLength: row.content_length,
            etag: row.etag,
            uploaded: new Date(row.uploaded),
        };
        if (include.contentType && isNonEmptyString(row.content_type)) {
            entry.contentType = row.content_type;
        }
        if (include.customMetadata) {
            const customMetadata = this.#decodeCustomMetadata(row.custom_metadata);
            if (!isUndefined(customMetadata)) {
                entry.customMetadata = customMetadata;
            }
        }
        return entry;
    }

    #decodeCustomMetadata(text) {
        if (!isNonEmptyString(text)) {
            return undefined;
        }
        try {
            return JSON.parse(text);
        } catch (cause) {
            // Custom metadata is written by this store, so a parse failure is a
            // manifest corruption rather than a recoverable condition.
            throw new OperationalError('ObjectStore manifest holds invalid custom metadata JSON', { cause });
        }
    }

    #resolveContentType(options) {
        const contentType = options?.contentType;
        if (isUndefined(contentType)) {
            return undefined;
        }
        assertNonEmptyString(contentType, 'ObjectStore "contentType" must be a non-empty string when provided');
        return contentType;
    }

    #resolveCustomMetadata(options) {
        const customMetadata = options?.customMetadata;
        if (isUndefined(customMetadata)) {
            return undefined;
        }
        assert(isPlainObject(customMetadata), 'ObjectStore "customMetadata" must be a plain object when provided');
        for (const value of Object.values(customMetadata)) {
            assert(isString(value), 'ObjectStore "customMetadata" values must be strings');
        }
        // None and an empty map are the same, as on R2.
        return Object.keys(customMetadata).length > 0 ? customMetadata : undefined;
    }

    // Streams the body to a uniquely named temp file in the object root, hashing
    // and counting bytes as it goes, then fsyncs the file. Returns the temp path
    // for the caller to rename into place or clean up.
    async #writeBodyToTemp(readable, expectedContentLength) {
        const tempPath = path.join(this.#tempDirectory, generateShortId());

        const hash = createHash('sha256');
        let contentLength = 0;

        try {
            await pipeline(
                readable,
                async function* hashAndCount(source) {
                    for await (const chunk of source) {
                        hash.update(chunk);
                        contentLength += chunk.length;
                        if (!isUndefined(expectedContentLength) && contentLength > expectedContentLength) {
                            throw new OperationalError(
                                `ObjectStore body exceeds declared content length ${ expectedContentLength }`,
                                { code: 'ObjectContentLengthMismatch' },
                            );
                        }
                        yield chunk;
                    }
                },
                fs.createWriteStream(tempPath),
            );

            if (!isUndefined(expectedContentLength) && contentLength !== expectedContentLength) {
                throw new OperationalError(
                    `ObjectStore body ended before declared content length ${ expectedContentLength }`,
                    { code: 'ObjectContentLengthMismatch' },
                );
            }

            // fsync the staged bytes before the rename so a crash cannot leave a
            // renamed-but-empty file visible to readers.
            const handle = await fsp.open(tempPath, 'r+');
            try {
                await handle.sync();
            } finally {
                await handle.close();
            }
        } catch (cause) {
            await this.#unlinkQuietly(tempPath);
            if (cause.code === 'ObjectContentLengthMismatch') {
                throw cause;
            }
            throw new OperationalError('ObjectStore failed to stage the object body', { cause });
        }

        return { tempPath, etag: hash.digest('hex'), contentLength };
    }

    async #unlinkQuietly(filePath) {
        try {
            await fsp.unlink(filePath);
        } catch {
            // Best-effort cleanup; the file may never have been created.
        }
    }

    #resolveFilePath(bucketDirectory, key) {
        const filePath = path.join(bucketDirectory, ...key.split('/'));
        // Defense in depth: even though key validation rejects traversal segments,
        // confirm the resolved path stays inside the bucket directory.
        const root = bucketDirectory + path.sep;
        if (filePath !== bucketDirectory && !filePath.startsWith(root)) {
            throw new AssertionError(`ObjectStore key "${ key }" resolves outside its bucket directory`);
        }
        return filePath;
    }

    /**
     * Resolves the configured directory for a bucket.
     * @param {string} bucket - Configured bucket name
     * @returns {string} Absolute bucket directory
     * @throws {AssertionError} When the bucket is unknown
     */
    #resolveBucketDirectory(bucket) {
        assertNonEmptyString(bucket, 'ObjectStore bucket must be a non-empty string');
        const directory = this.#buckets.get(bucket);
        assert(directory, `ObjectStore bucket "${ bucket }" is not configured`);
        return directory;
    }

    /**
     * Returns the manifest connection, opening and preparing the schema on first use.
     * @returns {import('node:sqlite').DatabaseSync} The prepared connection
     * @throws {AssertionError} When the store has been closed
     */
    #getDatabase() {
        if (this.#closed) {
            throw new AssertionError('ObjectStore has been closed');
        }

        if (!this.#directoriesReady) {
            this.#ensureStoreDirectories();
            this.#directoriesReady = true;
        }

        try {
            if (!this.#database) {
                this.#database = new DatabaseSync(this.#manifestPath, this.#sqliteOptions);
            }
            if (!this.#prepared) {
                this.#prepareDatabase(this.#database);
                this.#prepared = true;
            }
        } catch (cause) {
            throw new OperationalError(`ObjectStore failed to open its manifest under ${ this.#root }`, { cause });
        }

        return this.#database;
    }

    #prepareDatabase(db) {
        // First, because WAL mode needs a lock another process may hold.
        db.exec(`PRAGMA busy_timeout = ${ BUSY_TIMEOUT_MS }`);

        // WAL lets readers proceed during a write and is the journaling mode
        // that makes concurrent multi-process access on local disk practical.
        db.exec('PRAGMA journal_mode = WAL');

        db.exec(`
            CREATE TABLE IF NOT EXISTS objects (
                bucket          TEXT NOT NULL,
                key             TEXT NOT NULL,
                folded_key      TEXT NOT NULL,
                content_type    TEXT,
                etag            TEXT NOT NULL,
                content_length  INTEGER NOT NULL,
                uploaded        INTEGER NOT NULL,
                custom_metadata TEXT,
                PRIMARY KEY (bucket, key)
            )
        `);
        db.exec('CREATE UNIQUE INDEX IF NOT EXISTS objects_folded_key ON objects (bucket, folded_key)');

        this.#logger.debug('prepared object store manifest database');
    }

    #resolveBuckets(root, bucketsConfig) {
        const buckets = new Map();
        for (const [ name, conf ] of Object.entries(bucketsConfig)) {
            this.#assertSafeSegment(name, `ObjectStore bucket name "${ name }"`);
            const directoryName = (isPlainObject(conf) && isNonEmptyString(conf.directory))
                ? conf.directory
                : name;
            this.#assertSafeSegment(directoryName, `ObjectStore bucket directory "${ directoryName }"`);
            buckets.set(name, path.join(root, directoryName));
        }
        return buckets;
    }

    #ensureStoreDirectories() {
        // The root, temp, and bucket directories must exist before the manifest
        // is opened or a body is staged. Creation is idempotent.
        try {
            fs.mkdirSync(this.#tempDirectory, { recursive: true });
            for (const directory of this.#buckets.values()) {
                fs.mkdirSync(directory, { recursive: true });
            }
        } catch (cause) {
            throw new OperationalError(`Unable to create object store directory under ${ this.#root }`, { cause });
        }
    }

    #assertSafeSegment(segment, label) {
        assertNonEmptyString(segment, `${ label } must be a non-empty string`);
        if (segment === '.' || segment === '..' || !SAFE_SEGMENT_PATTERN.test(segment)) {
            throw new AssertionError(`${ label } must be a safe directory name`);
        }
    }

}

// One form for every key that names the same file on a file system that ignores
// letter case and Unicode normalization, as macOS's and Windows's do. Both case
// mappings are needed for characters such as "ẞ", "ß", and "ss".
function foldKey(key) {
    return key
        .normalize('NFD')
        .toLowerCase()
        .toUpperCase()
        .toLowerCase()
        .normalize('NFD')
        // A sigma at the end of a word has a lowercase form of its own.
        .replaceAll('ς', 'σ');
}

// The first key after every key that begins with the prefix, in SQLite's byte
// order: the prefix with its last character raised by one. Null when there is
// none.
function getPrefixUpperBound(prefix) {
    const codePoints = Array.from(prefix, (char) => char.codePointAt(0));

    while (codePoints.length > 0) {
        const last = codePoints.pop();

        if (last < 0x10FFFF) {
            // Surrogates are not characters.
            const next = last === 0xD7FF ? 0xE000 : last + 1;
            return String.fromCodePoint(...codePoints, next);
        }
    }

    return null;
}

// Cursors are opaque resume tokens: the last returned key encoded as URL-safe
// base64. btoa/atob operate on binary strings, so the key's UTF-8 bytes are
// mapped to and from a latin1 string around them.
function encodeCursor(key) {
    const bytes = textEncoder.encode(key);
    let binary = '';
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeCursor(cursor) {
    assertNonEmptyString(cursor, 'ObjectStore list "cursor" must be a non-empty string when provided');
    const base64 = cursor.replace(/-/g, '+').replace(/_/g, '/');

    let binary;
    try {
        binary = atob(base64);
    } catch {
        throw new AssertionError('ObjectStore list "cursor" is not a valid cursor');
    }

    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    const decoded = textDecoder.decode(bytes);
    if (decoded.length === 0) {
        throw new AssertionError('ObjectStore list "cursor" is not a valid cursor');
    }
    return decoded;
}
