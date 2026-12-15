/**
 * Storage contracts for the git core. This module has no runtime code; it
 * documents the interfaces every store implementation must satisfy. The
 * shared conformance suites under `test/lib/git/stores/` in the source
 * repository are the executable form of these contracts.
 * @module git/stores/store-types
 */

/**
 * @typedef {Object} StoredObject
 * @property {string} type - `'blob' | 'tree' | 'commit' | 'tag'`
 * @property {Uint8Array} data - Object content, without the `<type> <len>\0` header
 */

/**
 * Content-addressed object storage.
 *
 * Objects are immutable once written. Callers must not mutate the bytes they
 * pass to `write` or receive from `read`; implementations may keep and
 * return the same array without copying (the in-memory store does).
 *
 * Not found is a value (`null` / `false`), never an error.
 *
 * @typedef {Object} ObjectStore
 * @property {function(string): Promise<boolean>} has - Resolves `true` when
 *   the oid is stored
 * @property {function(string): Promise<StoredObject|null>} read - Resolves the
 *   object, or `null` when missing
 * @property {function(string, Uint8Array): Promise<string>} write -
 *   `write(type, data)`: stores an object of a {@link StoredObject} `type`
 *   and resolves its oid (computed as `git hash-object` would).
 *   Idempotent: rewriting an existing object is a no-op. Rejects with
 *   `GitError` `InvalidArgument` for an unknown type.
 */

/**
 * @typedef {Object} RefEntry
 * @property {string} name - Full entry name, such as `refs/heads/main`
 * @property {string} value - Raw value: a 40-hex oid or `ref: <name>`
 */

/**
 * Named pointer storage with compare-and-swap writes. Values are stored raw:
 * a 40-hex oid, or `ref: <name>` for a symbolic ref. The store does not
 * validate names or values; `refs.js` owns those rules.
 *
 * Every write is a compare-and-swap; there is no unconditional update. A lost
 * race is reported as `false`, never thrown, so callers decide the policy.
 * The compare and the set must be atomic with respect to every other caller
 * of the same store.
 *
 * @typedef {Object} RefStore
 * @property {function(string): Promise<string|null>} read - Resolves the raw
 *   value, or `null` when missing
 * @property {function(string): Promise<RefEntry[]>} list - Resolves every
 *   entry whose name starts with the prefix, sorted by the UTF-8 bytes of the
 *   name. Prefix matching is plain string prefix matching, so pass a trailing
 *   `/` to match a directory (`refs/heads/` does not match `refs/headsx`).
 * @property {function(string, string, (string|null)): Promise<boolean>} update -
 *   `update(name, value, expected)`: sets the value only when the current
 *   value equals `expected`, where `null` means the entry must not exist.
 *   Resolves `false` when the comparison fails.
 * @property {function(string, string=): Promise<boolean>} delete -
 *   `delete(name, expected)`: removes the entry. With `expected` undefined
 *   the delete is unconditional. Resolves `false` when the entry is missing
 *   or its value does not equal `expected`.
 */

/**
 * The repository handle commands operate on.
 * @typedef {Object} Repo
 * @property {ObjectStore} objects
 * @property {RefStore} refs
 */

export {};
