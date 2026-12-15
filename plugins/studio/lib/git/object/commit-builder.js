/**
 * Builds trees and commits from path edits, without an index or working tree.
 * @module git/object/commit-builder
 */

import { GitError } from '../errors.js';
import { encodeUtf8 } from '../bytes/bytes.js';
import { branchRef } from '../refs.js';
import { EMPTY_TREE_OID } from './object.js';
import { MODES, isGitlinkMode, isTreeMode, serializeTree } from './tree.js';
import { serializeCommit } from './commit.js';
import { readCommit, readTree } from './read.js';


const HEX_OID_PATTERN = /^[0-9a-f]{40}$/;
const WRITABLE_MODES = new Set([ MODES.FILE, MODES.EXECUTABLE ]);
const TIMEZONE_PATTERN = /^[+-]\d{4}$/;
const FORBIDDEN_IDENTITY_CHARACTERS = /[<>\n]/;

// WARNING: also update vfs/paths.js (isGitDirectoryName). git/ and vfs/
// import nothing from each other at runtime, so the rule is duplicated; both
// must reject the same names or a VFS path could be unpushable.
// git fsck's is_ntfs_dotgit: `.git` or its 8.3 short name `git~1`, followed
// only by dots and spaces (which NTFS strips), then the end, an alternate
// data stream (`:`) or a path separator.
const NTFS_DOTGIT_PATTERN = /^(?:\.git|git~1)[. ]*(?:$|[:\\])/i;

// git fsck's is_hfs_dotgit: HFS+ ignores these code points when comparing
// names.
const HFS_IGNORED_PATTERN = /[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g;


/**
 * @typedef {Object} WriteEdit
 * @property {string} path - `/`-separated path from the root, with no
 *   leading or trailing `/` (`src/a.txt`)
 * @property {Uint8Array|string} content - File content; strings are UTF-8 encoded
 * @property {string} [mode='100644'] - `'100644'` or `'100755'`
 */

/**
 * @typedef {Object} OidEdit
 * @property {string} path - `/`-separated path from the root, with no
 *   leading or trailing `/` (`src/a.txt`)
 * @property {string} oid - An existing blob in the store; its bytes are not
 *   read or re-hashed
 * @property {string} [mode='100644'] - `'100644'` or `'100755'`
 */

/**
 * @typedef {Object} DeleteEdit
 * @property {string} path - File or directory path, in the same form as
 *   {@link WriteEdit}'s; a missing path is a no-op
 * @property {true} isDelete
 */

/**
 * @typedef {Object} IdentityInput
 * @property {string} name - Must not contain `<`, `>` or a newline
 * @property {string} email - Must not contain `<`, `>` or a newline
 * @property {number} [timestamp] - Seconds since the epoch; defaults to now
 * @property {string} [timezone='+0000'] - `+hhmm` or `-hhmm`
 */

/**
 * Applies path edits to a base tree, writes every new blob and tree to the
 * store, and returns the new root tree oid.
 *
 * Edits apply in order; a later edit to the same path wins. A write creates
 * missing directories and produces its `mode` (default `100644`), whatever
 * the entry it replaces had: an executable file must be written with
 * `100755` again to stay executable. Deleting a missing path is a no-op, and
 * deleting a directory removes its subtree. Directories left empty are
 * pruned; the root may become the empty tree. Only trees on changed paths
 * are rewritten: untouched entries keep their oids and modes.
 * @param {import('../stores/store-types.js').ObjectStore} objects
 * @param {string|null} baseTreeOid - `null` or the empty tree oid for none
 * @param {Array<WriteEdit|OidEdit|DeleteEdit>} edits
 * @returns {Promise<string>} Root tree oid
 * @throws {GitError} `InvalidArgument` with `reason: 'invalid-path'` (leading
 *   or trailing `/`, empty segment, `.`, `..`, NUL, or a name git treats as
 *   `.git`: any case, the NTFS `git~1` and trailing-dot forms, and HFS+
 *   ignorable code points), `reason: 'invalid-mode'`, `reason: 'invalid-oid'`,
 *   `reason: 'invalid-edit'`, `reason: 'path-conflict'` (writing below an
 *   existing file, or writing a file over an existing directory), or
 *   `reason: 'gitlink-path'` (a path that goes through a gitlink); `NotFound`
 *   when a needed tree or an {@link OidEdit} blob is missing (`data.oid`)
 */
export async function writeTreeWithEdits(objects, baseTreeOid, edits) {
    if (!Array.isArray(edits)) {
        throw new TypeError('edits must be an array');
    }

    // Validate everything before writing anything to the store.
    const normalizedEdits = edits.map(normalizeEdit);

    const root = createTreeNode(baseTreeOid);
    for (const edit of normalizedEdits) {
        if (edit.isDelete) {
            await applyDelete(objects, root, edit.segments, edit.path);
        } else {
            await applyWrite(objects, root, edit);
        }
    }

    if (!root.isDirty && baseTreeOid !== null && baseTreeOid !== EMPTY_TREE_OID) {
        return baseTreeOid;
    }

    // An empty root is written explicitly so the empty tree is always in the
    // store for later reads and push object selection.
    const rootOid = root.isDirty ? await writeTreeNode(objects, root) : null;
    return rootOid ?? await objects.write('tree', new Uint8Array(0));
}

/**
 * Writes a commit object built from parts.
 * @param {import('../stores/store-types.js').ObjectStore} objects
 * @param {Object} options
 * @param {string} options.tree - Root tree oid
 * @param {string[]} [options.parents=[]] - Parent oids in order
 * @param {IdentityInput} options.author
 * @param {IdentityInput} [options.committer] - Defaults to the author
 * @param {string} options.message - A trailing newline is appended when
 *   missing, as `git commit-tree -m` does
 * @returns {Promise<string>} Commit oid
 * @throws {GitError} `InvalidArgument` for a malformed oid, identity,
 *   timestamp, timezone, or message
 */
export async function writeCommit(objects, options) {
    const {
        tree,
        parents = [],
        author,
        committer,
        message,
    } = options ?? {};

    assertOid(tree, 'tree');
    if (!Array.isArray(parents)) {
        throw invalidArgument('parents must be an array', 'invalid-parents');
    }
    parents.forEach((parent) => assertOid(parent, 'parent'));

    if (typeof message !== 'string') {
        throw invalidArgument('message must be a string', 'invalid-message');
    }

    const now = Math.floor(Date.now() / 1000);
    const authorIdentity = normalizeIdentity(author, now, 'author');
    const committerIdentity = committer === undefined ? authorIdentity : normalizeIdentity(committer, now, 'committer');

    const data = serializeCommit({
        tree,
        parents,
        author: authorIdentity,
        committer: committerIdentity,
        message: message.endsWith('\n') ? message : `${ message }\n`,
    });

    return await objects.write('commit', data);
}

/**
 * Commits path edits on top of a local branch and advances the branch with a
 * compare-and-swap. The parent is the branch tip and the base tree is the
 * parent's tree. Root commits are not supported.
 * @param {import('../stores/store-types.js').Repo} repo
 * @param {Object} options
 * @param {string} options.branch - Short branch name, such as `main`
 * @param {Array<WriteEdit|OidEdit|DeleteEdit>} options.edits
 * @param {IdentityInput} options.author
 * @param {IdentityInput} [options.committer] - Defaults to the author
 * @param {string} options.message
 * @returns {Promise<{ commitOid: string, treeOid: string, parentOid: string }>}
 * @throws {GitError} `NotFound` when the branch is missing; `InvalidRef` when
 *   it is not a direct oid; `Conflict` (`data.expected`, `data.actual`) when
 *   the branch moved before the update; any error of
 *   {@link writeTreeWithEdits} or {@link writeCommit}
 */
export async function commitEdits(repo, options) {
    const {
        branch,
        edits,
        author,
        committer,
        message,
    } = options ?? {};

    const { objects, refs } = repo;
    const ref = branchRef(branch);

    const parentOid = await refs.read(ref);
    if (parentOid === null) {
        throw new GitError('NotFound', `Branch ${ branch } not found`, { data: { ref } });
    }
    if (!HEX_OID_PATTERN.test(parentOid)) {
        throw new GitError('InvalidRef', `Branch ${ branch } is not a direct oid`, { data: { ref, value: parentOid } });
    }

    const parent = await readCommit(objects, parentOid);
    const treeOid = await writeTreeWithEdits(objects, parent.tree, edits);
    const commitOid = await writeCommit(objects, {
        tree: treeOid,
        parents: [ parentOid ],
        author,
        committer,
        message,
    });

    const isUpdated = await refs.update(ref, commitOid, parentOid);
    if (!isUpdated) {
        const actual = await refs.read(ref);
        throw new GitError('Conflict', `Branch ${ branch } moved during commit`, {
            data: { ref, expected: parentOid, actual },
        });
    }

    return { commitOid, treeOid, parentOid };
}


// A tree node is loaded lazily from the store. `entries` maps name to
// { mode, oid, node }, where `node` is set only for subtrees we descended
// into. Only dirty nodes are re-serialized, so untouched trees keep their oids.
function createTreeNode(oid) {
    return { oid, entries: null, isDirty: false };
}

async function loadTreeNode(objects, node) {
    if (node.entries === null) {
        const entries = await readTree(objects, node.oid);
        node.entries = new Map(entries.map((entry) => [ entry.name, { mode: entry.mode, oid: entry.oid, node: null } ]));
    }
    return node.entries;
}

async function applyWrite(objects, root, edit) {
    const { segments, path } = edit;
    const parents = [ root ];
    let node = root;

    for (const segment of segments.slice(0, -1)) {
        const entries = await loadTreeNode(objects, node);
        let entry = entries.get(segment);

        if (entry === undefined) {
            entry = { mode: MODES.TREE, oid: null, node: createTreeNode(null) };
            entries.set(segment, entry);
        } else if (isGitlinkMode(entry.mode)) {
            throw invalidArgument(`Path ${ path } goes through a gitlink`, 'gitlink-path', path);
        } else if (!isTreeMode(entry.mode)) {
            throw invalidArgument(`Path ${ path } is below an existing file`, 'path-conflict', path);
        }

        entry.node = entry.node ?? createTreeNode(entry.oid);
        node = entry.node;
        parents.push(node);
    }

    const entries = await loadTreeNode(objects, node);
    const name = segments[segments.length - 1];
    const existing = entries.get(name);

    if (existing !== undefined && isTreeMode(existing.mode)) {
        throw invalidArgument(`Path ${ path } is an existing directory`, 'path-conflict', path);
    }

    const oid = await writeOrFindBlob(objects, edit);
    entries.set(name, { mode: edit.mode, oid, node: null });
    parents.forEach((parent) => {
        parent.isDirty = true;
    });
}

async function applyDelete(objects, root, segments, path) {
    const parents = [ root ];
    let node = root;

    for (const segment of segments.slice(0, -1)) {
        const entries = await loadTreeNode(objects, node);
        const entry = entries.get(segment);

        if (entry !== undefined && isGitlinkMode(entry.mode)) {
            throw invalidArgument(`Path ${ path } goes through a gitlink`, 'gitlink-path', path);
        }
        // Nothing exists at the path, so there is nothing to delete.
        if (entry === undefined || !isTreeMode(entry.mode)) {
            return;
        }

        entry.node = entry.node ?? createTreeNode(entry.oid);
        node = entry.node;
        parents.push(node);
    }

    const entries = await loadTreeNode(objects, node);
    if (!entries.delete(segments[segments.length - 1])) {
        return;
    }

    parents.forEach((parent) => {
        parent.isDirty = true;
    });
}

async function writeOrFindBlob(objects, edit) {
    if (edit.content !== undefined) {
        return await objects.write('blob', edit.content);
    }

    if (!await objects.has(edit.oid)) {
        throw new GitError('NotFound', `Blob ${ edit.oid } for ${ edit.path } not found`, {
            data: { oid: edit.oid, path: edit.path },
        });
    }
    return edit.oid;
}

// Returns the node's new oid, or null when it has no entries left so the
// parent prunes it.
async function writeTreeNode(objects, node) {
    const treeEntries = [];

    for (const [ name, entry ] of node.entries) {
        let { oid } = entry;
        if (entry.node !== null && entry.node.isDirty) {
            oid = await writeTreeNode(objects, entry.node);
        }
        if (oid !== null) {
            treeEntries.push({ mode: entry.mode, name, oid });
        }
    }

    if (treeEntries.length === 0) {
        return null;
    }

    return await objects.write('tree', serializeTree(treeEntries));
}

function normalizeEdit(edit) {
    const {
        path,
        content,
        oid,
        mode,
        isDelete,
    } = edit ?? {};

    const segments = splitPath(path);

    if (isDelete === true) {
        return { path, segments, isDelete: true };
    }

    const normalizedMode = mode ?? MODES.FILE;
    if (!WRITABLE_MODES.has(normalizedMode)) {
        throw invalidArgument(`Edit for ${ path } has an unsupported mode: ${ mode }`, 'invalid-mode', path);
    }

    if (oid !== undefined && content === undefined) {
        if (typeof oid !== 'string' || !HEX_OID_PATTERN.test(oid)) {
            throw invalidArgument(`Edit for ${ path } has a malformed oid: ${ oid }`, 'invalid-oid', path);
        }
        return { path, segments, isDelete: false, oid, mode: normalizedMode };
    }

    if (oid === undefined && typeof content === 'string') {
        return { path, segments, isDelete: false, content: encodeUtf8(content), mode: normalizedMode };
    }
    if (oid === undefined && content instanceof Uint8Array) {
        return { path, segments, isDelete: false, content, mode: normalizedMode };
    }

    throw invalidArgument(`Edit for ${ path } needs exactly one of content or oid, or isDelete: true`, 'invalid-edit', path);
}

function splitPath(path) {
    if (typeof path !== 'string' || path.length === 0 || path.includes('\0')) {
        throw invalidArgument(`Invalid path: ${ JSON.stringify(path) }`, 'invalid-path', path);
    }

    const segments = path.split('/');
    for (const segment of segments) {
        // Also rejects a leading or trailing `/` and `//`, which produce
        // empty segments. `.git` and its aliases are refused because git
        // fsck (and so every push) rejects trees containing them.
        if (segment === '' || segment === '.' || segment === '..' || isGitDirectoryName(segment)) {
            throw invalidArgument(`Invalid path: ${ JSON.stringify(path) }`, 'invalid-path', path);
        }
    }

    return segments;
}

function isGitDirectoryName(name) {
    if (NTFS_DOTGIT_PATTERN.test(name)) {
        return true;
    }

    // ASCII folding only, as git does; toLowerCase would also fold
    // non-ASCII letters.
    const folded = name.replace(HFS_IGNORED_PATTERN, '').replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    return folded === '.git';
}

function normalizeIdentity(identity, now, role) {
    const {
        name,
        email,
        timestamp = now,
        timezone = '+0000',
    } = identity ?? {};

    if (typeof name !== 'string' || FORBIDDEN_IDENTITY_CHARACTERS.test(name)) {
        throw invalidArgument(`Invalid ${ role } name`, 'invalid-identity');
    }
    if (typeof email !== 'string' || FORBIDDEN_IDENTITY_CHARACTERS.test(email)) {
        throw invalidArgument(`Invalid ${ role } email`, 'invalid-identity');
    }
    if (!Number.isInteger(timestamp) || timestamp < 0) {
        throw invalidArgument(`Invalid ${ role } timestamp`, 'invalid-identity');
    }
    if (typeof timezone !== 'string' || !TIMEZONE_PATTERN.test(timezone)) {
        throw invalidArgument(`Invalid ${ role } timezone`, 'invalid-identity');
    }

    return { name, email, timestamp, timezone };
}

function assertOid(oid, label) {
    if (typeof oid !== 'string' || !HEX_OID_PATTERN.test(oid)) {
        throw invalidArgument(`Malformed ${ label } oid: ${ oid }`, 'invalid-oid');
    }
}

function invalidArgument(message, reason, path) {
    const data = path === undefined ? { reason } : { reason, path };
    return new GitError('InvalidArgument', message, { data });
}
