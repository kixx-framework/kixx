/**
 * Incremental fetch of one branch's new remote tip, and fetch of one commit
 * by oid, over smart HTTP.
 * @module git/commands/fetch
 */

import { GitError, isGitError } from '../errors.js';
import { addShallowOid, branchRef, readShallowOids, remoteBranchRef, removeShallowOid } from '../refs.js';
import { discoverRefs } from '../protocol/discover.js';
import { downloadPack } from '../protocol/upload-pack.js';
import { assertCommitComplete } from './clone.js';


const HEX_OID_PATTERN = /^[0-9a-f]{40}$/;


/**
 * Fetches a branch's remote tip `R` into the object store and advances
 * `refs/remotes/origin/<branch>` from its current value `R0` to `R`. Never
 * touches `refs/heads/<branch>` or `HEAD`. When the remote is unchanged,
 * only the discovery request is made.
 *
 * With `depth: 1` (the default) the server re-sends the whole tip tree but
 * the history stays depth 1. With `depth: null` only objects new since `R0`
 * are sent, including every intermediate commit; after a force-push to
 * unrelated history that can be the entire history.
 * @param {import('../stores/store-types.js').Repo} repo
 * @param {Object} options
 * @param {string} options.url - Repository URL
 * @param {string} options.branch - Short branch name
 * @param {number|null} [options.depth=1] - A positive integer, or `null` for
 *   no deepen
 * @param {HeadersInit} [options.headers] - Sent unchanged with every request
 * @param {Function} [options.fetch=globalThis.fetch]
 * @returns {Promise<{ oldOid: string, newOid: string, objectCount: number, isUpToDate: boolean }>}
 * @throws {GitError} `NotFound` when the remote-tracking ref or the remote
 *   branch is missing; `InvalidArgument` for a bad depth or branch;
 *   `ProtocolError` (`reason: 'incomplete-pack'`) when the pack lacks part of
 *   the new tip; `Conflict` when the remote-tracking ref moved meanwhile; any
 *   discovery, HTTP, protocol, or pack error
 */
export async function fetchBranch(repo, options) {
    const {
        url,
        branch,
        depth = 1,
        headers,
        fetch: fetchOption,
    } = options ?? {};

    const { objects, refs } = repo;

    if (depth !== null && !(Number.isInteger(depth) && depth > 0)) {
        throw new GitError('InvalidArgument', `Invalid depth: ${ depth }`, { data: { depth } });
    }

    const trackingRef = remoteBranchRef(branch);
    const oldOid = await refs.read(trackingRef);
    if (oldOid === null) {
        throw new GitError('NotFound', `No remote-tracking ref for ${ branch }`, { data: { ref: trackingRef } });
    }

    const advertisement = await discoverRefs({ url, service: 'git-upload-pack', headers, fetch: fetchOption });
    const newOid = advertisement.refs.get(branchRef(branch));
    if (newOid === undefined) {
        throw new GitError('NotFound', `Remote branch ${ branch } not found`, {
            data: { reason: 'branch-not-found', branch },
        });
    }

    if (newOid === oldOid) {
        return { oldOid, newOid, objectCount: 0, isUpToDate: true };
    }

    const { objectCount, shallows, unshallows } = await downloadPack(objects, {
        url,
        capabilities: advertisement.capabilities,
        wants: [ newOid ],
        haves: [ oldOid ],
        shallows: await readShallowOids(refs),
        depth,
        headers,
        fetch: fetchOption,
    });

    await assertCommitComplete(objects, newOid);

    for (const oid of shallows) {
        await addShallowOid(refs, oid);
    }
    for (const oid of unshallows) {
        await removeShallowOid(refs, oid);
    }

    if (!await refs.update(trackingRef, newOid, oldOid)) {
        throw new GitError('Conflict', `${ trackingRef } moved during fetch`, {
            data: { ref: trackingRef, expected: oldOid, actual: await refs.read(trackingRef) },
        });
    }

    return { oldOid, newOid, objectCount, isUpToDate: false };
}

/**
 * Leaves one commit and its whole tree in the object store, downloading
 * them at depth 1 when they are not all stored. Sends no `have` lines, so a
 * download costs about as much as a clone. Writes no ref but the shallow
 * record: each `shallow` the server sends is added (the fetched commit
 * becomes a boundary, a root commit included, as with `cloneRepo`) and each
 * `unshallow` removed. Does not require `allow-reachable-sha1-in-want` in
 * the advertisement: servers serve a commit some ref reaches and refuse
 * any other.
 * @param {import('../stores/store-types.js').Repo} repo
 * @param {Object} options
 * @param {string} options.url - Repository URL
 * @param {string} options.oid - The commit, 40 lowercase hex characters
 * @param {HeadersInit} [options.headers] - Sent unchanged with every request
 * @param {Function} [options.fetch=globalThis.fetch]
 * @returns {Promise<{ oid: string, objectCount: number, isFetched: boolean }>}
 *   `isFetched` false, and no request made, when it was all stored
 * @throws {GitError} `InvalidArgument` (`data.oid`) for a malformed oid;
 *   `ParseError` (`'type-mismatch'`) when a stored object with that oid is
 *   not a commit; `NotFound` (`reason: 'commit-unavailable'`, `data.oid`,
 *   `data.url`, `data.message`) when the remote has no refs or answers `ERR`
 *   (the `ProtocolError` as `cause`), recording nothing; `ProtocolError`
 *   (`'incomplete-pack'`) when the pack lacks part of the tree; any other
 *   discovery, HTTP, protocol, or pack error
 */
export async function fetchCommit(repo, options) {
    const {
        url,
        oid,
        headers,
        fetch: fetchOption,
    } = options ?? {};

    const { objects, refs } = repo;

    if (typeof oid !== 'string' || !HEX_OID_PATTERN.test(oid)) {
        throw new GitError('InvalidArgument', `Invalid commit oid: ${ oid }`, { data: { oid } });
    }

    if (await isCommitComplete(objects, oid)) {
        return { oid, objectCount: 0, isFetched: false };
    }

    const advertisement = await discoverRefs({ url, service: 'git-upload-pack', headers, fetch: fetchOption });
    if (advertisement.refs.size === 0) {
        throw commitUnavailable(oid, url, 'The remote repository has no refs');
    }

    let download;
    try {
        download = await downloadPack(objects, {
            url,
            capabilities: advertisement.capabilities,
            wants: [ oid ],
            shallows: await readShallowOids(refs),
            depth: 1,
            headers,
            fetch: fetchOption,
        });
    } catch (error) {
        // Servers word a refusal differently, so any ERR to this one want
        // counts as one.
        if (isGitError(error, 'ProtocolError') && error.data?.reason === 'remote-error') {
            throw commitUnavailable(oid, url, error.data.message, error);
        }
        throw error;
    }

    await assertCommitComplete(objects, oid);

    for (const shallowOid of download.shallows) {
        await addShallowOid(refs, shallowOid);
    }
    for (const shallowOid of download.unshallows) {
        await removeShallowOid(refs, shallowOid);
    }

    return { oid, objectCount: download.objectCount, isFetched: true };
}


// True when the commit and its whole tree are stored; a missing object is
// false. An object of another type throws, as readCommit does.
async function isCommitComplete(objects, oid) {
    try {
        await assertCommitComplete(objects, oid);
        return true;
    } catch (error) {
        if (isGitError(error, 'ProtocolError') && error.data?.reason === 'incomplete-pack') {
            return false;
        }
        throw error;
    }
}

function commitUnavailable(oid, url, message, cause) {
    return new GitError('NotFound', `Commit ${ oid } is not available from the remote`, {
        data: { reason: 'commit-unavailable', oid, url, message },
        cause,
    });
}
