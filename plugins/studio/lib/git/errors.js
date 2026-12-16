/**
 * @module git/errors
 */

/**
 * The single error type thrown by the git core, and by the workspace library
 * built on it, for failures caused by user input, remote data or stored
 * state. Callers branch on `name`, `code` and `data.reason`, never on the
 * message text or `instanceof` (two copies of the library have distinct
 * classes). Programmer errors, such as a missing required option, throw
 * `TypeError` instead.
 *
 * Codes, with each `data.reason` and the other `data` fields:
 * - `NotFound`: a ref, branch or object is missing. Without a reason,
 *   `data.oid` (and `data.path` for a file) names a missing object, or
 *   `data.ref` a missing ref. Reasons: `'empty-repository'` (`data.url`) and
 *   `'branch-not-found'` (`data.branch`) when the remote lacks the branch;
 *   `'no-default-branch'` when a clone without `branch` finds the remote
 *   `HEAD` missing or not a branch; `'commit-unavailable'` (`data.oid`,
 *   `data.url`, `data.message`; the `ProtocolError` `'remote-error'` as
 *   `cause` when the server refused) when `fetchCommit` finds the remote
 *   without refs or refusing the oid; `'not-cloned'` (workspace) before the
 *   first sync.
 * - `AlreadyExists`: a clone into a RefStore that already has refs.
 * - `InvalidArgument`: a bad path, ref name, identity, oid or option. Edit
 *   and commit inputs carry a reason: `'invalid-path'` (`data.path`),
 *   `'invalid-mode'`, `'invalid-oid'`, `'invalid-edit'`, `'path-conflict'`
 *   (`data.path`), `'gitlink-path'` (`data.path`), `'invalid-identity'`,
 *   `'invalid-message'` or `'invalid-parents'`. The workspace adds
 *   `'branch-mismatch'` (`data.expected`, `data.actual`) when the storage
 *   belongs to another branch, and `'stale-onto'` (`data.expected`, the
 *   remote-tracking commit or `null` before the first sync; `data.actual`,
 *   the given oid) when `sync({ onto })` is not the remote-tracking
 *   commit, and `'base-required'` (`data.oid`, `data.parents`) when
 *   `revert()` gets a merge commit without a base. Other cases carry the bad value (`data.name`, `data.oid`,
 *   `data.depth`, `data.type`, `data.service`, `data.url` or `data.length`)
 *   and no reason.
 * - `InvalidRef`: a ref whose value is malformed, nests symbolic refs too
 *   deeply, or is not a direct oid where one is needed (`data.name` or
 *   `data.ref`, `data.value`).
 * - `Conflict`: a local compare-and-swap on a ref lost a race (`data.ref`,
 *   `data.expected`, `data.actual`). The workspace adds
 *   `'workspace-not-empty'` when the first sync finds files in the VFS, and
 *   `'diverged'` (`data.baseCommit`, `localCommit`, `remoteCommit`,
 *   `conflicts`) when `sync()` meets a conflict, and `'draft-changed'`
 *   (`data.rev`, the VFS rev the call started from) when a write lands
 *   during `restore()`, `discard()` or `revert()`, `'draft-not-clean'`
 *   (`data.changes`, `data.deferred`) when `revert()` finds local changes
 *   or deferred paths, and `'revert-conflict'` (`data.commit`, `base`,
 *   `currentCommit`, `conflicts`, `changes`) when a path cannot be
 *   reverted cleanly.
 * - `PushRejected`: the remote refused or moved. Reasons:
 *   `'remote-moved'` (`data.ref`, `data.expected`, `data.actual`),
 *   `'remote-not-empty'` (`data.url`, `data.ref`, `data.actual`),
 *   `'non-fast-forward'` (`data.expected`, `data.actual`, `data.oid`),
 *   `'rejected'` and `'unpack-failed'` (`data.ref`, `data.message`,
 *   `data.remoteMessage`); the workspace adds `'retries-exhausted'`
 *   (`data.attempts`, with the last rejection as `cause`).
 * - `HttpError`: a request failed (`data.status` is `null`, the network
 *   error is `cause`) or answered non-2xx (`data.status`). Both carry
 *   `data.url`. A 429 or 503 also carries `data.retryAfterSeconds`: the
 *   `Retry-After` header in whole seconds, rounded up, or `null` when it is
 *   absent or unparseable.
 * - `ProtocolError`: the server broke the protocol or reported an error.
 *   Reasons: `'remote-error'` (`data.message`, from `ERR` or side-band
 *   channel 3), `'bad-advertisement'`, `'bad-pkt-length'`,
 *   `'truncated-pkt'`, `'bad-sideband'` (`data.channel`),
 *   `'unexpected-line'`, `'bad-report-status'`, `'incomplete-pack'`
 *   (`data.oid`).
 * - `ParseError`: malformed bytes. Inflate reasons: `'bad-header'`,
 *   `'preset-dictionary'`, `'invalid-block-type'`,
 *   `'stored-length-mismatch'`, `'invalid-code-lengths'`,
 *   `'invalid-symbol'`, `'distance-too-far'`, `'adler32-mismatch'`. Pack
 *   reasons: `'bad-pack-header'`, `'truncated'`, `'pack-checksum'`,
 *   `'trailing-data'`, `'size-mismatch'`, `'invalid-entry-type'`,
 *   `'missing-delta-base'`, `'bad-delta'`. Object reasons:
 *   `'invalid-commit'`, `'invalid-tree'`, `'invalid-hex'`,
 *   `'type-mismatch'` (`data.oid`, `data.expected`, `data.actual`) and
 *   `'stored-object-corrupt'` (`data.oid`, from the SQLite object store).
 * - `Unsupported`: something this client does not handle. Reasons:
 *   `'dumb-http-or-wrong-service'` (`data.contentType`, `data.url`),
 *   `'object-format'` (`data.objectFormat`, such as sha256),
 *   `'missing-capability'` (`data.capability`), `'non-linear-push'`
 *   (`data.oid`, a merge commit), `'non-utf8-name'` (a tree entry name) and
 *   `'schema-too-new'` (`data.found`, `data.supported`; the SQLite stores or
 *   the workspace schema). The workspace adds `'symlink'`, `'submodule'`
 *   and `'invalid-path'` (`data.path`; `data.vfsReason` for the last) for
 *   remote content the VFS cannot hold.
 *
 * @extends Error
 */
export class GitError extends Error {
    /**
     * @param {string} code - One of the codes listed on the class
     * @param {string} message - Human-readable description
     * @param {Object} [options]
     * @param {Object} [options.data={}] - Plain object with machine-readable details
     * @param {*} [options.cause] - The underlying error, when wrapping one
     */
    constructor(code, message, options) {
        const { data, cause } = options ?? {};

        // Only pass `cause` through when given, so `'cause' in error` stays
        // false for errors that do not wrap another.
        super(message, cause === undefined ? undefined : { cause });

        this.name = 'GitError';
        this.code = code;
        this.data = data ?? {};
    }
}

/**
 * Whether `error` is a `GitError` with `code`. Matches by name, not
 * `instanceof`, so an error from another copy of the library matches too.
 * Internal to `git/` (not exported from `git/index.js`).
 * @param {*} error
 * @param {string} code
 * @returns {boolean}
 */
export function isGitError(error, code) {
    return error?.name === 'GitError' && error.code === code;
}
