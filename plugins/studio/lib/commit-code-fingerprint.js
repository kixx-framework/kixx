/**
 * The code fingerprint of a commit, computed from the workspace engine's own
 * git objects, so Studio needs no `git` binary to get the value `kixx-dev`
 * gets from `git ls-tree`.
 * @module commit-code-fingerprint
 */
import { computeCodeFingerprint } from '../../../kixx/code-fingerprint/mod.js';
import { readCommit } from './git/index.js';
import { listTreeFilesAt } from './workspace/local-changes.js';


/**
 * Computes the code fingerprint of a commit's tree. Every leaf is passed on
 * as listed, symbolic links and gitlinks included: `computeCodeFingerprint`
 * sorts, filters, and classifies the entries.
 * @param {Object} args
 * @param {import('./git/stores/store-types.js').ObjectStore} args.objects - Holds
 *   the commit and its whole tree (not the blobs)
 * @param {string} args.commitOid - A SHA-1 commit oid
 * @param {import('../../../kixx/code-fingerprint/code-fingerprint.js').PluginContentRoot[]} args.contentRoots -
 *   The project's plugin content roots
 * @returns {Promise<string>} The `kxfp1:` fingerprint
 * @throws {GitError} `NotFound` when the commit or a tree is missing;
 *   convert it with `toKixxError()`
 */
export async function computeCommitCodeFingerprint(args) {
    const { objects, commitOid, contentRoots } = args ?? {};

    const { tree } = await readCommit(objects, commitOid);
    const files = await listTreeFilesAt(objects, tree, '/');

    // The engine's paths are VFS paths, with a leading '/'.
    const entries = Array.from(files, ([ path, { oid, mode } ]) => ({ mode, oid, path: path.slice(1) }));

    return await computeCodeFingerprint({ entries, contentRoots });
}
