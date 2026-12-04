/**
 * A commit's code, read with the project's own Kixx: every file of the
 * commit, and the code fingerprint of that tree.
 *
 * The devkit holds no fingerprint format and no path rules. git lists the
 * commit, the project's `parseGitLsTree()` reads the listing, and the
 * project's `computeCodeFingerprint()` hashes what it calls code.
 * @module publishing/commit-fingerprint
 */

import { assert, assertNonEmptyString, isFunction } from '../vendor/kixx-assert/mod.js';


/**
 * @typedef {Object} CommitCode
 * @property {Array<{path: string, mode: string, oid: string}>} entries - Every file of the commit, with its POSIX path from the project root
 * @property {string} fingerprint - The commit's code fingerprint, exactly as the project's function returned it. Compare it only for equality.
 */

/**
 * Reads a commit's files and computes its code fingerprint.
 *
 * The plugins' content directories come from the manifests on disk, so the
 * working tree must equal the commit: check that it is clean first.
 * @param {Object} args
 * @param {string} args.projectDirectory - The project directory
 * @param {Object} args.tooling - What the project tooling loader resolved
 * @param {Object} args.git - Holds `listTree()` of `lib/git/repository.js`
 * @param {string} args.commit - The commit's id
 * @returns {Promise<CommitCode>}
 * @throws {Error} The project's `ValidationError` for a path that is not UTF-8, or for an invalid manifest
 */
export async function readCommitCode(args) {
    const { projectDirectory, tooling, git, commit } = args ?? {};

    assertNonEmptyString(projectDirectory, 'readCommitCode() requires a project directory');
    assert(isFunction(git?.listTree), 'readCommitCode() requires git.listTree()');

    const { tooling: core, createProjectFileSystem } = tooling;

    // Bytes, not text: the parser refuses a path that is not UTF-8, and
    // decoding here would replace the bad bytes before it saw them.
    const listing = await git.listTree({ directory: projectDirectory, commit });
    const entries = core.parseGitLsTree(listing);

    const installation = await core.readInstallation({
        fileSystem: createProjectFileSystem(projectDirectory),
    });

    const fingerprint = await core.computeCodeFingerprint({
        entries,
        contentRoots: core.listPluginContentRoots(installation),
    });

    return { entries, fingerprint };
}
