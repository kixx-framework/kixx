/**
 * Converts the workspace engine's errors to Kixx errors at the edge.
 *
 * The engine (`git/`, `vfs/`, `workspace/`) throws `GitError` and `VfsError`
 * and never imports core. Studio converts what it catches with
 * `throw toKixxError(error)`. The result's `cause` is the engine error
 * itself, so a caller reads the engine's details there: `cause.code`,
 * `cause.data.reason`, `cause.data`, and a `VfsError`'s `syscall`, `path`, and
 * `dest`.
 *
 * A `ServiceUnavailableError` (from `HttpError` 429 or 503) carries the
 * engine's `data.retryAfterSeconds` as `retryAfterSeconds`, so the router
 * can send `Retry-After`.
 *
 * Nothing here logs. `cause.data.url` is the remote's URL, so a caller must
 * never put credentials in the URL; send them in headers.
 *
 * A code missing from the tables below is a bug in this module, not the
 * caller's: it becomes an unexpected `AssertionError`. A test fails when the
 * engine gains a code with no row here.
 */

import {
    AssertionError,
    BadRequestError,
    ConflictError,
    NotFoundError,
    NotImplementedError,
    OperationalError,
    PayloadTooLargeError,
    PreconditionFailedError,
    ServiceUnavailableError,
} from '../../../kixx/errors/mod.js';


// Each GitError code's class, chosen by data.reason (or data.status), with the
// code's default under `default`.
const GIT_ERROR_CLASSES = {
    NotFound: {
        byReason: {
            'not-cloned': ConflictError,
            'empty-repository': OperationalError,
            'branch-not-found': OperationalError,
            'no-default-branch': OperationalError,
        },
        default: NotFoundError,
    },
    AlreadyExists: { default: ConflictError },
    InvalidArgument: {
        byReason: {
            'stale-onto': PreconditionFailedError,
            'branch-mismatch': OperationalError,
        },
        default: BadRequestError,
    },
    InvalidRef: { default: OperationalError },
    Conflict: { default: ConflictError },
    PushRejected: {
        byReason: {
            'remote-moved': ConflictError,
            'remote-not-empty': ConflictError,
            'non-fast-forward': ConflictError,
            'retries-exhausted': ConflictError,
        },
        default: OperationalError,
    },
    HttpError: {
        byStatus: {
            429: ServiceUnavailableError,
            503: ServiceUnavailableError,
        },
        default: OperationalError,
    },
    ProtocolError: { default: OperationalError },
    ParseError: { default: OperationalError },
    Unsupported: {
        byReason: {
            'schema-too-new': OperationalError,
        },
        default: NotImplementedError,
    },
};

const VFS_ERROR_CLASSES = {
    ENOENT: NotFoundError,
    EEXIST: ConflictError,
    ENOTDIR: ConflictError,
    EISDIR: ConflictError,
    ENOTEMPTY: ConflictError,
    EINVAL: BadRequestError,
    EFBIG: PayloadTooLargeError,
    EIO: OperationalError,
    ENOTSUP: OperationalError,
};


/**
 * Converts an engine error to the matching Kixx error, or returns any other
 * value unchanged. Never throws and never changes its argument.
 *
 * Matches by `name` and `code`, never `instanceof`, so an error from another
 * copy of the engine converts too.
 * @param {*} error
 * @returns {*} A Kixx error whose `code` is `Git<Code>` or `Vfs<CODE>` and
 *   whose `cause` is `error`; or `error` itself when it is not an engine error
 */
export function toKixxError(error) {
    if (error?.name === 'GitError') {
        return createKixxError(error, `Git${ error.code }`, findGitErrorClass(error));
    }
    if (error?.name === 'VfsError') {
        return createKixxError(error, `Vfs${ error.code }`, Object.hasOwn(VFS_ERROR_CLASSES, error.code) ? VFS_ERROR_CLASSES[error.code] : null);
    }
    return error;
}


function findGitErrorClass(error) {
    if (!Object.hasOwn(GIT_ERROR_CLASSES, error.code)) {
        return null;
    }

    const entry = GIT_ERROR_CLASSES[error.code];
    const reason = error.data?.reason;
    const status = error.data?.status;

    if (entry.byReason && Object.hasOwn(entry.byReason, reason)) {
        return entry.byReason[reason];
    }
    if (entry.byStatus && Object.hasOwn(entry.byStatus, status)) {
        return entry.byStatus[status];
    }
    return entry.default;
}

function createKixxError(error, code, ErrorClass) {
    const options = { cause: error, code };

    if (ErrorClass === null) {
        return new AssertionError(error.message, options);
    }
    if (ErrorClass === ServiceUnavailableError) {
        // The class drops a missing or invalid hint to null.
        options.retryAfterSeconds = error.data?.retryAfterSeconds;
    }
    return new ErrorClass(error.message, options);
}
