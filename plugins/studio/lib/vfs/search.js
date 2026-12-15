/**
 * Searches over the files of the VFS: `glob` matches paths and the binary
 * probe grep and the workspace's diffs share.
 * @module vfs/search
 */

import { VfsError } from './errors.js';
import { compileGlob } from './glob.js';
import { listFilesAt } from './tree.js';


/**
 * @typedef {Object} GlobResult
 * @property {string[]} paths - Canonical file paths, sorted by their UTF-8
 *   bytes
 * @property {boolean} truncated - True when more files matched than
 *   `maxResults`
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
