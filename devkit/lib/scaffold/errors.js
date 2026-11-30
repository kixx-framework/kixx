/**
 * The named refusals of `kixx-dev new`. Each has a row in `lib/exit-codes.js`,
 * except `GitFailedError`, which exits 2. `DirectoryNotEmptyError` (exit 11)
 * is in `write-project.js`, beside the check that throws it.
 * @module scaffold/errors
 */

import UsageError from '../usage-error.js';


/**
 * git is not installed, or has no commit identity. Nothing was written.
 */
export class GitNotReadyError extends UsageError {
    static code = 'GitNotReady';
}

/**
 * `git init` or the initial commit failed. The project was removed.
 */
export class GitFailedError extends UsageError {
    static code = 'GitFailed';
}

/**
 * The project was written and committed, but installing its dev
 * dependencies failed. `data` describes what exists.
 */
export class InstallFailedError extends UsageError {
    static code = 'InstallFailed';

    constructor(message, data, options) {
        super(message, options);
        this.data = data;
    }
}

/**
 * The project was written and committed, but adding the remote or pushing
 * to it failed. `data` describes what exists.
 */
export class PushFailedError extends UsageError {
    static code = 'PushFailed';

    constructor(message, data, options) {
        super(message, options);
        this.data = data;
    }
}
