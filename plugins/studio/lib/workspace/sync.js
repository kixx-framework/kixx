/**
 * Sync of a workspace with its remote branch: the first sync clones the
 * branch into the VFS; later syncs commit the local changes, fetch, replay
 * onto a moved remote, push, apply remote changes to the VFS and prune. A
 * local change that conflicts with a remote one stops the sync: nothing is
 * pushed or changed.
 *
 * Comments here name the commits of one sync with single letters:
 *
 * - S: the last synced commit, the base of both sides.
 * - O: the `onto` commit; when given and not S, it replaces S as the base
 *   the local changes are committed on and remote changes are measured from.
 * - L: the local commit, the local changes committed on S (or O).
 * - R: the remote tip fetched in an attempt.
 * - P: the candidate pushed in an attempt, which the VFS matches afterward.
 * - V: the VFS snapshot, the wanted files at r1.
 * - r1: the VFS rev at the start of the sync or clone.
 * @module workspace/sync
 */

import {
    GitError,
    MODES,
    cloneRepo,
    diffTrees,
    fetchBranch,
    pushBranch,
    pushInitialCommit,
    readCommit,
    readTree,
    writeCommit,
    writeTreeWithEdits,
} from '../git/index.js';
import { isRootEmpty, listChanges, listFilesAt } from '../vfs/tree.js';
import { applyRemoteChanges, assertStorableEntry, listCloneFiles } from './apply.js';
import { buildInitialChanges, buildLocalChanges, fromTreeChange, listTreeFilesAt, takeSnapshot, toTreeEdits } from './local-changes.js';
import { compareUtf8, listAncestors, toGitPath } from './paths.js';
import { pruneWorkspace } from './prune.js';


const MAX_PUSH_ATTEMPTS = 5;
const MAX_MESSAGE_LINES = 20;

// A hook, a protected branch or a race can refuse a push; only a remote that
// moved is worth a replay.
const RETRYABLE_PUSH_REASONS = new Set([ 'remote-moved', 'rejected' ]);

const STATUS_LETTERS = { added: 'A', modified: 'M', deleted: 'D' };


/**
 * @typedef {Object} SyncContext
 * @property {import('../vfs/file-system.js').SqliteStorage} storage
 * @property {import('../git/stores/store-types.js').Repo} repo - The SQLite
 *   object and ref stores
 * @property {{url: string, headers: (HeadersInit|undefined), fetch: (Function|undefined)}} network -
 *   The remote; within a sync, `fetch` is that sync's backoff wrapper
 *   (`git/protocol/backoff.js`) over `remote.fetch`
 * @property {string} branch - The short branch name
 * @property {import('./workspace.js').Identity} identity - The workspace
 *   identity
 * @property {function(): number} now - Milliseconds since the epoch
 * @property {number} gcGraceMs
 * @property {number} versionRetentionMs - How long prune keeps a version
 *   after it was replaced; see `workspace/prune.js`
 * @property {number} maxVersions - The most versions prune keeps
 * @property {number} maxCheckpoints - The most checkpoints kept; see
 *   `workspace/checkpoint.js`
 */


/**
 * The first sync: clones the branch into an empty VFS, or, when the remote
 * has no refs at all, pushes the draft as the branch's first commit. Either
 * way records the synced state in one transaction.
 *
 * With an empty VFS it clones; a remote with no refs (`'empty-repository'`)
 * takes the initial-commit path with no files. With a non-empty VFS it goes
 * straight to that path, which only an empty remote accepts. The path
 * commits every VFS file at r1 except ignored ones as a root commit
 * (default message `Initial commit` and the `A <path>` lines), pushes it
 * with {@link pushInitialCommit}, and records it as synced at r1. Writes
 * made after r1 stay local changes for the next sync.
 *
 * When the push finds the remote not empty and the remote branch is X, a
 * root commit this store holds (an earlier initial push whose response was
 * lost), X is adopted. When tree(X) equals the tree just built, X is
 * recorded as if this sync had pushed it, with `isPushed: false` and every
 * file in `committed`. Otherwise (the draft changed after the lost push)
 * the built tree is committed as a child of X (default message from
 * {@link formatCommitMessage}) and pushed with {@link pushBranch}; the
 * result has `isPushed: true` and the changes from tree(X) in `committed`.
 * @param {SyncContext} context
 * @param {Object} [syncOptions] - The options of the `sync()` call
 * @param {string} [syncOptions.message] - The message of the commit this
 *   sync makes: the initial commit, or the child of an adopted commit
 * @param {import('./workspace.js').Identity} [syncOptions.identity] - The
 *   initial commit's author; the workspace identity when omitted
 * @param {string} [syncOptions.onto] - Must be absent: there is no
 *   remote-tracking commit to match yet
 * @returns {Promise<import('./workspace.js').SyncResult>}
 * @throws {GitError} `InvalidArgument` (`'stale-onto'`, `data.expected`
 *   `null`, `data.actual` the given `onto`) when `onto` is given, before
 *   anything is cloned; `Conflict` (`'workspace-not-empty'`, with the
 *   `PushRejected` `'remote-not-empty'` as `cause`) when the VFS is not
 *   empty and the remote has refs; `PushRejected` (`'remote-not-empty'`)
 *   when the VFS is empty and another writer created a ref after the clone
 *   found none; `Unsupported` as {@link assertStorableEntry}; any clone or
 *   push error, including a `pushBranch` error after an adoption (for
 *   example `'remote-moved'` when the remote moved past X). A failure leaves no refs and changes nothing in the VFS or
 *   the `ws_` tables
 */
export async function cloneWorkspace(context, syncOptions) {
    const { onto } = syncOptions ?? {};
    const { storage, repo, network, branch, now } = context;
    const { sql } = storage;

    // Before the clone there is no remote-tracking commit, so any onto is
    // stale.
    if (onto !== undefined) {
        throw createStaleOntoError(null, onto);
    }

    // One synchronous block: the emptiness check, r1 and the file list
    // describe the same rev.
    const isVfsEmpty = isRootEmpty(sql);
    const { rev } = listChanges(sql, Number.MAX_SAFE_INTEGER);
    const files = isVfsEmpty ? [] : listFilesAt(sql, '/');

    // A clone that crashed before population left refs behind, and
    // cloneRepo refuses a store with refs. Its objects are reused.
    await deleteCloneRefs(repo.refs, branch);

    if (!isVfsEmpty) {
        return await pushDraftAsInitialCommit(context, syncOptions, { rev, files, isVfsEmpty });
    }

    let oid;
    try {
        ({ oid } = await cloneRepo(repo, { ...network, branch }));
    } catch (error) {
        if (error.name === 'GitError' && error.code === 'NotFound' && error.data?.reason === 'empty-repository') {
            return await pushDraftAsInitialCommit(context, syncOptions, { rev, files, isVfsEmpty });
        }
        throw error;
    }

    let changes;
    try {
        changes = await listCloneFiles(repo.objects, (await readCommit(repo.objects, oid)).tree);
    } catch (error) {
        await deleteCloneRefs(repo.refs, branch);
        throw error;
    }

    const applied = applyRemoteChanges(storage, { changes, rev, commit: oid, now: now() });

    return {
        isCloned: true,
        commit: oid,
        previousCommit: null,
        isPushed: false,
        committed: [],
        pulled: changes.map(toPathStatus),
        deferred: applied.deferred,
        replacedUntracked: applied.replacedUntracked,
        attempts: 0,
        pruned: { objects: 0, shallowAdded: 0, shallowRemoved: 0, versionsDropped: 0, tombstones: applied.tombstones },
    };
}

/**
 * Syncs a cloned workspace. Takes the snapshot and commits the local
 * changes as L on S, then up to 5 times: fetches the remote tip R (only new
 * objects), replays the local changes onto R when it moved, and pushes the
 * candidate P. Finally applies `diffTrees(tree(V), tree(P))` to the VFS in
 * one transaction (writes made during the sync are deferred, never
 * clobbered), records P as synced, and prunes.
 *
 * With `onto` (O), the local changes are still V against tree(S), but they
 * are rebased onto tree(O) and committed as L with parent O: a written path
 * wins over O (a file/directory clash deletes O's side), a write equal to
 * O's version and a deletion of a path O has no blob at are dropped, and
 * every other path keeps O's version. O then replaces S as the base: remote
 * changes are `diffTrees(tree(O), tree(R))` and the stop error reports
 * `baseCommit` O. When L adds nothing to O and the remote has not moved,
 * nothing is pushed and the workspace becomes synced at O. `committed`
 * lists the changes relative to O; `previousCommit` stays S. Any `onto`, including S itself, stops counting
 * paths a previous sync deferred as remote changes, so their VFS version is
 * committed. Before the snapshot, `onto` must equal
 * `refs/remotes/origin/<branch>`, then be stored; after it, before any
 * write or fetch, the changes from tree(S) to tree(O) must pass
 * {@link assertStorableEntry}.
 *
 * The remote changes are `diffTrees(tree(S), tree(R))` plus every path a
 * previous sync deferred, which counts as a remote change to its version in
 * `tree(R)`. A local change that conflicts with one (see
 * {@link partitionLocalChanges}) rejects the attempt: nothing is pushed,
 * applied or pruned. Non-conflicting local changes are replayed onto R.
 *
 * A failure before the apply changes nothing the next sync depends on: the
 * VFS, `ws_` tables and local changes stay as they were, and the next sync
 * starts again from S. Only refs and unreferenced objects may be left
 * behind. A failure of the final prune (for example a missing root
 * object) rejects after the push, the apply and the branch ref update: the
 * sync's work is done, and the next sync or prune retries.
 * @param {SyncContext} context
 * @param {Object} [syncOptions]
 * @param {string} [syncOptions.message] - The commit message; when
 *   omitted, {@link formatCommitMessage} lists the changes
 * @param {import('./workspace.js').Identity} [syncOptions.identity] - The
 *   author and committer; the workspace identity when omitted
 * @param {string} [syncOptions.onto] - A commit oid that must equal
 *   `refs/remotes/origin/<branch>` (the `remoteCommit` of a stopped sync)
 * @returns {Promise<import('./workspace.js').SyncResult>}
 * @throws {GitError} `InvalidArgument` (`'stale-onto'`, `data.expected` the
 *   remote-tracking commit, `data.actual` the given `onto`) when `onto` is
 *   not the remote-tracking commit; `NotFound` (`data.oid`) when `onto` is
 *   not stored; both change nothing. `Unsupported` (`'symlink'`,
 *   `'submodule'`, `'invalid-path'`, with `data.path`) when the remote (or
 *   tree(O)) brings content the VFS cannot hold, checked before conflicts;
 *   `Conflict` (`'diverged'`) when a local change
 *   conflicts with the remote tip of an attempt: `data.baseCommit` (S, or
 *   O), `localCommit` (L), `remoteCommit` (R) and `conflicts`, one
 *   `{ path, baseOid, baseMode, localOid, localMode, remoteOid, remoteMode }`
 *   per clashing path, sorted by UTF-8 bytes, each pair the blob at `path`
 *   in the base tree, tree(L) and tree(R), or `null` where that tree has no
 *   blob there. A file against a directory is reported once, at the file's path;
 *   `PushRejected` (`'retries-exhausted'`, `data.attempts`,
 *   `cause`) when the remote kept moving, or the push error itself when the
 *   remote refused without moving; any fetch or push error
 */
export async function syncWorkspace(context, syncOptions) {
    const { message, identity: identityOverride, onto } = syncOptions ?? {};
    const { storage, repo, network, branch, now } = context;
    const { objects, refs } = repo;
    const identity = identityOverride ?? context.identity;
    const ref = `refs/heads/${ branch }`;

    // Checked before the snapshot and any write or fetch, so a rejection
    // changes nothing. Stale comes first: a pruned old remoteCommit is
    // better reported as stale than as missing.
    let ontoTree = null;
    if (onto !== undefined) {
        const tracking = await refs.read(`refs/remotes/origin/${ branch }`);
        if (onto !== tracking) {
            throw createStaleOntoError(tracking, onto);
        }
        ontoTree = (await readCommit(objects, onto)).tree;
    }

    // The snapshot is one synchronous block; everything after it is keyed
    // by its rev (r1).
    const snapshot = takeSnapshot(storage);
    const syncedCommit = snapshot.syncedCommit;
    const localChanges = await buildLocalChanges(objects, snapshot);
    const syncedTree = (await readCommit(objects, syncedCommit)).tree;

    const baseCommit = onto ?? syncedCommit;
    const isRebase = baseCommit !== syncedCommit;
    const baseTree = isRebase ? ontoTree : syncedTree;

    // tree(S) holds only storable content, so checking S to O covers all of
    // tree(O); the fetch only checks O to R.
    if (isRebase) {
        assertStorableChanges((await diffTrees(objects, syncedTree, baseTree)).map(fromTreeChange));
    }

    const treeCache = new Map();

    // tree(V): the VFS's wanted files at r1, which the final apply diffs
    // against.
    const vfsTree = localChanges.length === 0
        ? syncedTree
        : await writeTreeWithEdits(objects, syncedTree, toTreeEdits(localChanges));

    const commitChanges = isRebase
        ? await rebaseLocalChanges(objects, localChanges, baseTree, treeCache)
        : localChanges;

    let localCommit = baseCommit;
    let localTree = baseTree;
    let author = null;
    let commitMessage = null;

    if (commitChanges.length > 0) {
        author = toSignature(identity, now());
        commitMessage = message ?? formatCommitMessage(commitChanges);
        localTree = isRebase ? await writeTreeWithEdits(objects, baseTree, toTreeEdits(commitChanges)) : vfsTree;
        localCommit = await writeCommit(objects, { tree: localTree, parents: [ baseCommit ], author, message: commitMessage });
    }
    await setBranchRef(refs, ref, localCommit);

    async function fetchRemote() {
        return await fetchBranch(repo, { ...network, branch, depth: null });
    }

    // Builds the candidate P for the remote tip R: L itself when nothing
    // changed remotely, otherwise the local changes replayed on R. Rejects
    // when a local change conflicts with a remote one.
    async function buildCandidate(remoteCommit) {
        const isRemoteMoved = remoteCommit !== baseCommit;
        const remoteTree = isRemoteMoved ? (await readCommit(objects, remoteCommit)).tree : baseTree;
        const remoteChanges = isRemoteMoved ? (await diffTrees(objects, baseTree, remoteTree)).map(fromTreeChange) : [];

        assertStorableChanges(remoteChanges);

        // A caller passing onto has resolved the deferred paths, even with
        // onto equal to S, so they stop counting as remote changes.
        if (onto === undefined) {
            remoteChanges.push(...await listDeferredChanges(objects, remoteTree, snapshot.deferred, remoteChanges, treeCache));
        }

        const { replayed, conflicts } = partitionLocalChanges(commitChanges, remoteChanges);

        // Rejecting before any push, apply or prune keeps the failed-sync
        // guarantee: the next sync starts again from S.
        if (conflicts.length > 0) {
            const trees = { baseTree, localTree, remoteTree };
            const details = await describeConflicts(objects, conflicts, trees, treeCache);

            throw new GitError('Conflict', `${ details.length } path(s) conflict with remote commit ${ remoteCommit }`, {
                data: { reason: 'diverged', baseCommit, localCommit, remoteCommit, conflicts: details },
            });
        }

        // L is already on R. A moved remote always needs a new commit with
        // parent R, even with an equal tree.
        if (!isRemoteMoved) {
            return { candidate: localCommit, replayed: commitChanges };
        }
        if (replayed.length === 0) {
            return { candidate: remoteCommit, replayed };
        }

        const tree = await writeTreeWithEdits(objects, remoteTree, toTreeEdits(replayed));
        if (tree === remoteTree) {
            return { candidate: remoteCommit, replayed };
        }

        const candidate = await writeCommit(objects, {
            tree,
            parents: [ remoteCommit ],
            author,
            committer: toSignature(identity, now()),
            message: commitMessage,
        });
        return { candidate, replayed };
    }

    let remoteCommit = (await fetchRemote()).newOid;
    let attempts = 0;
    let isPushed = false;
    let result;

    for (;;) {
        result = await buildCandidate(remoteCommit);

        if (result.candidate === remoteCommit || result.candidate === baseCommit) {
            break;
        }

        await setBranchRef(refs, ref, result.candidate);
        attempts += 1;

        try {
            await pushBranch(repo, { ...network, branch });
            isPushed = true;
            break;
        } catch (error) {
            if (error.name !== 'GitError' || error.code !== 'PushRejected' || !RETRYABLE_PUSH_REASONS.has(error.data?.reason)) {
                throw error;
            }

            const fetched = await fetchRemote();
            if (fetched.isUpToDate) {
                throw error;
            }
            if (attempts >= MAX_PUSH_ATTEMPTS) {
                throw new GitError('PushRejected', `The remote kept moving; gave up after ${ attempts } push attempts`, {
                    data: { reason: 'retries-exhausted', attempts },
                    cause: error,
                });
            }
            remoteCommit = fetched.newOid;
        }
    }

    const { candidate, replayed } = result;
    const createdAt = now();

    // tree(V) is the VFS's wanted files at r1, so this is exactly what the
    // VFS must change to match P.
    const candidateTree = (await readCommit(objects, candidate)).tree;
    const changes = (await diffTrees(objects, vfsTree, candidateTree)).map(fromTreeChange);

    const applied = applyRemoteChanges(storage, {
        changes,
        rev: snapshot.rev,
        commit: candidate,
        now: createdAt,
    });
    await setBranchRef(refs, ref, candidate);

    const pruned = await pruneWorkspace(context);
    const deferred = new Set(applied.deferred);

    return {
        isCloned: false,
        commit: candidate,
        previousCommit: syncedCommit,
        isPushed,
        committed: (isPushed ? replayed : []).map(toPathStatus),
        pulled: changes.filter((change) => !deferred.has(change.path)).map(toPathStatus),
        deferred: applied.deferred,
        replacedUntracked: applied.replacedUntracked,
        attempts,
        pruned: { ...pruned, tombstones: applied.tombstones },
    };
}

// The initial-commit path of cloneWorkspace: commits the VFS files at r1
// (minus ignored ones) as a root commit, pushes it to the empty remote, and
// records it as synced at r1. Every failure deletes the refs first.
async function pushDraftAsInitialCommit(context, syncOptions, { rev, files, isVfsEmpty }) {
    const { message, identity: identityOverride } = syncOptions ?? {};
    const { storage, repo, network, branch, now } = context;
    const { objects, refs } = repo;
    const identity = identityOverride ?? context.identity;
    const ref = `refs/heads/${ branch }`;

    let committed;
    let commit;
    let isPushed = false;

    try {
        const changes = await buildInitialChanges(objects, files);
        const tree = await writeTreeWithEdits(objects, null, toTreeEdits(changes));
        const author = toSignature(identity, now());

        commit = await writeCommit(objects, {
            tree,
            parents: [],
            author,
            message: message ?? formatInitialCommitMessage(changes),
        });
        committed = changes;
        await setBranchRef(refs, ref, commit);

        try {
            await pushInitialCommit(repo, { ...network, branch });
            isPushed = true;
        } catch (error) {
            const adopted = await findAdoptableCommit(objects, error);
            if (adopted === null) {
                throw error;
            }

            ({ commit, committed, isPushed } = await adoptInitialCommit(context, {
                adopted,
                tree,
                author,
                message,
                initialChanges: changes,
            }));
        }

        await createRef(refs, 'HEAD', `ref: ${ ref }`);
    } catch (error) {
        await deleteCloneRefs(refs, branch);

        if (!isVfsEmpty && isRemoteNotEmpty(error)) {
            throw new GitError('Conflict', 'The first sync needs an empty workspace or an empty remote', {
                data: { reason: 'workspace-not-empty' },
                cause: error,
            });
        }
        throw error;
    }

    const applied = applyRemoteChanges(storage, { changes: [], rev, commit, now: now() });

    return {
        isCloned: true,
        commit,
        previousCommit: null,
        isPushed,
        committed: committed.map(toPathStatus),
        pulled: [],
        deferred: [],
        replacedUntracked: [],
        attempts: 1,
        pruned: { objects: 0, shallowAdded: 0, shallowRemoved: 0, versionsDropped: 0, tombstones: applied.tombstones },
    };
}

// Adopts X, the root commit an earlier initial push left on the remote, as
// the remote-tracking commit. When tree(X) is T (the tree just built from the
// VFS at r1), X is the synced commit, as a successful push would have made
// it; its files count as committed. Otherwise the draft changed after the
// lost push: T is committed as a child of X and pushed, and the changes from
// tree(X) to T are committed. A failure is left to the caller's cleanup.
async function adoptInitialCommit(context, { adopted, tree, author, message, initialChanges }) {
    const { repo, network, branch } = context;
    const { objects, refs } = repo;
    const ref = `refs/heads/${ branch }`;

    await createRef(refs, `refs/remotes/origin/${ branch }`, adopted);

    const adoptedTree = (await readCommit(objects, adopted)).tree;
    if (adoptedTree === tree) {
        await setBranchRef(refs, ref, adopted);
        return { commit: adopted, committed: initialChanges, isPushed: false };
    }

    const changes = (await diffTrees(objects, adoptedTree, tree)).map(fromTreeChange);
    const child = await writeCommit(objects, {
        tree,
        parents: [ adopted ],
        author,
        message: message ?? formatCommitMessage(changes),
    });
    await setBranchRef(refs, ref, child);
    await pushBranch(repo, { ...network, branch });

    return { commit: child, committed: changes, isPushed: true };
}

// An initial push whose response was lost left the remote branch at a root
// commit this store holds. Only this workspace could have built and stored
// it, so it can be adopted whatever its tree. Returns its oid, or null when
// the error is anything else.
async function findAdoptableCommit(objects, error) {
    const actual = isRemoteNotEmpty(error) ? error.data.actual : null;
    if (actual === null) {
        return null;
    }

    let remoteCommit;
    try {
        remoteCommit = await readCommit(objects, actual);
    } catch (readError) {
        if (readError.name === 'GitError' && (readError.code === 'NotFound' || readError.code === 'ParseError')) {
            return null;
        }
        throw readError;
    }

    return remoteCommit.parents.length === 0 ? actual : null;
}

function isRemoteNotEmpty(error) {
    return error?.name === 'GitError' && error.code === 'PushRejected' && error.data?.reason === 'remote-not-empty';
}

async function createRef(refs, name, value) {
    if (!await refs.update(name, value, null)) {
        throw new GitError('Conflict', `Ref ${ name } was created during the first sync`, {
            data: { ref: name, expected: null, actual: await refs.read(name) },
        });
    }
}

/**
 * Splits local changes against remote changes to the same base S. A
 * local change identical to a remote one (same path, oid and mode) is
 * dropped. It conflicts when the remote changed the same path differently,
 * or when both sides leave an entry and one path is a proper ancestor of
 * the other (a file where the other side has a directory). Deletions need
 * no ancestor rule: a type change always deletes the leaf itself too, so it
 * meets the deletion on the same path.
 * @param {import('./local-changes.js').LocalChange[]} localChanges
 * @param {import('./local-changes.js').LocalChange[]} remoteChanges
 * @returns {{replayed: Array, identical: Array, conflicts: Array}} Local
 *   changes, in their original order
 */
export function partitionLocalChanges(localChanges, remoteChanges) {
    const remoteByPath = new Map(remoteChanges.map((change) => [ change.path, change ]));
    const remoteEntryAncestors = new Set();

    for (const change of remoteChanges) {
        if (change.newOid !== null) {
            listAncestors(change.path).forEach((ancestor) => remoteEntryAncestors.add(ancestor));
        }
    }

    const replayed = [];
    const identical = [];
    const conflicts = [];

    for (const change of localChanges) {
        const remote = remoteByPath.get(change.path);

        if (remote !== undefined) {
            if (remote.newOid === change.newOid && remote.newMode === change.newMode) {
                identical.push(change);
            } else {
                conflicts.push(change);
            }
        } else if (change.newOid !== null && isAncestorClash(change.path, remoteByPath, remoteEntryAncestors)) {
            conflicts.push(change);
        } else {
            replayed.push(change);
        }
    }

    return { replayed, identical, conflicts };
}

/**
 * Formats the default commit message: `Update 1 file` or
 * `Update <n> files`, a blank line, then one `A|M|D <git path>` line
 * (added, modified, deleted; the path without its leading `/`) for each of
 * the first 20 changes, then `... and <k> more` when there are more, and a
 * final newline.
 * @param {import('./local-changes.js').LocalChange[]} changes - At least one
 * @returns {string}
 */
export function formatCommitMessage(changes) {
    const count = changes.length;
    return `Update ${ count } ${ count === 1 ? 'file' : 'files' }\n\n${ listMessageLines(changes).join('\n') }\n`;
}

/**
 * Formats the default message of a first commit: `Initial commit`, then,
 * when files are committed, a blank line and the lines
 * {@link formatCommitMessage} writes; a final newline.
 * @param {import('./local-changes.js').LocalChange[]} changes - May be empty
 * @returns {string}
 */
export function formatInitialCommitMessage(changes) {
    if (changes.length === 0) {
        return 'Initial commit\n';
    }
    return `Initial commit\n\n${ listMessageLines(changes).join('\n') }\n`;
}


// One `A|M|D <git path>` line for each of the first 20 changes, then
// `... and <k> more` when there are more.
function listMessageLines(changes) {
    const lines = changes
        .slice(0, MAX_MESSAGE_LINES)
        .map((change) => `${ STATUS_LETTERS[change.status] } ${ toGitPath(change.path) }`);

    if (changes.length > MAX_MESSAGE_LINES) {
        lines.push(`... and ${ changes.length - MAX_MESSAGE_LINES } more`);
    }
    return lines;
}

// Turns local changes against tree(S) into changes against tree(O): the
// written paths win over O, and every other path keeps O's version. A write
// that clashes with O's file/directory layout deletes O's side, so the tree
// stays valid with the VFS winning instead of failing with 'path-conflict'.
async function rebaseLocalChanges(objects, changes, ontoTree, treeCache) {
    const byPath = new Map();

    for (const change of changes) {
        const found = await findFirstBlob(objects, ontoTree, change.path, treeCache);
        const atPath = found?.path === change.path ? found : null;

        if (change.newOid === null) {
            if (atPath !== null) {
                byPath.set(change.path, toDeletion(change.path, atPath));
            }
            continue;
        }

        if (atPath !== null && atPath.oid === change.newOid && atPath.mode === change.newMode) {
            continue;
        }

        byPath.set(change.path, {
            path: change.path,
            status: atPath === null ? 'added' : 'modified',
            oldOid: atPath?.oid ?? null,
            newOid: change.newOid,
            oldMode: atPath?.mode ?? null,
            newMode: change.newMode,
        });

        // O's file at an ancestor, or O's files under the path when O has a
        // directory there (none when the path is absent).
        let clashes = [];
        if (found !== null && found.path !== change.path) {
            clashes = [ [ found.path, found ] ];
        } else if (found === null) {
            clashes = await listTreeFilesAt(objects, ontoTree, change.path, treeCache);
        }

        for (const [ clashPath, entry ] of clashes) {
            if (!byPath.has(clashPath)) {
                byPath.set(clashPath, toDeletion(clashPath, entry));
            }
        }
    }

    return [ ...byPath.values() ].sort((a, b) => compareUtf8(a.path, b.path));
}

function toDeletion(path, entry) {
    return { path, status: 'deleted', oldOid: entry.oid, newOid: null, oldMode: entry.mode, newMode: null };
}

function createStaleOntoError(expected, actual) {
    return new GitError('InvalidArgument', `onto ${ actual } is not the remote-tracking commit ${ expected }`, {
        data: { reason: 'stale-onto', expected, actual },
    });
}

/**
 * Refuses the first new entry of a set of changes the VFS cannot hold.
 * @param {import('./local-changes.js').LocalChange[]} changes - VFS form
 * @returns {void}
 * @throws {GitError} `Unsupported` as `assertStorableEntry` in
 *   `workspace/apply.js`
 */
export function assertStorableChanges(changes) {
    for (const change of changes) {
        if (change.newOid !== null) {
            assertStorableEntry(toGitPath(change.path), change.newMode);
        }
    }
}

// A deferred path holds a local write the remote never saw, made over a
// remote change; it counts as a remote change to its version in tree(R), so
// a local change there is a conflict: the remote side would otherwise
// overwrite it without anyone seeing it. Only path, newOid and newMode
// matter to partitionLocalChanges.
async function listDeferredChanges(objects, remoteTree, deferredPaths, remoteChanges, treeCache) {
    const changedPaths = new Set(remoteChanges.map((change) => change.path));
    const changes = [];

    for (const path of deferredPaths) {
        if (changedPaths.has(path)) {
            continue;
        }

        const entry = (await listTreeFilesAt(objects, remoteTree, path, treeCache)).get(path);
        changes.push({
            path,
            status: entry === undefined ? 'deleted' : 'modified',
            oldOid: null,
            newOid: entry?.oid ?? null,
            oldMode: null,
            newMode: entry?.mode ?? null,
        });
    }

    return changes;
}

// Reports each conflicting change once, where the two sides clash: at the
// highest proper ancestor that is a file in tree(R) or tree(L) (a file
// replacing a directory on either side), else at the change's path. Each
// side is the blob at that path in its tree, or nulls where the path is
// absent or a directory.
async function describeConflicts(objects, conflicts, trees, treeCache) {
    const { baseTree, localTree, remoteTree } = trees;
    const byPath = new Map();

    async function readBlobEntry(treeOid, path) {
        const found = await findFirstBlob(objects, treeOid, path, treeCache);
        return found !== null && found.path === path ? found : null;
    }

    for (const change of conflicts) {
        const remoteFile = await findFirstBlob(objects, remoteTree, change.path, treeCache);
        const localFile = await findFirstBlob(objects, localTree, change.path, treeCache);

        // Both are change.path or one of its ancestors, so the shorter is
        // the higher clash point.
        const path = [ remoteFile?.path, localFile?.path, change.path ]
            .filter((candidate) => candidate !== undefined)
            .reduce((shortest, candidate) => (candidate.length < shortest.length ? candidate : shortest));
        if (byPath.has(path)) {
            continue;
        }

        const base = await readBlobEntry(baseTree, path);
        const local = await readBlobEntry(localTree, path);
        const remote = await readBlobEntry(remoteTree, path);

        byPath.set(path, {
            path,
            baseOid: base?.oid ?? null,
            baseMode: base?.mode ?? null,
            localOid: local?.oid ?? null,
            localMode: local?.mode ?? null,
            remoteOid: remote?.oid ?? null,
            remoteMode: remote?.mode ?? null,
        });
    }

    return [ ...byPath.values() ].sort((a, b) => compareUtf8(a.path, b.path));
}

/**
 * Walks a path's segments down from a tree to the first non-tree entry, and
 * returns it with its path: the entry at `path` itself, or a file at one of
 * its ancestors. Unlike `listTreeFilesAt` it never collects a subtree.
 * @param {import('../git/stores/store-types.js').ObjectStore} objects
 * @param {string} treeOid
 * @param {string} path - A canonical VFS path, not `/`
 * @param {Map<string, Array>} treeCache - Parsed trees by oid, shared
 *   between calls
 * @returns {Promise<{path: string, oid: string, mode: string}|null>} `null`
 *   when a segment is missing or the path is a directory
 * @throws {GitError} `NotFound` when a tree on the walk is missing
 */
export async function findFirstBlob(objects, treeOid, path, treeCache) {
    const segments = path.slice(1).split('/');
    let oid = treeOid;

    for (let i = 0; i < segments.length; i += 1) {
        let entries = treeCache.get(oid);
        if (entries === undefined) {
            entries = await readTree(objects, oid);
            treeCache.set(oid, entries);
        }

        const entry = entries.find((candidate) => candidate.name === segments[i]);
        if (entry === undefined) {
            return null;
        }
        if (entry.mode !== MODES.TREE) {
            return { path: `/${ segments.slice(0, i + 1).join('/') }`, oid: entry.oid, mode: entry.mode };
        }
        oid = entry.oid;
    }

    return null;
}

function isAncestorClash(path, remoteByPath, remoteEntryAncestors) {
    if (remoteEntryAncestors.has(path)) {
        return true;
    }
    return listAncestors(path).some((ancestor) => {
        const remote = remoteByPath.get(ancestor);
        return remote !== undefined && remote.newOid !== null;
    });
}

/**
 * The author or committer of a commit the workspace makes.
 * @param {import('./workspace.js').Identity} identity
 * @param {number} nowMs - Milliseconds since the epoch
 * @returns {import('../git/object/commit.js').Identity} `timezone` `+0000`
 */
export function toSignature(identity, nowMs) {
    return {
        name: identity.name,
        email: identity.email,
        timestamp: Math.floor(nowMs / 1000),
        timezone: '+0000',
    };
}

function toPathStatus(change) {
    return { path: change.path, status: change.status };
}

// The workspace owns its branch ref; the compare-and-swap catches a second
// instance over the same storage.
async function setBranchRef(refs, ref, oid) {
    const current = await refs.read(ref);
    if (current === oid) {
        return;
    }
    if (!await refs.update(ref, oid, current)) {
        throw new GitError('Conflict', `${ ref } moved during the sync`, {
            data: { ref, expected: current, actual: await refs.read(ref) },
        });
    }
}

async function deleteCloneRefs(refs, branch) {
    await refs.delete('HEAD');
    await refs.delete(`refs/heads/${ branch }`);
    await refs.delete(`refs/remotes/origin/${ branch }`);
    for (const { name } of await refs.list('shallow/')) {
        await refs.delete(name);
    }
}
