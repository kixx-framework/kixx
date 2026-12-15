/**
 * Path canonicalization and name rules for the virtual file system. Paths
 * are absolute, case-sensitive and not Unicode-normalized, so NFC and NFD
 * spellings are different names, as in git trees. Every name git cannot
 * store, or that git's `fsck` would refuse on push, is rejected.
 * @module vfs/paths
 */

import { VfsError } from './errors.js';


/**
 * Longest name, in UTF-8 bytes.
 * @type {number}
 */
export const MAX_NAME_BYTES = 255;

/**
 * Longest canonical path, in UTF-8 bytes.
 * @type {number}
 */
export const MAX_PATH_BYTES = 4096;

const LONE_SURROGATE_PATTERN = /\p{Cs}/u;

// WARNING: also update git/object/commit-builder.js, which duplicates these
// two patterns (vfs/ and git/ import nothing from each other at runtime).
// git fsck's is_ntfs_dotgit: `.git` or its 8.3 short name `git~1`, followed
// only by dots and spaces (which NTFS strips), then the end, an alternate
// data stream (`:`) or a path separator.
const NTFS_DOTGIT_PATTERN = /^(?:\.git|git~1)[. ]*(?:$|[:\\])/i;

// git fsck's is_hfs_dotgit: HFS+ ignores these code points when comparing
// names.
const HFS_IGNORED_PATTERN = /[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g;


/**
 * @typedef {Object} CanonicalPath
 * @property {string} path - `/` followed by the segments joined by `/`; the
 *   root is `/`
 * @property {string[]} segments - The validated names, root first; empty for
 *   the root
 */

/**
 * Canonicalizes an absolute path: drops empty and `.` segments, applies
 * `..` lexically, drops a trailing slash, and validates every remaining
 * name with the {@link validateName} rules.
 * @param {string} path - An absolute path
 * @param {string} [syscall] - The calling method, recorded on errors
 * @returns {CanonicalPath}
 * @throws {TypeError} When `path` is not a string
 * @throws {VfsError} `EINVAL` with `data.reason` `'not-absolute'`, `'nul'`,
 *   `'lone-surrogate'`, `'above-root'`, `'path-too-long'`, or any
 *   {@link validateName} reason. `error.path` is the given path.
 */
export function canonicalizePath(path, syscall) {
    if (typeof path !== 'string') {
        throw new TypeError('path must be a string');
    }

    const fail = (reason) => new VfsError('EINVAL', { syscall, path, data: { reason } });

    if (!path.startsWith('/')) {
        throw fail('not-absolute');
    }
    if (path.includes('\0')) {
        throw fail('nul');
    }
    // A lone surrogate binds lossily, and differently in workerd and
    // node:sqlite, so two distinct names could collide in the database.
    if (LONE_SURROGATE_PATTERN.test(path)) {
        throw fail('lone-surrogate');
    }

    const segments = [];
    for (const segment of path.split('/')) {
        if (segment === '' || segment === '.') {
            continue;
        }
        if (segment === '..') {
            if (segments.length === 0) {
                throw fail('above-root');
            }
            segments.pop();
            continue;
        }
        segments.push(segment);
    }

    for (const segment of segments) {
        const reason = findNameProblem(segment);
        if (reason) {
            throw fail(reason);
        }
    }

    const canonical = `/${ segments.join('/') }`;
    if (utf8Length(canonical) > MAX_PATH_BYTES) {
        throw fail('path-too-long');
    }

    return { path: canonical, segments };
}

/**
 * Checks that one path segment can be stored as a VFS name and pushed in a
 * git tree.
 * @param {string} name - A single name
 * @param {string} [syscall] - The calling method, recorded on errors
 * @returns {void}
 * @throws {TypeError} When `name` is not a string
 * @throws {VfsError} `EINVAL`, with `error.path` set to the name, when it is
 *   empty (`'empty-name'`), `.` or `..` (`'dot-name'`), contains `/`
 *   (`'slash'`) or NUL (`'nul'`), has a lone surrogate (`'lone-surrogate'`),
 *   is over 255 UTF-8 bytes (`'name-too-long'`), or is a git directory name
 *   (`'git-directory'`, see {@link isGitDirectoryName})
 */
export function validateName(name, syscall) {
    if (typeof name !== 'string') {
        throw new TypeError('name must be a string');
    }

    const reason = findNameProblem(name);
    if (reason) {
        throw new VfsError('EINVAL', { syscall, path: name, data: { reason } });
    }
}

/**
 * Returns true when git's `fsck` treats the name as `.git`: case-insensitive
 * `.git` or `git~1` with NTFS trailing dots, spaces or stream suffixes, and
 * `.git` with HFS+ ignorable code points. GitHub and the test server both
 * refuse pushes containing such names.
 * @param {string} name - A single name
 * @returns {boolean}
 */
export function isGitDirectoryName(name) {
    if (NTFS_DOTGIT_PATTERN.test(name)) {
        return true;
    }

    // ASCII folding only, as git does; toLowerCase would also fold
    // non-ASCII letters.
    const folded = name.replace(HFS_IGNORED_PATTERN, '').replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    return folded === '.git';
}


function findNameProblem(name) {
    if (name === '') {
        return 'empty-name';
    }
    if (name === '.' || name === '..') {
        return 'dot-name';
    }
    if (name.includes('/')) {
        return 'slash';
    }
    if (name.includes('\0')) {
        return 'nul';
    }
    if (LONE_SURROGATE_PATTERN.test(name)) {
        return 'lone-surrogate';
    }
    if (utf8Length(name) > MAX_NAME_BYTES) {
        return 'name-too-long';
    }
    if (isGitDirectoryName(name)) {
        return 'git-directory';
    }
    return null;
}

// Counts without allocating an encoded copy. Callers reject lone surrogates
// first, so every surrogate is half of a 4-byte pair.
function utf8Length(text) {
    let length = 0;

    for (let i = 0; i < text.length; i += 1) {
        const unit = text.charCodeAt(i);

        if (unit < 0x80) {
            length += 1;
        } else if (unit < 0x800) {
            length += 2;
        } else if (unit >= 0xD800 && unit <= 0xDBFF) {
            length += 4;
            i += 1;
        } else {
            length += 3;
        }
    }

    return length;
}
