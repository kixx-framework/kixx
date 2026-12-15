/**
 * @module vfs/errors
 */

const DESCRIPTIONS = {
    ENOENT: 'no such file or directory',
    EEXIST: 'file already exists',
    ENOTDIR: 'not a directory',
    EISDIR: 'illegal operation on a directory',
    ENOTEMPTY: 'directory not empty',
    EINVAL: 'invalid argument',
    EFBIG: 'file too large',
    EIO: 'i/o error',
    ENOTSUP: 'operation not supported',
};


/**
 * The error type thrown by the virtual file system for failures caused by
 * the caller's paths or by the stored state. Callers branch on `name`,
 * `code` and `data.reason`, never on the message text or `instanceof` (two
 * copies of the library have distinct classes). Programmer errors, such as
 * file data that is neither a string nor a `Uint8Array`, throw `TypeError`
 * instead.
 *
 * Codes:
 * - `ENOENT`: a path or one of its parents is missing.
 * - `EEXIST`: the path already exists.
 * - `ENOTDIR`: a non-final path segment, or a directory operation's target,
 *   is a file.
 * - `EISDIR`: a file operation's target is a directory.
 * - `ENOTEMPTY`: the directory has entries.
 * - `EINVAL`: a bad path or name, or an impossible move. `data.reason` is
 *   one of `'not-absolute'`, `'nul'`, `'lone-surrogate'`, `'above-root'`,
 *   `'path-too-long'`, `'empty-name'`, `'dot-name'`, `'slash'`,
 *   `'name-too-long'`, `'git-directory'`, `'root'`, `'into-self'` or
 *   `'bad-pattern'` (a `glob` or `grep` pattern it cannot accept, with
 *   `data.pattern`).
 * - `EFBIG`: a write over the size cap. `data.size` and `data.maxFileSize`
 *   are byte counts; there is no reason.
 * - `EIO`: a file's blob is missing or is not a blob. `data.reason` is
 *   `'missing-blob'` or `'not-a-blob'`, with `data.oid`.
 * - `ENOTSUP`: the database schema is newer than the code. `data.reason` is
 *   `'schema-too-new'`, with `data.found` and `data.supported`.
 *
 * `ENOENT`, `EEXIST`, `ENOTDIR`, `EISDIR` and `ENOTEMPTY` carry no `data`.
 *
 * The message is `` `${ code }: ${ description }, ${ syscall } '${ path }'` ``,
 * with ` -> '${ dest }'` appended when `dest` is set.
 *
 * @extends Error
 */
export class VfsError extends Error {
    /**
     * @param {string} code - One of the codes listed on the class
     * @param {Object} [options]
     * @param {string} [options.syscall] - The method that failed, such as
     *   `'readFile'`, or `'open'` for schema errors
     * @param {string} [options.path] - The caller's path, canonical when
     *   canonicalization succeeded
     * @param {string} [options.dest] - The destination path, for `rename`
     * @param {Object} [options.data={}] - Plain object with machine-readable
     *   details, such as `reason`
     * @param {*} [options.cause] - The underlying error, when wrapping one
     */
    constructor(code, options) {
        const {
            syscall,
            path,
            dest,
            data,
            cause,
        } = options ?? {};

        // Only pass `cause` through when given, so `'cause' in error` stays
        // false for errors that do not wrap another.
        super(formatMessage(code, syscall, path, dest), cause === undefined ? undefined : { cause });

        this.name = 'VfsError';
        this.code = code;
        this.syscall = syscall;
        this.path = path;
        this.dest = dest;
        this.data = data ?? {};
    }
}


function formatMessage(code, syscall, path, dest) {
    let message = `${ code }: ${ DESCRIPTIONS[code] ?? 'error' }`;

    if (syscall !== undefined) {
        message += `, ${ syscall }`;
    }
    if (path !== undefined) {
        message += ` '${ path }'`;
    }
    if (dest !== undefined) {
        message += ` -> '${ dest }'`;
    }

    return message;
}
