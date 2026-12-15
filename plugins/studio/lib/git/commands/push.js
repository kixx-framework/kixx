/**
 * Push of one branch's local commits, and creation of a new remote branch,
 * over smart HTTP.
 * @module git/commands/push
 */

import { GitError, isGitError } from '../errors.js';
import { branchRef, readShallowOids, remoteBranchRef } from '../refs.js';
import { readCommit } from '../object/read.js';
import { collectNewObjects } from '../object/tree-diff.js';
import { writePack } from '../pack/pack-writer.js';
import { discoverRefs } from '../protocol/discover.js';
import { postService } from '../protocol/http.js';
import { createPktLineReader } from '../protocol/pkt-line.js';
import {
    readReportStatus,
    selectReceivePackCapabilities,
    writeReceivePackRequest,
} from '../protocol/receive-pack.js';


const SERVICE = 'git-receive-pack';
const HEX_OID_PATTERN = /^[0-9a-f]{40}$/;
const ZERO_OID = '0000000000000000000000000000000000000000';


/**
 * Pushes `refs/heads/<branch>` (`L`) to the remote, expecting the remote
 * branch to still equal `refs/remotes/origin/<branch>` (`R0`). On success
 * advances `refs/remotes/origin/<branch>` to `L`.
 *
 * `L` must descend from `R0` through a linear first-parent chain of local
 * commits. Objects are selected per commit by tree diff against its parent
 * (no history walk) and sent as an undeltified pack. Nothing is uploaded when
 * the remote has moved since the last fetch; a later replay loop is expected
 * to fetch, rebuild on the new tip, and push again.
 * @param {import('../stores/store-types.js').Repo} repo
 * @param {Object} options
 * @param {string} options.url - Repository URL
 * @param {string} options.branch - Short branch name
 * @param {HeadersInit} [options.headers] - Sent unchanged with every request
 * @param {Function} [options.fetch=globalThis.fetch]
 * @returns {Promise<{ ref: string, oldOid: string, newOid: string, objectCount: number, isUpToDate: boolean }>}
 *   `objectCount` is the number of objects sent (0 when up to date)
 * @throws {GitError} `NotFound` when the local branch or remote-tracking ref
 *   is missing; `InvalidRef` when either is not a direct oid;
 *   `PushRejected` with `data.reason`:
 *   - `'remote-moved'` (`data.expected`, `data.actual`): the remote branch
 *     no longer equals `R0` (or is gone; `actual` is `null`)
 *   - `'non-fast-forward'`: the chain from `L` reaches a missing commit or a
 *     shallow boundary before `R0`
 *   - `'unpack-failed'` (`data.message`): the server could not unpack
 *   - `'rejected'` (`data.message`): the server refused the update, for
 *     example a hook or a race after discovery
 *
 *   `PushRejected` also carries `data.remoteMessage` (hook output) once the
 *   pack was sent. `Unsupported` (`reason: 'non-linear-push'`) for a merge
 *   commit in the chain, or (`reason: 'missing-capability'`) when the server
 *   lacks `report-status` or `side-band-64k`; `Conflict` when the
 *   remote-tracking ref moved locally meanwhile; any discovery, HTTP or
 *   protocol error
 */
export async function pushBranch(repo, options) {
    const {
        url,
        branch,
        headers,
        fetch: fetchOption,
    } = options ?? {};

    const { objects, refs } = repo;
    const ref = branchRef(branch);
    const trackingRef = remoteBranchRef(branch);

    const localOid = await readDirectRef(refs, ref);
    const oldOid = await readDirectRef(refs, trackingRef);

    const advertisement = await discoverRefs({ url, service: SERVICE, headers, fetch: fetchOption });
    const remoteOid = advertisement.refs.get(ref) ?? null;
    if (remoteOid !== oldOid) {
        throw new GitError('PushRejected', `Remote ${ ref } moved since the last fetch`, {
            data: { reason: 'remote-moved', ref, expected: oldOid, actual: remoteOid },
        });
    }

    if (localOid === oldOid) {
        return { ref, oldOid, newOid: localOid, objectCount: 0, isUpToDate: true };
    }

    const capabilities = selectReceivePackCapabilities(advertisement.capabilities);
    const oids = await selectPushObjects(objects, await readShallowOids(refs), localOid, oldOid);
    const pack = await writePack(objects, oids);

    const body = writeReceivePackRequest({ oldOid, newOid: localOid, ref, capabilities, pack });
    const response = await postService({ url, service: SERVICE, body, headers, fetch: fetchOption });
    const report = await readReportStatus(createPktLineReader(response.body));
    assertPushAccepted(report, ref);

    if (!await refs.update(trackingRef, localOid, oldOid)) {
        throw new GitError('Conflict', `${ trackingRef } moved during push`, {
            data: { ref: trackingRef, expected: oldOid, actual: await refs.read(trackingRef) },
        });
    }

    return { ref, oldOid, newOid: localOid, objectCount: oids.length, isUpToDate: false };
}

/**
 * Creates a branch on the remote pointing at a local commit, for example to
 * keep a copy of local work under another name. The branch must not exist
 * on the remote. No local ref changes; only the shallow record is read, to
 * bound the walk.
 *
 * Objects are selected as {@link pushBranch} does, along the linear
 * first-parent chain from `oid` back to `baseOid`. The caller guarantees the
 * remote has `baseOid` and everything reachable from it; otherwise the
 * remote refuses the pack.
 * @param {import('../stores/store-types.js').Repo} repo
 * @param {Object} options
 * @param {string} options.url - Repository URL
 * @param {string} options.branch - Short branch name, such as
 *   `conflicts/w1/20260101T000000000Z-0123abcd`
 * @param {string} options.oid - The commit the new branch points at
 * @param {string} options.baseOid - A commit the remote already has, on
 *   `oid`'s first-parent chain
 * @param {HeadersInit} [options.headers] - Sent unchanged with every request
 * @param {Function} [options.fetch=globalThis.fetch]
 * @returns {Promise<{ ref: string, oid: string, objectCount: number }>}
 * @throws {GitError} `InvalidArgument` for a bad branch name or a malformed
 *   oid; `PushRejected` with `reason: 'remote-moved'` (`expected: null`,
 *   `actual`) when the branch already exists, detected from discovery alone
 *   before anything is uploaded; any other {@link pushBranch} error from
 *   object selection or the remote's report
 */
export async function createRemoteBranch(repo, options) {
    const {
        url,
        branch,
        oid,
        baseOid,
        headers,
        fetch: fetchOption,
    } = options ?? {};

    const { objects, refs } = repo;
    const ref = branchRef(branch);
    assertOid(oid, 'oid');
    assertOid(baseOid, 'baseOid');

    const advertisement = await discoverRefs({ url, service: SERVICE, headers, fetch: fetchOption });
    const remoteOid = advertisement.refs.get(ref) ?? null;
    if (remoteOid !== null) {
        throw new GitError('PushRejected', `Remote ${ ref } already exists`, {
            data: { reason: 'remote-moved', ref, expected: null, actual: remoteOid },
        });
    }

    const capabilities = selectReceivePackCapabilities(advertisement.capabilities);
    const oids = await selectPushObjects(objects, await readShallowOids(refs), oid, baseOid);
    const pack = await writePack(objects, oids);

    // The all-zero old oid asks the remote to create the ref, and makes the
    // update fail if another writer created it after discovery.
    const body = writeReceivePackRequest({ oldOid: ZERO_OID, newOid: oid, ref, capabilities, pack });
    const response = await postService({ url, service: SERVICE, body, headers, fetch: fetchOption });
    const report = await readReportStatus(createPktLineReader(response.body));
    assertPushAccepted(report, ref);

    return { ref, oid, objectCount: oids.length };
}


function assertOid(value, label) {
    if (typeof value !== 'string' || !HEX_OID_PATTERN.test(value)) {
        throw new GitError('InvalidArgument', `Malformed ${ label }: ${ value }`, {
            data: { reason: 'invalid-oid', [label]: value },
        });
    }
}

async function readDirectRef(refs, name) {
    const value = await refs.read(name);

    if (value === null) {
        throw new GitError('NotFound', `Ref ${ name } not found`, { data: { ref: name } });
    }
    if (!HEX_OID_PATTERN.test(value)) {
        throw new GitError('InvalidRef', `Ref ${ name } is not a direct oid`, { data: { ref: name, value } });
    }
    return value;
}

// Walks the first-parent chain from localOid back to remoteOid and collects
// each commit plus the trees and blobs it introduces relative to its parent.
// The server has everything reachable from remoteOid, so by induction this is
// exactly what it lacks (minus blobs it happens to have under other paths).
async function selectPushObjects(objects, shallowOids, localOid, remoteOid) {
    const shallowSet = new Set(shallowOids);
    const selected = new Set();
    let commitOid = localOid;

    while (commitOid !== remoteOid) {
        // A shallow boundary's parents are not local, so the chain cannot be
        // proven to reach the remote tip.
        if (shallowSet.has(commitOid)) {
            throw nonFastForward(localOid, remoteOid, commitOid);
        }

        const commit = await readLocalCommit(objects, commitOid, localOid, remoteOid);
        if (commit.parents.length !== 1) {
            throw new GitError('Unsupported', `Commit ${ commitOid } has ${ commit.parents.length } parents; only linear pushes are supported`, {
                data: { reason: 'non-linear-push', oid: commitOid },
            });
        }

        const parentOid = commit.parents[0];
        const parent = await readLocalCommit(objects, parentOid, localOid, remoteOid);
        const { trees, blobs } = await collectNewObjects(objects, parent.tree, commit.tree);

        selected.add(commitOid);
        for (const oid of [ ...trees, ...blobs ]) {
            selected.add(oid);
        }

        commitOid = parentOid;
    }

    return [ ...selected ];
}

async function readLocalCommit(objects, oid, localOid, remoteOid) {
    try {
        return await readCommit(objects, oid);
    } catch (error) {
        if (isGitError(error, 'NotFound')) {
            throw nonFastForward(localOid, remoteOid, oid, error);
        }
        throw error;
    }
}

function nonFastForward(localOid, remoteOid, stopOid, cause) {
    return new GitError('PushRejected', `${ localOid } does not descend from the remote tip ${ remoteOid }`, {
        data: { reason: 'non-fast-forward', expected: remoteOid, actual: localOid, oid: stopOid },
        cause,
    });
}

function assertPushAccepted(report, ref) {
    const { unpackStatus, refStatuses, remoteMessage } = report;

    if (unpackStatus !== 'ok') {
        throw new GitError('PushRejected', `Remote failed to unpack: ${ unpackStatus }`, {
            data: { reason: 'unpack-failed', ref, message: unpackStatus, remoteMessage },
        });
    }

    const status = refStatuses.get(ref);
    if (status === undefined) {
        throw new GitError('ProtocolError', `report-status has no result for ${ ref }`, {
            data: { reason: 'bad-report-status', ref },
        });
    }
    if (!status.isOk) {
        const detail = remoteMessage ? `\n${ remoteMessage }` : '';
        throw new GitError('PushRejected', `Remote rejected ${ ref }: ${ status.reason }${ detail }`, {
            data: { reason: 'rejected', ref, message: status.reason, remoteMessage },
        });
    }
}
