/**
 * Public entry point of the virtual file system: a directory tree in Durable
 * Object SQLite (`vfs_` tables) whose file bytes are git blobs in an
 * `ObjectStore`, normally the git repo's own SQLite object store.
 *
 * Uses Web-platform APIs only, imports nothing from `git/` at runtime, and
 * has no import-time side effects.
 * @module vfs
 */

export { createVirtualFileSystem } from './file-system.js';
export { checkVfsInvariants } from './invariants.js';
export { VfsError } from './errors.js';
