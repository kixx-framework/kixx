/**
 * Public entry point of the lean git core: shallow clone, incremental fetch,
 * fetch of one commit by oid, commits built from path edits, and push over
 * smart HTTP (protocol v1).
 *
 * Commands take a `repo` plain object, `{ objects: ObjectStore, refs: RefStore }`
 * (see `stores/store-types.js`), and an options object. Every network command
 * accepts `url`, optional `headers`, and an optional `fetch` (defaults to
 * `globalThis.fetch`). Failures caused by input or remote data throw
 * {@link GitError} with a string `code`.
 *
 * Uses Web-platform APIs only and has no import-time side effects.
 * @module git
 */

export { cloneRepo } from './commands/clone.js';
export { fetchBranch, fetchCommit } from './commands/fetch.js';
export { pushBranch, pushInitialCommit } from './commands/push.js';
export { collectLiveObjects, pruneShallowRecord } from './commands/prune.js';
export { commitEdits, writeCommit, writeTreeWithEdits } from './object/commit-builder.js';
export { diffTrees } from './object/tree-diff.js';
export { readCommit, readTree } from './object/read.js';
export { resolveRef } from './refs.js';
export { createMemoryObjectStore, createMemoryRefStore } from './stores/memory-stores.js';
export {
    createSqliteObjectStore,
    createSqliteRefStore,
    pruneSqliteObjects,
    readSqliteObjectInfo,
} from './stores/sqlite-stores.js';
export { GitError } from './errors.js';
export { EMPTY_TREE_OID } from './object/object.js';
export { MODES } from './object/tree.js';
