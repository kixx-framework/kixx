/**
 * Public entry point of the sync layer: one workspace per Durable Object,
 * joining the virtual file system (`vfs/`) to one branch of a git remote
 * (`git/`) on the same SQLite database.
 *
 * Uses Web-platform APIs only and has no import-time side effects.
 * @module workspace
 */

export { createWorkspace, isValidWorkspaceId } from './workspace.js';
