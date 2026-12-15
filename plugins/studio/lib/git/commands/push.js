/**
 * Push of one branch's local commits over smart HTTP.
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
// The old oid of a ref update that creates the ref.
const ZERO_OID = '0'.repeat(40);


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
 * Pushes `refs/heads/<branch>`, a root commit, to a remote that has no refs
 * at all, creating the branch there. On success creates
 * `refs/remotes/origin/<branch>` pointing at the commit.
 *
 * The pack holds the commit, its root tree (even the empty tree), and every
 * tree and blob below it. The update's old oid is all zeros, so the remote
 * refuses it when another writer created the branch after discovery.
 * @param {import('../stores/store-types.js').Repo} repo
 * @param {Object} options
 * @param {string} options.url - Repository URL
 * @param {string} options.branch - Short branch name
 * @param {HeadersInit} [options.headers] - Sent unchanged with every request
 * @param {Function} [options.fetch=globalThis.fetch]
 * @returns {Promise<{ ref: string, newOid: string, objectCount: number }>}
 *   `objectCount` is the number of objects sent
 * @throws {GitError} `NotFound` when the local branch or its commit is
 *   missing; `InvalidRef` when the branch is not a direct oid;
 *   `InvalidArgument` (`reason: 'invalid-parents'`, `data.oid`) when the
 *   commit has a parent; `PushRejected` with `data.reason`:
 *   - `'remote-not-empty'` (`data.url`, `data.ref`, `data.actual`): the
 *     remote advertises at least one ref; `actual` is the advertised oid of
 *     `ref`, or `null`. Detected from discovery alone, before anything is
 *     uploaded
 *   - `'unpack-failed'` (`data.message`): the server could not unpack
 *   - `'rejected'` (`data.message`): the server refused the update, for
 *     example a hook, or another writer created the branch after discovery
 *
 *   `PushRejected` also carries `data.remoteMessage` (hook output) once the
 *   pack was sent. `Unsupported` (`reason: 'missing-capability'`) when the
 *   server lacks `report-status` or `side-band-64k`; `Conflict` when the
 *   remote-tracking ref was created locally meanwhile; any discovery, HTTP
 *   or protocol error
 */
export async function pushInitialCommit(repo, options) {
    const {
        url,
        branch,
        headers,
        fetch: fetchOption,
    } = options ?? {};

    const { objects, refs } = repo;
    const ref = branchRef(branch);
    const trackingRef = remoteBranchRef(branch);

    const newOid = await readDirectRef(refs, ref);
    const commit = await readCommit(objects, newOid);
    if (commit.parents.length > 0) {
        throw new GitError('InvalidArgument', `Commit ${ newOid } has ${ commit.parents.length } parents; an initial commit has none`, {
            data: { reason: 'invalid-parents', oid: newOid },
        });
    }

    const advertisement = await discoverRefs({ url, service: SERVICE, headers, fetch: fetchOption });
    if (advertisement.refs.size > 0) {
        const actual = advertisement.refs.get(ref) ?? null;
        throw new GitError('PushRejected', `Remote ${ url } is not empty`, {
            data: { reason: 'remote-not-empty', url, ref, actual },
        });
    }

    const capabilities = selectReceivePackCapabilities(advertisement.capabilities);

    // collectNewObjects() never returns the empty tree (it equals its "none"),
    // so the root tree is always added here.
    const { trees, blobs } = await collectNewObjects(objects, null, commit.tree);
    const oids = [ ...new Set([ newOid, commit.tree, ...trees, ...blobs ]) ];
    const pack = await writePack(objects, oids);

    const body = writeReceivePackRequest({ oldOid: ZERO_OID, newOid, ref, capabilities, pack });
    const response = await postService({ url, service: SERVICE, body, headers, fetch: fetchOption });
    const report = await readReportStatus(createPktLineReader(response.body));
    assertPushAccepted(report, ref);

    if (!await refs.update(trackingRef, newOid, null)) {
        throw new GitError('Conflict', `${ trackingRef } was created during push`, {
            data: { ref: trackingRef, expected: null, actual: await refs.read(trackingRef) },
        });
    }

    return { ref, newOid, objectCount: oids.length };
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
