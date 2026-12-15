/**
 * Ref name validation, symbolic ref resolution, branch and remote-tracking
 * ref names, and the shallow record.
 *
 * The shallow record is kept in the RefStore as entries `shallow/<oid>` whose
 * value is the oid. Those names are not refs, so ref listings must always use
 * the `refs/` prefix.
 * @module git/refs
 */

import { GitError } from './errors.js';


/**
 * The only remote name the core uses; there is no config file.
 * @type {string}
 */
export const REMOTE_NAME = 'origin';

const MAX_SYMREF_DEPTH = 5;
const SYMREF_PREFIX = 'ref: ';
const SHALLOW_PREFIX = 'shallow/';
const HEX_OID_PATTERN = /^[0-9a-f]{40}$/;

// Control characters, space, and the characters git reserves for revision
// syntax and globbing.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARACTERS = /[\x00-\x20\x7f~^:?*[\\]/;


/**
 * Checks a full ref name against the `git check-ref-format` rules the core
 * needs: no `..`, control characters, space, `~ ^ : ? * [ \`, or `@{`; no
 * leading `/` or `-`; no trailing `/` or `.`; no empty components; no
 * component that starts with `.` or ends with `.lock`; and not `@`.
 * @param {string} name - Full name, such as `refs/heads/main`
 * @returns {void}
 * @throws {GitError} `InvalidArgument` when the name is not valid
 */
export function assertValidRefName(name) {
    if (typeof name !== 'string' || name.length === 0) {
        throw invalidRefName(name, 'is empty');
    }
    if (name === '@') {
        throw invalidRefName(name, 'is "@"');
    }
    if (FORBIDDEN_CHARACTERS.test(name)) {
        throw invalidRefName(name, 'contains a forbidden character');
    }
    if (name.includes('..') || name.includes('@{')) {
        throw invalidRefName(name, 'contains ".." or "@{"');
    }
    if (name.startsWith('/') || name.startsWith('-')) {
        throw invalidRefName(name, 'starts with "/" or "-"');
    }
    if (name.endsWith('/') || name.endsWith('.')) {
        throw invalidRefName(name, 'ends with "/" or "."');
    }

    for (const component of name.split('/')) {
        if (component.length === 0) {
            throw invalidRefName(name, 'has an empty component');
        }
        if (component.startsWith('.') || component.endsWith('.lock')) {
            throw invalidRefName(name, 'has a component starting with "." or ending with ".lock"');
        }
    }
}

/**
 * Builds a local branch ref name.
 * @param {string} branch - Short branch name, such as `main`
 * @returns {string} `refs/heads/<branch>`
 * @throws {GitError} `InvalidArgument` when the result is not a valid ref name
 */
export function branchRef(branch) {
    const name = `refs/heads/${ branch }`;
    assertValidRefName(name);
    return name;
}

/**
 * Builds the remote-tracking ref name for a branch of `origin`.
 * @param {string} branch - Short branch name, such as `main`
 * @returns {string} `refs/remotes/origin/<branch>`
 * @throws {GitError} `InvalidArgument` when the result is not a valid ref name
 */
export function remoteBranchRef(branch) {
    const name = `refs/remotes/${ REMOTE_NAME }/${ branch }`;
    assertValidRefName(name);
    return name;
}

/**
 * Resolves a ref to an oid, following `ref: <name>` values.
 * @param {import('./stores/store-types.js').RefStore} refs
 * @param {string} name - Ref name, such as `HEAD` or `refs/heads/main`
 * @returns {Promise<string|null>} The oid, or `null` when the ref or any ref
 *   it points to is missing
 * @throws {GitError} `InvalidRef` for a value that is neither an oid nor a
 *   symbolic ref, or for more than 5 levels of symbolic refs
 */
export async function resolveRef(refs, name) {
    let currentName = name;

    for (let depth = 0; depth <= MAX_SYMREF_DEPTH; depth += 1) {
        const value = await refs.read(currentName);
        if (value === null) {
            return null;
        }
        if (HEX_OID_PATTERN.test(value)) {
            return value;
        }
        if (!value.startsWith(SYMREF_PREFIX)) {
            throw new GitError('InvalidRef', `Ref ${ currentName } has a malformed value`, {
                data: { name: currentName, value },
            });
        }

        currentName = value.slice(SYMREF_PREFIX.length);
    }

    throw new GitError('InvalidRef', `Ref ${ name } nests symbolic refs too deeply`, {
        data: { name, maxDepth: MAX_SYMREF_DEPTH },
    });
}

/**
 * Lists the recorded shallow boundary commits.
 * @param {import('./stores/store-types.js').RefStore} refs
 * @returns {Promise<string[]>} Oids, sorted
 */
export async function readShallowOids(refs) {
    const entries = await refs.list(SHALLOW_PREFIX);
    return entries.map((entry) => entry.value);
}

/**
 * Records a shallow boundary commit. Recording an oid twice is a no-op.
 * @param {import('./stores/store-types.js').RefStore} refs
 * @param {string} oid - 40-hex commit oid
 * @returns {Promise<void>}
 * @throws {GitError} `InvalidArgument` for a malformed oid
 */
export async function addShallowOid(refs, oid) {
    assertOid(oid);
    // A false result means the entry already exists, which is the goal.
    await refs.update(SHALLOW_PREFIX + oid, oid, null);
}

/**
 * Removes a shallow boundary commit. Removing a missing oid is a no-op.
 * @param {import('./stores/store-types.js').RefStore} refs
 * @param {string} oid - 40-hex commit oid
 * @returns {Promise<void>}
 * @throws {GitError} `InvalidArgument` for a malformed oid
 */
export async function removeShallowOid(refs, oid) {
    assertOid(oid);
    await refs.delete(SHALLOW_PREFIX + oid);
}


function assertOid(oid) {
    if (typeof oid !== 'string' || !HEX_OID_PATTERN.test(oid)) {
        throw new GitError('InvalidArgument', `Malformed oid: ${ oid }`, { data: { oid } });
    }
}

function invalidRefName(name, problem) {
    return new GitError('InvalidArgument', `Invalid ref name ${ JSON.stringify(name) }: ${ problem }`, {
        data: { name },
    });
}
