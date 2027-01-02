import {
    AssertionError,
    isString,
    isBoolean,
    isPlainObject,
    isUndefined,
    isNonEmptyString,
    assert,
    assertArray,
    assertNonEmptyString,
} from '../../../../kixx/assertions/mod.js';
import InvalidCursorError from './invalid-cursor-error.js';
import { bytesToBase64Url, base64UrlToBytes } from '../../../../kixx/utils/base64url.js';


const TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;
// deno-lint-ignore no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1F]/; // eslint-disable-line no-control-regex
const CURSOR_RANGE_OPTION_KEYS = [
    'equalTo',
    'greaterThan',
    'greaterThanOrEqualTo',
    'lessThan',
    'lessThanOrEqualTo',
];
const SCAN_ORDER_BY_VALUES = new Set([ 'sortKey', 'createdAt' ]);
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_CURSOR_LENGTH = 2048;
const CURSOR_KEYS = [ 'id', 'key', 'scope' ];


/**
 * Highest-sorting sentinel character (U+FFFF) for upper-bounding sort key and
 * secondary index range queries.
 *
 * U+FFFF is a Unicode noncharacter — permanently guaranteed never to be
 * assigned — so it cannot collide with real document content. Both engines
 * compare sort keys and index values as UTF-8 bytes (SQLite BINARY collation),
 * where U+FFFF (EF BF BF) sorts above every Basic Multilingual Plane character
 * but below supplementary-plane characters (F0 ...). The bound is therefore
 * exhaustive only when key content is known to be BMP-only (ASCII identifiers,
 * DNS labels, ISO timestamps, etc.).
 *
 * No lower-bound counterpart exists because the minimal key under a prefix is
 * the bare prefix itself, directly expressible as `greaterThanOrEqualTo`.
 * @type {string}
 */
export const MAX_SORT_KEY_CHAR = '\uFFFF';


/**
 * Validating facade for a configured document store engine.
 *
 * The store enforces the public document contract shared by collection callers:
 * document `type` values must be identifier-like strings, document `id` values
 * must be non-empty strings without control characters, and optional `sortKey`
 * values must be strings. `scan()` orders documents by sort key or by their
 * store-assigned creation time. `initialize()` must be called before the store is
 * used. Secondary indexes are declared with `defineIndexes()` before the first
 * operation.
 *
 * Pagination cursors exposed by `scan()` and `query()` are opaque but
 * unsigned position tokens: base64url-encoded JSON holding the last returned
 * row's ordering value (`key`), its `id`, and the scope of the query that
 * issued it. A cursor carries no query parameter the store trusts. The type,
 * index, ordering, direction, and range always come from the call, and the
 * engine binds `key` and `id` as parameters of its keyset clause, so a forged
 * cursor can only move the start position inside the caller's own query. The
 * facade decodes every cursor strictly and compares its scope with the call's;
 * a malformed cursor, or one issued for a different query, rejects with
 * `InvalidCursorError` (HTTP 400) before the engine is called.
 *
 * @see DocumentStoreEngineInterface in ./document-store-engine-interface.js for the engine contract
 * @see DocumentStoreEngine in ../../adapters/cloudflare/lib/document-store-engine.js for the Cloudflare D1 implementation
 * @see DocumentStoreEngine in ../../adapters/node/lib/document-store-engine.js for the Node.js SQLite implementation
 */
export default class DocumentStore {

    #logger;
    #engine;
    #indexes = [];
    #indexesHandedOff = false;

    /**
     * @param {Object} options
     * @param {import('../../../../kixx/logger/logger.js').default} options.logger - Root logger used to create a DocumentStore child logger
     * @throws {AssertionError} When logger is not provided
     */
    constructor(options) {
        const { logger } = options ?? {};
        assert(logger, 'DocumentStore requires a logger');
        this.#logger = logger.createChild('DocumentStore');
    }

    /**
     * Sets the engine this store runs on. Call it once.
     *
     * Secondary indexes are declared separately with `defineIndexes()`, before
     * or after this call, and reach the engine on the store's first operation.
     *
     * @param {Object} config - Store configuration
     * @param {Object} config.engine - DocumentStoreEngineInterface-compatible engine
     * @returns {void}
     * @throws {AssertionError} When the engine is missing or the store is already initialized
     */
    initialize(config) {
        const { engine } = config ?? {};
        assert(engine, 'DocumentStore#initialize() requires a DocumentStoreEngine as "engine"');

        if (this.#engine) {
            throw new AssertionError('DocumentStore#initialize() must not be called more than once');
        }

        this.#logger.info('initialize');
        this.#engine = engine;
    }

    /**
     * Declares secondary indexes for `query()`.
     *
     * Any plugin or the app may call it from its `register()` or
     * `initialize()` hook, before the store's first operation. Each call adds
     * to the indexes already declared. The full set is handed to the engine on
     * the first operation, and declaring more after that throws. Each index
     * name must be unique across every call and safe for use as a generated
     * key name, and each JSON path must reference a document field beneath `$`.
     *
     * @param {Object[]} indexes - Secondary index definitions
     * @param {string} indexes[].name - Query index name, limited to lowercase letters, numbers, and underscores
     * @param {string} indexes[].jsonPath - JSON path beginning with `$.`
     * @param {boolean} [indexes[].unique=false] - When true, the engine enforces uniqueness on
     *   `(type, indexed-value)` and rejects conflicting writes with `DocumentUniqueIndexViolationError`.
     * @returns {void}
     * @throws {AssertionError} When a definition is invalid, a name is already declared, or the store has been used
     */
    defineIndexes(indexes) {
        if (this.#indexesHandedOff) {
            throw new AssertionError('DocumentStore#defineIndexes() must be called before the first operation');
        }

        assertArray(indexes, 'DocumentStore#defineIndexes() requires an Array of index definitions');

        const indexNames = new Set(this.#indexes.map(({ name }) => name));
        const definitions = [];

        for (let i = 0; i < indexes.length; i += 1) {
            const def = indexes[i];
            assertNonEmptyString(def?.name, `indexes[${ i }].name must be a non-empty string`);
            if (def.name.length > 80) {
                throw new AssertionError(`indexes[${ i }].name must not be more than 80 characters long`);
            }
            if (!/^[a-z]/.test(def.name)) {
                throw new AssertionError(`indexes[${ i }].name must start with a letter from a-z`);
            }
            if (!/^[a-z0-9_]+$/.test(def.name)) {
                throw new AssertionError(`indexes[${ i }].name may only contain characters from a-z, 0-9, and _`);
            }
            const indexName = def.name.valueOf();
            if (indexNames.has(indexName)) {
                throw new AssertionError(`DocumentStore#defineIndexes() index name "${ indexName }" must be unique`);
            }
            indexNames.add(indexName);

            assertNonEmptyString(def.jsonPath, `indexes[${ i }].jsonPath must be a non-empty string`);
            // jsonPath must be at least "$.x" (3 chars) to reference a field.
            if (!def.jsonPath.startsWith('$.') || def.jsonPath.length <= 2) {
                throw new AssertionError(`indexes[${ i }].jsonPath must start with "$." followed by at least one character`);
            }

            if ('unique' in def) {
                if (!isBoolean(def.unique)) {
                    throw new AssertionError(`indexes[${ i }].unique must be a boolean when present`);
                }

                // Keep the caller's definition object unless a boxed boolean
                // actually requires normalization.
                const unique = toPrimitiveBoolean(def.unique);
                definitions.push(unique === def.unique ? def : Object.assign({}, def, { unique }));
            } else {
                definitions.push(def);
            }
        }

        // Add the whole call or nothing, so a rejected call leaves no partial set.
        this.#indexes = this.#indexes.concat(definitions);
    }

    /**
     * Ensures callers receive the public method as the AssertionError stack
     * source, and hands the declared indexes to the engine on first use.
     */
    #assertInitialized(method) {
        if (!this.#engine) {
            throw new AssertionError('DocumentStore has not been initialized', null, method);
        }

        if (!this.#indexesHandedOff) {
            this.#engine.setIndexDefinitions(this.#indexes);
            this.#indexesHandedOff = true;
        }
    }

    #encodePaginationResult(scope, result) {
        if (result.cursor === null) {
            return result;
        }

        return {
            records: result.records,
            cursor: encodeCursor(scope, result.cursor),
        };
    }

    /**
     * Creates or overwrites a document without optimistic concurrency control.
     *
     * A missing document is created and an existing document is replaced. The
     * stored record is returned with engine-assigned version and timestamp fields.
     *
     * @param {Object} context - Request or execution context consumed by the configured engine
     * @param {Object} doc - Document payload
     * @param {string} doc.type - Document type
     * @param {string} doc.id - Document identifier within the type
     * @param {string} [doc.sortKey] - Optional sort key used by `scan()`
     * @returns {Promise<Object>} Stored record with `type`, `id`, `sortKey`, `version`, `createdAt`, `updatedAt`, and `doc`
     * @throws {AssertionError} When the store is not initialized or the arguments are invalid
     */
    async put(context, doc) {
        this.#assertInitialized(this.put);
        assert(context, 'DocumentStore#put() requires a context object');
        assert(doc, 'DocumentStore#put() requires a doc object');

        assertNonEmptyString(doc.type, 'DocumentStore#put() doc.type must be a non-empty string');
        if (!TYPE_PATTERN.test(doc.type)) {
            throw new AssertionError(`DocumentStore#put() doc.type "${ doc.type }" must match ${ TYPE_PATTERN }`);
        }

        assertNonEmptyString(doc.id, 'DocumentStore#put() doc.id must be a non-empty string');
        if (CONTROL_CHAR_PATTERN.test(doc.id)) {
            throw new AssertionError('DocumentStore#put() doc.id contains illegal control characters');
        }

        if ('sortKey' in doc && !isString(doc.sortKey)) {
            throw new AssertionError('DocumentStore#put() doc.sortKey must be a string when present');
        }

        this.#logger.info('put', { type: doc.type, id: doc.id });
        return await this.#engine.put(context, doc);
    }

    /**
     * Creates a document only when no document exists for the same type and id.
     *
     * The document must include a valid `type` and `id`; `sortKey` is optional
     * and must be a string when present.
     *
     * @param {Object} context - Request or execution context consumed by the configured engine
     * @param {Object} doc - Document payload
     * @param {string} doc.type - Document type
     * @param {string} doc.id - Document identifier within the type
     * @param {string} [doc.sortKey] - Optional sort key used by `scan()`
     * @returns {Promise<Object>} Stored record with `type`, `id`, `sortKey`, `version`, `createdAt`, `updatedAt`, and `doc`
     * @throws {AssertionError} When the store is not initialized or the arguments are invalid
     * @throws {DocumentAlreadyExistsError} When a document already exists for the same type and id
     */
    async create(context, doc) {
        this.#assertInitialized(this.create);
        assert(context, 'DocumentStore#create() requires a context object');
        assert(doc, 'DocumentStore#create() requires a doc object');

        assertNonEmptyString(doc.type, 'DocumentStore#create() doc.type must be a non-empty string');
        if (!TYPE_PATTERN.test(doc.type)) {
            throw new AssertionError(`DocumentStore#create() doc.type "${ doc.type }" must match ${ TYPE_PATTERN }`);
        }

        assertNonEmptyString(doc.id, 'DocumentStore#create() doc.id must be a non-empty string');
        if (CONTROL_CHAR_PATTERN.test(doc.id)) {
            throw new AssertionError('DocumentStore#create() doc.id contains illegal control characters');
        }

        if ('sortKey' in doc && !isString(doc.sortKey)) {
            throw new AssertionError('DocumentStore#create() doc.sortKey must be a string when present');
        }

        this.#logger.info('create', { type: doc.type, id: doc.id });
        return await this.#engine.create(context, doc);
    }

    /**
     * Updates an existing document when its current version matches `version`.
     *
     * The document must include a valid `type` and `id`; `sortKey` is optional
     * and must be a string when present. The version argument is the optimistic
     * concurrency token returned by a previous read or write.
     *
     * @param {Object} context - Request or execution context consumed by the configured engine
     * @param {Object} doc - Replacement document payload
     * @param {string} doc.type - Document type
     * @param {string} doc.id - Document identifier within the type
     * @param {string} [doc.sortKey] - Optional sort key used by `scan()`
     * @param {number} version - Expected current positive integer document version
     * @returns {Promise<Object>} Stored record with `type`, `id`, `sortKey`, incremented `version`, `createdAt`, `updatedAt`, and `doc`
     * @throws {AssertionError} When the store is not initialized or the arguments are invalid
     * @throws {DocumentNotFoundError} When the target document does not exist
     * @throws {VersionConflictError} When the stored version does not match `version`
     */
    async update(context, doc, version) {
        this.#assertInitialized(this.update);
        assert(context, 'DocumentStore#update() requires a context object');
        assert(doc, 'DocumentStore#update() requires a doc object');

        assertNonEmptyString(doc.type, 'DocumentStore#update() doc.type must be a non-empty string');
        if (!TYPE_PATTERN.test(doc.type)) {
            throw new AssertionError(`DocumentStore#update() doc.type "${ doc.type }" must match ${ TYPE_PATTERN }`);
        }

        assertNonEmptyString(doc.id, 'DocumentStore#update() doc.id must be a non-empty string');
        if (CONTROL_CHAR_PATTERN.test(doc.id)) {
            throw new AssertionError('DocumentStore#update() doc.id contains illegal control characters');
        }

        if ('sortKey' in doc && !isString(doc.sortKey)) {
            throw new AssertionError('DocumentStore#update() doc.sortKey must be a string when present');
        }

        if (!Number.isInteger(version) || version <= 0) {
            throw new AssertionError('DocumentStore#update() version must be an integer greater than zero');
        }

        this.#logger.info('update', { type: doc.type, id: doc.id });
        return await this.#engine.update(context, doc, version);
    }

    /**
     * Retrieves one document by type and id.
     *
     * @param {Object} context - Request or execution context consumed by the configured engine
     * @param {string} type - Document type
     * @param {string} id - Document identifier within the type
     * @returns {Promise<(Object|null)>} Stored record with `type`, `id`, `sortKey`, `version`, `createdAt`, `updatedAt`, and parsed `doc`, or null when absent
     * @throws {AssertionError} When the store is not initialized or the arguments are invalid
     */
    async get(context, type, id) {
        this.#assertInitialized(this.get);
        assert(context, 'DocumentStore#get() requires a context object');

        assertNonEmptyString(type, 'DocumentStore#get() type must be a non-empty string');
        if (!TYPE_PATTERN.test(type)) {
            throw new AssertionError(`DocumentStore#get() type "${ type }" must match ${ TYPE_PATTERN }`);
        }

        assertNonEmptyString(id, 'DocumentStore#get() id must be a non-empty string');
        if (CONTROL_CHAR_PATTERN.test(id)) {
            throw new AssertionError('DocumentStore#get() id contains illegal control characters');
        }

        this.#logger.info('get', { type, id });
        return await this.#engine.get(context, type, id);
    }

    /**
     * Deletes one document by type and id, optionally using optimistic concurrency.
     *
     * When a positive integer version is supplied, the engine rejects if the
     * document is missing or if the stored version differs. Without a version,
     * the engine returns whether a row was deleted.
     *
     * @param {Object} context - Request or execution context consumed by the configured engine
     * @param {string} type - Document type
     * @param {string} id - Document identifier within the type
     * @param {number} [version] - Expected current positive integer document version
     * @returns {Promise<boolean>} `true` when a document was deleted; otherwise `false`
     * @throws {AssertionError} When the store is not initialized or the arguments are invalid
     * @throws {DocumentNotFoundError} When a versioned delete targets a missing document
     * @throws {VersionConflictError} When the stored version does not match `version`
     */
    async delete(context, type, id, version) {
        this.#assertInitialized(this.delete);
        assert(context, 'DocumentStore#delete() requires a context object');

        assertNonEmptyString(type, 'DocumentStore#delete() type must be a non-empty string');
        if (!TYPE_PATTERN.test(type)) {
            throw new AssertionError(`DocumentStore#delete() type "${ type }" must match ${ TYPE_PATTERN }`);
        }

        assertNonEmptyString(id, 'DocumentStore#delete() id must be a non-empty string');
        if (CONTROL_CHAR_PATTERN.test(id)) {
            throw new AssertionError('DocumentStore#delete() id contains illegal control characters');
        }

        if (!isUndefined(version) && (!Number.isInteger(version) || version <= 0)) {
            throw new AssertionError('DocumentStore#delete() version must be an integer greater than zero when present');
        }

        this.#logger.info('delete', { type, id });
        return await this.#engine.delete(context, type, id, version);
    }

    /**
     * Returns a keyset-paginated page of documents ordered by their built-in
     * sort key or by their store-assigned creation time.
     *
     * `orderBy` selects the ordering column: `'sortKey'` (the default) or
     * `'createdAt'`. The range options apply to the selected column. Under
     * `'createdAt'`, every provided range option must be a primitive string in
     * exact `Date#toISOString()` form (`YYYY-MM-DDTHH:mm:ss.sssZ`). Records
     * with equal ordering values are ordered by `id`. `record.sortKey` always
     * holds the stored sort key. `sortKeyPrefixRange()` applies to sort key
     * ordering only.
     *
     * Invalid options throw `AssertionError` because scan options are
     * programmer-supplied. Callers forwarding user input, such as request
     * query strings, into `orderBy` or range options must validate it first and
     * report failures as user input errors at that layer.
     *
     * The cursor is an opaque, unsigned position token. It is bound to the
     * method, type, ordering column, sort direction, and range options that
     * produced it, and reusing it with any of those changed throws
     * `InvalidCursorError`.
     * `limit` is not bound and may vary between pages.
     *
     * @param {Object} context - Request or execution context consumed by the configured engine
     * @param {string} type - Document type used to scope the scan
     * @param {Object} [options] - Scan options
     * @param {boolean} [options.descending=false] - Sort in descending order when true
     * @param {number} [options.limit=100] - Positive integer maximum number of records per page
     * @param {string} [options.cursor] - Non-empty pagination cursor returned by a previous call; null or undefined starts from the first page
     * @param {('sortKey'|'createdAt')} [options.orderBy='sortKey'] - Ordering column for results and range options
     * @param {*} [options.equalTo] - Exact match on the column selected by `orderBy`; mutually exclusive with range bounds
     * @param {*} [options.greaterThan] - Exclusive lower bound on the column selected by `orderBy`
     * @param {*} [options.greaterThanOrEqualTo] - Inclusive lower bound on the column selected by `orderBy`
     * @param {*} [options.lessThan] - Exclusive upper bound on the column selected by `orderBy`
     * @param {*} [options.lessThanOrEqualTo] - Inclusive upper bound on the column selected by `orderBy`
     * @returns {Promise<{records: Object[], cursor: string|null}>} Page of records containing `type`, `id`, `sortKey`, `version`, `createdAt`, `updatedAt`, and `doc`, plus a next-page cursor or null on the last page
     * @throws {AssertionError} When the store is not initialized or the arguments are invalid, including an unknown `orderBy` or a non-ISO range option under `'createdAt'`
     * @throws {InvalidCursorError} When options.cursor is malformed, or was issued for a different query
     */
    async scan(context, type, options) {
        this.#assertInitialized(this.scan);
        assert(context, 'DocumentStore#scan() requires a context object');
        assertNonEmptyString(type, 'DocumentStore#scan() requires a type string');
        options = options ??  {};
        const limit = getPaginationLimit(options, 'DocumentStore#scan()');
        const descending = isBoolean(options.descending)
            ? toPrimitiveBoolean(options.descending)
            : false;
        const orderBy = getScanOrderBy(options);

        if (orderBy === 'createdAt') {
            assertCreatedAtBounds(options);
        }

        const publicCursor = getPaginationCursor(options, 'DocumentStore#scan()');
        const scope = buildCursorScope({
            method: 'scan',
            type,
            descending,
            orderBy,
            options,
        });

        const cursor = isUndefined(publicCursor)
            ? undefined
            : decodeCursor(publicCursor, scope);

        // Never the compared values or the cursor: each can hold private data.
        this.#logger.info('scan', { type, orderBy, descending, limit });
        const result = await this.#engine.scan(context, type, {
            orderBy,
            descending,
            limit,
            cursor,
            equalTo: options.equalTo,
            greaterThan: options.greaterThan,
            greaterThanOrEqualTo: options.greaterThanOrEqualTo,
            lessThan: options.lessThan,
            lessThanOrEqualTo: options.lessThanOrEqualTo,
        });

        return this.#encodePaginationResult(scope, result);
    }

    /**
     * Returns a keyset-paginated page of documents ordered by a named secondary index.
     *
     * The cursor is an opaque, unsigned position token. It is bound to the
     * method, type, index, sort direction, and range options that produced it,
     * and reusing it with any of those changed throws `InvalidCursorError`. `limit`
     * is not bound and may vary between pages.
     *
     * @param {Object} context - Request or execution context consumed by the configured engine
     * @param {string} type - Document type used to scope the query
     * @param {Object} options - Query options
     * @param {string} options.index - Name of the configured index key to query
     * @param {boolean} [options.descending=false] - Sort in descending order when true
     * @param {number} [options.limit=100] - Positive integer maximum number of records per page
     * @param {string} [options.cursor] - Non-empty pagination cursor returned by a previous call; null or undefined starts from the first page
     * @param {*} [options.equalTo] - Exact match on the index value; mutually exclusive with range bounds
     * @param {*} [options.greaterThan] - Exclusive lower bound on the index value
     * @param {*} [options.greaterThanOrEqualTo] - Inclusive lower bound on the index value
     * @param {*} [options.lessThan] - Exclusive upper bound on the index value
     * @param {*} [options.lessThanOrEqualTo] - Inclusive upper bound on the index value
     * @returns {Promise<{records: Object[], cursor: string|null}>} Page of records containing `type`, `id`, `sortKey`, `version`, `createdAt`, `updatedAt`, and `doc`, plus a next-page cursor or null on the last page
     * @throws {AssertionError} When the arguments are invalid or the index is not configured
     * @throws {InvalidCursorError} When options.cursor is malformed, or was issued for a different query
     */
    async query(context, type, options) {
        this.#assertInitialized(this.query);
        assert(context, 'DocumentStore#query() requires a context object');
        assertNonEmptyString(type, 'DocumentStore#query() requires a type');
        options = options ??  {};
        assertNonEmptyString(options.index, 'DocumentStore#query() requires an index');
        const limit = getPaginationLimit(options, 'DocumentStore#query()');
        const descending = isBoolean(options.descending)
            ? toPrimitiveBoolean(options.descending)
            : false;
        const publicCursor = getPaginationCursor(options, 'DocumentStore#query()');
        const scope = buildCursorScope({
            method: 'query',
            type,
            index: options.index,
            descending,
            options,
        });

        const cursor = isUndefined(publicCursor)
            ? undefined
            : decodeCursor(publicCursor, scope);

        // Never the compared values or the cursor: each can hold private data.
        this.#logger.info('query', { type, index: options.index, descending, limit });
        const result = await this.#engine.query(context, type, {
            index: options.index,
            descending,
            limit,
            cursor,
            equalTo: options.equalTo,
            greaterThan: options.greaterThan,
            greaterThanOrEqualTo: options.greaterThanOrEqualTo,
            lessThan: options.lessThan,
            lessThanOrEqualTo: options.lessThanOrEqualTo,
        });

        return this.#encodePaginationResult(scope, result);
    }
}

/**
 * Builds the range bounds for scanning or querying every key beneath a prefix.
 *
 * Spread the result into the options for `scan()` or `query()`. With `scan()`,
 * use it only with sort key ordering, not `orderBy: 'createdAt'`. The inclusive
 * lower bound is the bare prefix, and the exclusive upper bound appends
 * MAX_SORT_KEY_CHAR so only keys belonging to the next prefix are excluded
 * (see MAX_SORT_KEY_CHAR for the BMP-only caveat). Because the engines compare
 * with SQL, the bounded range also excludes documents whose sort key or
 * indexed value is missing or NULL.
 * @param {string} prefix - Sort key or index value prefix, including any trailing separator character
 * @returns {{greaterThanOrEqualTo: string, lessThan: string}} Range bounds for scan() or query() options
 * @throws {AssertionError} When prefix is not a non-empty string
 */
export function sortKeyPrefixRange(prefix) {
    assertNonEmptyString(prefix, 'sortKeyPrefixRange() prefix must be a non-empty string');

    return {
        greaterThanOrEqualTo: prefix,
        lessThan: `${ prefix }${ MAX_SORT_KEY_CHAR }`,
    };
}

function toPrimitiveBoolean(value) {
    return Boolean.prototype.valueOf.call(value);
}

function getPaginationLimit(options, methodName) {
    if (isUndefined(options.limit)) {
        return 100;
    }

    if (!Number.isInteger(options.limit) || options.limit <= 0) {
        throw new AssertionError(`${ methodName } options.limit must be an integer greater than zero`);
    }

    return options.limit;
}

// Normalizes scan options.orderBy, unboxing String objects as the facade does
// for booleans and index names.
function getScanOrderBy(options) {
    if (isUndefined(options.orderBy)) {
        return 'sortKey';
    }

    const orderBy = isString(options.orderBy) ? options.orderBy.valueOf() : undefined;

    if (!SCAN_ORDER_BY_VALUES.has(orderBy)) {
        throw new AssertionError('DocumentStore#scan() options.orderBy must be "sortKey" or "createdAt"');
    }

    return orderBy;
}

// Range bounds compare as text against created_at, so only the canonical
// Date#toISOString() form orders correctly. The round trip rejects timestamps
// the pattern accepts but V8 normalizes, such as Feb 30 or hour 24.
function assertCreatedAtBounds(options) {
    for (const optionName of CURSOR_RANGE_OPTION_KEYS) {
        const value = options[optionName];

        if (isUndefined(value)) {
            continue;
        }

        let isCanonical = typeof value === 'string' && ISO_TIMESTAMP_PATTERN.test(value);

        if (isCanonical) {
            const date = new Date(value);
            isCanonical = !Number.isNaN(date.getTime()) && date.toISOString() === value;
        }

        if (!isCanonical) {
            throw new AssertionError(
                `DocumentStore#scan() options.${ optionName } must be a Date#toISOString() string when orderBy is "createdAt"`,
            );
        }
    }
}

function getPaginationCursor(options, methodName) {
    // Treat null like undefined: null is the value scan()/query() emit as the
    // "no next page" sentinel, so a caller who feeds the previous result's
    // cursor back — or initializes their cursor variable to null — is asking to
    // start from the first page, not committing a programmer error. An empty
    // string is never emitted by this API and stays an assertion error.
    if (isUndefined(options.cursor) || options.cursor === null) {
        return undefined;
    }

    if (!isNonEmptyString(options.cursor)) {
        throw new AssertionError(`${ methodName } options.cursor must be a non-empty string when present`);
    }

    return options.cursor;
}

// Captures every option that fixes a page's position in the result set, so a
// cursor can be rejected when replayed against a different query. `limit` is
// deliberately excluded: page size does not move a key position, so a caller
// may vary it while paging. Key order is fixed by construction here because
// areCursorScopesEqual() compares the serialized form.
function buildCursorScope(args) {
    const {
        method,
        type,
        index,
        descending,
        orderBy,
        options,
    } = args;

    const scope = {
        method,
        type,
        descending,
        range: [],
    };

    if (!isUndefined(index)) {
        scope.index = index;
    }

    // Omit the default ordering so scopes, and cursors issued before orderBy
    // existed, stay byte-identical.
    if (!isUndefined(orderBy) && orderBy !== 'sortKey') {
        scope.orderBy = orderBy;
    }

    for (const optionName of CURSOR_RANGE_OPTION_KEYS) {
        if (!isUndefined(options[optionName])) {
            scope.range.push([ optionName, options[optionName] ]);
        }
    }

    return scope;
}

function areCursorScopesEqual(actualScope, expectedScope) {
    return JSON.stringify(actualScope) === JSON.stringify(expectedScope);
}

// The public cursor is one unpadded base64url segment of UTF-8 JSON holding
// the query scope and the engine's continuation, `{ scope, key, id }`.
function encodeCursor(scope, continuation) {
    // The continuation must survive JSON and the strict decode below, so its
    // shape is asserted here rather than failing on the next page.
    assert(
        isPlainObject(continuation)
            && Object.hasOwn(continuation, 'key')
            && isCursorKey(continuation.key)
            && isNonEmptyString(continuation.id),
        'DocumentStore engine result cursor must be { key, id } or null',
    );

    const payload = JSON.stringify({ scope, key: continuation.key, id: continuation.id });

    return bytesToBase64Url(new TextEncoder().encode(payload));
}

// Cursors arrive as request input, so every malformed or foreign token is an
// expected InvalidCursorError, never an AssertionError from deeper down. Only
// `key` and `id` reach the engine; the scope is compared, never used.
function decodeCursor(cursor, expectedScope) {
    if (cursor.length > MAX_CURSOR_LENGTH) {
        throw new InvalidCursorError();
    }

    let payload;
    try {
        const bytes = base64UrlToBytes(cursor);
        payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
        throw new InvalidCursorError();
    }

    if (!isPlainObject(payload)
        || Object.keys(payload).sort().join(',') !== CURSOR_KEYS.join(',')
        || !isNonEmptyString(payload.id)
        || !isCursorKey(payload.key)) {
        throw new InvalidCursorError();
    }

    // A cursor marks a position in one specific ordering, so replaying it
    // against different bounds, a different index, or a flipped sort would
    // resume from a meaningless offset. Mismatches arrive as ordinary request
    // input — a stale page link after a filter change — and are rejected as
    // expected input, not as a broken internal invariant.
    if (!areCursorScopesEqual(payload.scope, expectedScope)) {
        throw new InvalidCursorError();
    }

    return { key: payload.key, id: payload.id };
}

// An ordering value: a sort key, a created_at timestamp, or an indexed value,
// which may be null.
function isCursorKey(value) {
    return value === null
        || typeof value === 'string'
        || (typeof value === 'number' && Number.isFinite(value));
}
