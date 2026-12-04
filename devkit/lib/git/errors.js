/**
 * What a git check refuses. The first three each have a row in
 * `lib/exit-codes.js`. `GitFetchFailedError` exits 2. git not being
 * installed is `GitNotReadyError`, in `lib/scaffold/errors.js`.
 *
 * Each takes `(message, { cause, data })`. A plain-object `data` goes into
 * the `--json` failure envelope, so never put a secret in it.
 * @module git/errors
 */

import UsageError from '../usage-error.js';
import { isPlainObject } from '../vendor/kixx-assert/mod.js';


// Not exported: nothing throws it, so it is never an `error.code`.
class GitRefusal extends UsageError {
    constructor(message, options) {
        super(message, options);

        if (isPlainObject(options?.data)) {
            this.data = options.data;
        }
    }
}

/**
 * The working tree differs from the commit: uncommitted, untracked, or
 * git-ignored files would be published.
 */
export class WorkingTreeDirtyError extends GitRefusal {
    static code = 'WorkingTreeDirty';
}

/**
 * The commit is not on the environment's branch on the git remote `origin`.
 */
export class CommitNotPushedError extends GitRefusal {
    static code = 'CommitNotPushed';
}

/**
 * The commit does not contain the commit of the environment's live Release.
 */
export class LiveCommitNotContainedError extends GitRefusal {
    static code = 'LiveCommitNotContained';
}

/**
 * A `git fetch` failed, so the question it was run for has no answer. It
 * never means the commit is unpushed.
 */
export class GitFetchFailedError extends GitRefusal {}
