/**
 * Searches over the files of the VFS: `glob` matches paths, `grep` matches
 * lines, and the binary probe is shared with the workspace's diffs. Both
 * searches read the working files only, never history, and apply no
 * `.gitignore`.
 * @module vfs/search
 */

import { VfsError } from './errors.js';
import { compileGlob } from './glob.js';
import { canonicalizePath } from './paths.js';
import { createTarget, listFilesAt, resolveExisting } from './tree.js';


/**
 * @typedef {Object} GlobResult
 * @property {string[]} paths - Canonical file paths, sorted by their UTF-8
 *   bytes
 * @property {boolean} truncated - True when more files matched than
 *   `maxResults`
 */

/**
 * @typedef {Object} GrepMatch
 * @property {string} path - The file's canonical path
 * @property {number} line - The line number, starting at 1
 * @property {string} text - The line without its `\r`, cut to 500 UTF-16
 *   code units without splitting a surrogate pair
 * @property {boolean} isTextTruncated - True when `text` was cut
 */

/**
 * @typedef {Object} GrepResult
 * @property {GrepMatch[]} matches - Files in the UTF-8 byte order of their
 *   paths, lines in file order
 * @property {boolean} truncated - `truncatedBy !== null`
 * @property {(string|null)} truncatedBy - `'max-matches'`, `'max-bytes'`,
 *   or `null` when the search finished
 */

/**
 * The most paths `glob` returns by default.
 * @type {number}
 */
export const DEFAULT_GLOB_MAX_RESULTS = 1000;

/**
 * The longest pattern `glob` and `grep` accept, in UTF-16 code units.
 * @type {number}
 */
export const MAX_PATTERN_LENGTH = 4096;

/**
 * The most matching lines `grep` returns by default.
 * @type {number}
 */
export const DEFAULT_GREP_MAX_MATCHES = 200;

/**
 * The most bytes `grep` reads by default, in total (32 MiB).
 * @type {number}
 */
export const DEFAULT_GREP_MAX_BYTES = 32 * 1024 * 1024;

/**
 * Files larger than this many bytes (1 MiB) are skipped by `grep` by
 * default, without being read.
 * @type {number}
 */
export const DEFAULT_GREP_MAX_FILE_BYTES = 1024 * 1024;

/**
 * The most UTF-16 code units of a line a `grep` match returns.
 * @type {number}
 */
export const GREP_MAX_TEXT_LENGTH = 500;

// Characters escaped for a fixed-string grep. `-` is left alone: outside a
// class it is literal, and escaping it is a syntax error in a `u` regex.
const FIXED_STRING_SYNTAX = /[\\^$.*+?()[\]{}|/]/g;

const textDecoder = new TextDecoder();

// git's buffer_is_binary: a NUL in the first 8,000 bytes.
const BINARY_PROBE_BYTES = 8000;


/**
 * Tests whether bytes look binary, as git does: a NUL in the first 8,000
 * bytes.
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function isBinaryContent(bytes) {
    return bytes.subarray(0, BINARY_PROBE_BYTES).includes(0);
}

/**
 * Lists the files whose root-relative path matches a glob (see
 * `vfs/glob.js`). One synchronous read, so the result describes one rev.
 * @param {{exec: Function}} sql
 * @param {string} pattern
 * @param {Object} [options]
 * @param {number} [options.maxResults=1000] - A positive integer
 * @returns {GlobResult}
 * @throws {TypeError} For a non-string pattern or a bad `maxResults`
 * @throws {VfsError} `EINVAL` (`'bad-pattern'`, with `data.pattern`) for an
 *   empty, overlong, or never-matching pattern
 */
export function globFiles(sql, pattern, options) {
    const { maxResults = DEFAULT_GLOB_MAX_RESULTS } = options ?? {};

    if (typeof pattern !== 'string') {
        throw new TypeError('pattern must be a string');
    }
    if (!Number.isInteger(maxResults) || maxResults < 1) {
        throw new TypeError('maxResults must be a positive integer');
    }

    const regex = compilePathPattern(pattern, 'glob', '/');

    const paths = [];
    for (const file of listFilesAt(sql, '/')) {
        if (!regex.test(file.path.slice(1))) {
            continue;
        }
        if (paths.length === maxResults) {
            return { paths, truncated: true };
        }
        paths.push(file.path);
    }

    return { paths, truncated: false };
}

/**
 * Searches the lines of the files at or below a path. Lists the files in
 * one synchronous read, then reads them in that order. A file over
 * `maxFileBytes` is skipped without being read, a binary file (see
 * {@link isBinaryContent}) after being read, and a file whose blob is gone
 * (the file changed after the listing) silently. The search stops before
 * reading past `maxBytes`, or at the first match past `maxMatches`; that
 * match is dropped. The caps bound files and bytes, not regex backtracking.
 * @param {{exec: Function}} sql
 * @param {import('../git/stores/store-types.js').ObjectStore} objects
 * @param {string} pattern - A JavaScript `RegExp` source, compiled with the
 *   `u` flag (plus `i` for `ignoreCase`), or a literal with `fixedStrings`
 * @param {Object} [options]
 * @param {string} [options.path='/'] - A file, or a directory to search below
 * @param {string} [options.glob] - Only files whose root-relative path
 *   matches this glob
 * @param {boolean} [options.ignoreCase=false]
 * @param {boolean} [options.fixedStrings=false]
 * @param {number} [options.maxMatches=200]
 * @param {number} [options.maxBytes=33554432]
 * @param {number} [options.maxFileBytes=1048576]
 * @returns {Promise<GrepResult>}
 * @throws {TypeError} For a non-string pattern, path or glob, or a bad
 *   option
 * @throws {VfsError} `EINVAL` (`'bad-pattern'`, with `data.pattern`, and
 *   the `SyntaxError` as `cause` for an invalid regex) for a bad pattern or
 *   glob; `EINVAL` for a bad path; `ENOENT` or `ENOTDIR` for a missing path
 */
export async function grepFiles(sql, objects, pattern, options) {
    const {
        path = '/',
        glob,
        ignoreCase = false,
        fixedStrings = false,
        maxMatches = DEFAULT_GREP_MAX_MATCHES,
        maxBytes = DEFAULT_GREP_MAX_BYTES,
        maxFileBytes = DEFAULT_GREP_MAX_FILE_BYTES,
    } = options ?? {};

    if (typeof pattern !== 'string') {
        throw new TypeError('pattern must be a string');
    }
    if (glob !== undefined && typeof glob !== 'string') {
        throw new TypeError('glob must be a string');
    }
    if (typeof ignoreCase !== 'boolean') {
        throw new TypeError('ignoreCase must be a boolean');
    }
    if (typeof fixedStrings !== 'boolean') {
        throw new TypeError('fixedStrings must be a boolean');
    }
    for (const [ name, value ] of [ [ 'maxMatches', maxMatches ], [ 'maxBytes', maxBytes ], [ 'maxFileBytes', maxFileBytes ] ]) {
        if (!Number.isInteger(value) || value < 1) {
            throw new TypeError(`${ name } must be a positive integer`);
        }
    }

    const target = createTarget('grep', canonicalizePath(path, 'grep'));
    const regex = compileLinePattern(pattern, { ignoreCase, fixedStrings }, target.path);
    const pathRegex = glob === undefined ? null : compilePathPattern(glob, 'grep', target.path);

    // One synchronous block, so the listing describes one rev.
    resolveExisting(sql, target);
    const files = listFilesAt(sql, target.path).filter((file) => pathRegex === null || pathRegex.test(file.path.slice(1)));

    const matches = [];
    let bytesRead = 0;

    for (const file of files) {
        if (file.size > maxFileBytes) {
            continue;
        }
        if (bytesRead + file.size > maxBytes) {
            return { matches, truncated: true, truncatedBy: 'max-bytes' };
        }

        const object = await objects.read(file.oid);
        if (object === null || object.type !== 'blob') {
            continue;
        }
        bytesRead += file.size;

        if (isBinaryContent(object.data)) {
            continue;
        }

        const lines = textDecoder.decode(object.data).split('\n');
        if (lines[lines.length - 1] === '') {
            lines.pop();
        }

        for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
            if (!regex.test(line)) {
                continue;
            }
            if (matches.length === maxMatches) {
                return { matches, truncated: true, truncatedBy: 'max-matches' };
            }
            matches.push({ path: file.path, line: i + 1, ...cutText(line) });
        }
    }

    return { matches, truncated: false, truncatedBy: null };
}


function compileLinePattern(pattern, { ignoreCase, fixedStrings }, path) {
    const fail = (cause) => new VfsError('EINVAL', { syscall: 'grep', path, data: { reason: 'bad-pattern', pattern }, cause });

    if (pattern === '' || pattern.length > MAX_PATTERN_LENGTH) {
        throw fail();
    }

    const source = fixedStrings ? pattern.replace(FIXED_STRING_SYNTAX, '\\$&') : pattern;
    try {
        return new RegExp(source, ignoreCase ? 'iu' : 'u');
    } catch (error) {
        throw fail(error);
    }
}

// Cuts a line to GREP_MAX_TEXT_LENGTH code units, never between the two
// halves of a surrogate pair.
function cutText(line) {
    if (line.length <= GREP_MAX_TEXT_LENGTH) {
        return { text: line, isTextTruncated: false };
    }

    let end = GREP_MAX_TEXT_LENGTH;
    const last = line.charCodeAt(end - 1);
    if (last >= 0xD800 && last <= 0xDBFF) {
        end -= 1;
    }

    return { text: line.slice(0, end), isTextTruncated: true };
}

// Compiles a glob anchored over a root-relative path. A leading `/` is
// dropped, since every pattern is anchored at the root.
function compilePathPattern(pattern, syscall, path) {
    const glob = pattern.startsWith('/') ? pattern.slice(1) : pattern;
    const source = glob === '' || pattern.length > MAX_PATTERN_LENGTH ? null : compileGlob(glob);

    if (source === null) {
        throw new VfsError('EINVAL', { syscall, path, data: { reason: 'bad-pattern', pattern } });
    }

    return new RegExp(`^${ source }$`, 'su');
}
