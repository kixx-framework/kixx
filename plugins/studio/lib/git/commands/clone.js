/**
 * Shallow (depth 1) clone of one branch over smart HTTP.
 * @module git/commands/clone
 */

import { GitError, isGitError } from '../errors.js';
import { addShallowOid, branchRef, remoteBranchRef } from '../refs.js';
import { readCommit, readTree } from '../object/read.js';
import { isGitlinkMode, isTreeMode } from '../object/tree.js';
import { discoverRefs } from '../protocol/discover.js';
import { downloadPack } from '../protocol/upload-pack.js';


const HEADS_PREFIX = 'refs/heads/';


/**
 * Clones one branch at depth 1 into empty stores. Refs and the shallow
 * record are written only after the pack is verified and the tip commit's
 * whole tree is present.
 *
 * Afterwards `HEAD` is `ref: refs/heads/<branch>`, and both
 * `refs/heads/<branch>` and `refs/remotes/origin/<branch>` point at the tip.
 * @param {import('../stores/store-types.js').Repo} repo
 * @param {Object} options
 * @param {string} options.url - Repository URL
 * @param {string} [options.branch] - Defaults to the remote's `HEAD` branch
 * @param {HeadersInit} [options.headers] - Sent unchanged with every request
 * @param {Function} [options.fetch=globalThis.fetch]
 * @returns {Promise<{ branch: string, oid: string, objectCount: number }>}
 * @throws {GitError} `AlreadyExists` when `HEAD` or any `refs/` entry exists;
 *   `NotFound` with `reason: 'empty-repository'` (the remote has no refs),
 *   `'no-default-branch'` (`branch` omitted and the remote's `HEAD` is not
 *   advertised as a branch; pass `branch`) or `'branch-not-found'`;
 *   `ProtocolError` (`reason: 'incomplete-pack'`) when
 *   the pack lacks part of the tip; `Conflict` when another writer created
 *   the refs first; any discovery, HTTP, protocol, or pack error
 */
export async function cloneRepo(repo, options) {
    const {
        url,
        branch,
        headers,
        fetch: fetchOption,
    } = options ?? {};

    const { objects, refs } = repo;

    if (await refs.read('HEAD') !== null || (await refs.list('refs/')).length > 0) {
        throw new GitError('AlreadyExists', 'Clone target already has refs');
    }

    const advertisement = await discoverRefs({ url, service: 'git-upload-pack', headers, fetch: fetchOption });
    if (advertisement.refs.size === 0) {
        throw new GitError('NotFound', 'Remote repository is empty', { data: { reason: 'empty-repository', url } });
    }

    const branchName = branch ?? defaultBranch(advertisement);
    const localRef = branchRef(branchName);
    const oid = advertisement.refs.get(localRef);
    if (oid === undefined) {
        throw new GitError('NotFound', `Remote branch ${ branchName } not found`, {
            data: { reason: 'branch-not-found', branch: branchName },
        });
    }

    const { objectCount, shallows } = await downloadPack(objects, {
        url,
        capabilities: advertisement.capabilities,
        wants: [ oid ],
        depth: 1,
        headers,
        fetch: fetchOption,
    });

    await assertCommitComplete(objects, oid);

    for (const shallowOid of shallows) {
        await addShallowOid(refs, shallowOid);
    }

    for (const [ name, value ] of [
        [ remoteBranchRef(branchName), oid ],
        [ localRef, oid ],
        [ 'HEAD', `ref: ${ localRef }` ],
    ]) {
        if (!await refs.update(name, value, null)) {
            throw new GitError('Conflict', `Ref ${ name } was created during clone`, {
                data: { ref: name, expected: null, actual: await refs.read(name) },
            });
        }
    }

    return { branch: branchName, oid, objectCount };
}

/**
 * Checks that a commit and its complete tree (every subtree and blob) are in
 * the store. Gitlinks are skipped: their targets live in other repositories.
 * @param {import('../stores/store-types.js').ObjectStore} objects
 * @param {string} commitOid
 * @returns {Promise<void>}
 * @throws {GitError} `ProtocolError` with `reason: 'incomplete-pack'` and
 *   `data.oid` for the first missing object
 */
export async function assertCommitComplete(objects, commitOid) {
    const commit = await readOrIncomplete(() => readCommit(objects, commitOid), commitOid);
    const pendingTrees = [ commit.tree ];

    while (pendingTrees.length > 0) {
        const treeOid = pendingTrees.pop();
        const entries = await readOrIncomplete(() => readTree(objects, treeOid), treeOid);

        for (const entry of entries) {
            if (isTreeMode(entry.mode)) {
                pendingTrees.push(entry.oid);
            } else if (!isGitlinkMode(entry.mode) && !await objects.has(entry.oid)) {
                throw incompletePack(entry.oid);
            }
        }
    }
}


function defaultBranch(advertisement) {
    const target = advertisement.symrefs.get('HEAD');
    if (target === undefined || !target.startsWith(HEADS_PREFIX)) {
        throw new GitError('NotFound', 'Remote has no default branch; pass options.branch', {
            data: { reason: 'no-default-branch' },
        });
    }
    return target.slice(HEADS_PREFIX.length);
}

async function readOrIncomplete(read, oid) {
    try {
        return await read();
    } catch (error) {
        if (isGitError(error, 'NotFound')) {
            throw incompletePack(oid, error);
        }
        throw error;
    }
}

function incompletePack(oid, cause) {
    return new GitError('ProtocolError', `Pack is missing object ${ oid }`, {
        data: { reason: 'incomplete-pack', oid },
        cause,
    });
}
