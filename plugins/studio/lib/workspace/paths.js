/**
 * Path helpers shared by the workspace modules. VFS paths are canonical and
 * absolute (`/a/b`, root `/`); git paths are relative (`a/b`).
 * @module workspace/paths
 */


/**
 * Converts a canonical VFS path (not the root) to a git path.
 * @param {string} path
 * @returns {string}
 */
export function toGitPath(path) {
    return path.slice(1);
}

/**
 * Converts a git path to a canonical VFS path.
 * @param {string} path
 * @returns {string}
 */
export function toVfsPath(path) {
    return `/${ path }`;
}

/**
 * Tests whether `path` equals `root` or lies below it.
 * @param {string} path - A canonical VFS path
 * @param {string} root - A canonical VFS path; `/` contains everything
 * @returns {boolean}
 */
export function isAtOrBelow(path, root) {
    return root === '/' || path === root || path.startsWith(`${ root }/`);
}

/**
 * Lists the proper ancestors of a canonical VFS path, root first. The root
 * itself has none.
 * @param {string} path
 * @returns {string[]} For `/a/b/c`: `['/', '/a', '/a/b']`
 */
export function listAncestors(path) {
    if (path === '/') {
        return [];
    }

    const ancestors = [ '/' ];
    let index = path.indexOf('/', 1);
    while (index !== -1) {
        ancestors.push(path.slice(0, index));
        index = path.indexOf('/', index + 1);
    }
    return ancestors;
}

/**
 * The directory holding a canonical VFS path (not the root).
 * @param {string} path
 * @returns {string}
 */
export function getParentPath(path) {
    const index = path.lastIndexOf('/');
    return index === 0 ? '/' : path.slice(0, index);
}

/**
 * Compares two strings by their UTF-8 bytes, which is code point order.
 * @param {string} a
 * @param {string} b
 * @returns {number} Negative, zero or positive
 */
export function compareUtf8(a, b) {
    let i = 0;
    let j = 0;

    while (i < a.length && j < b.length) {
        const x = a.codePointAt(i);
        const y = b.codePointAt(j);
        if (x !== y) {
            return x < y ? -1 : 1;
        }
        i += x > 0xFFFF ? 2 : 1;
        j += y > 0xFFFF ? 2 : 1;
    }

    return (a.length - i) - (b.length - j);
}

/**
 * Keeps only the maximal paths: a path at or below another listed path is
 * dropped.
 * @param {Iterable<string>} paths - Canonical VFS paths
 * @returns {string[]} Sorted by UTF-8 bytes
 */
export function selectMaximalPaths(paths) {
    const unique = new Set(paths);
    if (unique.has('/')) {
        return [ '/' ];
    }

    return Array.from(unique)
        .filter((path) => !listAncestors(path).some((ancestor) => unique.has(ancestor)))
        .sort(compareUtf8);
}
