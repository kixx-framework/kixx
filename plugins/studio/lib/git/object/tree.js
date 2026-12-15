/**
 * Tree object parsing and serialization, byte-exact with git.
 * @module git/object/tree
 */

import { GitError } from '../errors.js';
import { compareBytes, concatBytes, decodeUtf8, encodeUtf8, fromHex, indexOfByte, toHex } from '../bytes/bytes.js';


/**
 * Tree entry modes as git stores them. Directories are `40000`, never the
 * zero-padded `040000`, which `git fsck --strict` rejects.
 *
 * - `FILE` (`'100644'`): a regular file.
 * - `EXECUTABLE` (`'100755'`): an executable file.
 * - `SYMLINK` (`'120000'`): a symbolic link; the blob holds the target.
 * - `TREE` (`'40000'`): a subdirectory; the oid is a tree.
 * - `GITLINK` (`'160000'`): a submodule; the oid is a commit in another
 *   repository and is never stored here.
 *
 * Edits write only `FILE` and `EXECUTABLE`.
 * @readonly
 * @enum {string}
 */
export const MODES = Object.freeze({
    FILE: '100644',
    EXECUTABLE: '100755',
    SYMLINK: '120000',
    TREE: '40000',
    GITLINK: '160000',
});

const VALID_MODES = new Set(Object.values(MODES));

const SPACE = 0x20;
const NUL = 0x00;
const OID_LENGTH = 20;
const HEX_OID_PATTERN = /^[0-9a-f]{40}$/;
const SLASH = encodeUtf8('/');


/**
 * @typedef {Object} TreeEntry
 * @property {string} mode - One of {@link MODES}, as stored
 * @property {string} name - A single path component (no `/`)
 * @property {string} oid - 40-character lowercase hex oid
 */

/**
 * Tests whether a mode is a subtree.
 * @param {string} mode
 * @returns {boolean}
 */
export function isTreeMode(mode) {
    return mode === MODES.TREE;
}

/**
 * Tests whether a mode is a gitlink (submodule commit). Gitlinks are opaque
 * leaves: their target is not in this repository and must never be read.
 * @param {string} mode
 * @returns {boolean}
 */
export function isGitlinkMode(mode) {
    return mode === MODES.GITLINK;
}

/**
 * Parses a tree object's content.
 * @param {Uint8Array} data - Tree content (without the object header)
 * @returns {TreeEntry[]} Entries in stored order
 * @throws {GitError} `ParseError` (`reason: 'invalid-tree'`) for an unknown
 *   mode, an empty name, a name containing `/`, or a truncated entry;
 *   `Unsupported` (`reason: 'non-utf8-name'`) for a name that is not valid
 *   UTF-8
 */
export function parseTree(data) {
    const entries = [];
    let offset = 0;

    while (offset < data.length) {
        const spaceIndex = indexOfByte(data, SPACE, offset);
        if (spaceIndex === -1) {
            throw invalidTree('Tree entry has no mode terminator');
        }

        const mode = decodeUtf8(data.subarray(offset, spaceIndex));
        if (!VALID_MODES.has(mode)) {
            throw invalidTree(`Tree entry has an unknown mode: ${ mode }`);
        }

        const nulIndex = indexOfByte(data, NUL, spaceIndex + 1);
        if (nulIndex === -1) {
            throw invalidTree('Tree entry has no name terminator');
        }

        const name = decodeEntryName(data.subarray(spaceIndex + 1, nulIndex));
        if (name.length === 0 || name.includes('/')) {
            throw invalidTree(`Tree entry has an invalid name: ${ JSON.stringify(name) }`);
        }

        const oidStart = nulIndex + 1;
        if (oidStart + OID_LENGTH > data.length) {
            throw invalidTree('Tree entry has a truncated oid');
        }

        entries.push({ mode, name, oid: toHex(data.subarray(oidStart, oidStart + OID_LENGTH)) });
        offset = oidStart + OID_LENGTH;
    }

    return entries;
}

/**
 * Serializes tree entries into tree object content, sorting them in git's
 * order. The input array is not mutated.
 * @param {TreeEntry[]} entries
 * @returns {Uint8Array}
 * @throws {GitError} `InvalidArgument` for a duplicate or invalid name, an
 *   unknown mode, or a malformed oid
 */
export function serializeTree(entries) {
    const names = new Set();

    for (const { mode, name, oid } of entries) {
        if (!VALID_MODES.has(mode)) {
            throw invalidArgument(`Unknown tree entry mode: ${ mode }`);
        }
        if (typeof name !== 'string' || name.length === 0 || name.includes('/') || name.includes('\0')) {
            throw invalidArgument(`Invalid tree entry name: ${ JSON.stringify(name) }`);
        }
        if (!HEX_OID_PATTERN.test(oid)) {
            throw invalidArgument(`Invalid tree entry oid: ${ oid }`);
        }
        // A blob and a tree with the same name sort apart, so a sort-then-
        // compare-neighbors check would miss them.
        if (names.has(name)) {
            throw invalidArgument(`Duplicate tree entry name: ${ name }`);
        }
        names.add(name);
    }

    const parts = [];
    for (const { mode, name, oid } of entries.slice().sort(compareTreeEntries)) {
        parts.push(encodeUtf8(`${ mode } ${ name }\0`), fromHex(oid));
    }

    return concatBytes(parts);
}

/**
 * Orders tree entries as git does: by UTF-8 bytes of the name, with a
 * subtree's name compared as if followed by `/`. JS string comparison is
 * wrong here because UTF-16 order differs from UTF-8 byte order for some
 * code points.
 * @param {TreeEntry} a
 * @param {TreeEntry} b
 * @returns {number} Negative, zero, or positive
 */
export function compareTreeEntries(a, b) {
    return compareBytes(sortKey(a), sortKey(b));
}


function sortKey(entry) {
    const nameBytes = encodeUtf8(entry.name);
    return isTreeMode(entry.mode) ? concatBytes([ nameBytes, SLASH ]) : nameBytes;
}

function decodeEntryName(bytes) {
    // Lossy decoding would corrupt the name when the commit builder
    // re-serializes sibling entries, changing the tree's oid.
    try {
        return decodeUtf8(bytes, { isFatal: true });
    } catch (cause) {
        throw new GitError('Unsupported', 'Tree entry name is not valid UTF-8', {
            data: { reason: 'non-utf8-name' },
            cause,
        });
    }
}

function invalidTree(message) {
    return new GitError('ParseError', message, { data: { reason: 'invalid-tree' } });
}

function invalidArgument(message) {
    return new GitError('InvalidArgument', message);
}
