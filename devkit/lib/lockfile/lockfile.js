import path from 'node:path';

import { sha256HexBytes } from '../canonical-hash.js';
import defaultFileSystem from '../file-system.js';
import { createDirectoryPayload, walkFiles } from '../payload/directory-payload.js';
import UsageError from '../usage-error.js';
import { isNonEmptyString, isObjectNotNull } from '../vendor/kixx-assert/mod.js';

/**
 * The project lockfile, `kixx.lock.json` (D4, A-LOCK). It records the Kixx
 * version a project was written from, its installed plugins, and the
 * SHA-256 of every vendored file: everything under `kixx/` and under each
 * installed plugin's directory. Theme, skeleton, generated, and app files
 * are the project's own (D31, THM-2), so they aren't listed. `upgrade`
 * downloads the recorded version's payload as its merge base (D39), so
 * the lockfile holds hashes only. Editing a vendored file is allowed
 * (D54): the lockfile is how a command finds the edit. See
 * `docs/scaffold-and-lockfile.md`.
 * @module lockfile
 */

/**
 * @typedef {Object} Lockfile
 * @property {number} lockfileVersion
 * @property {{ version: string }} kixx - The version of the project's core.
 * @property {Object<string, { version: string }>} plugins - Each installed plugin's version, by name.
 * @property {Object<string, string>} files - The SHA-256 of each vendored file, by POSIX path from the project root.
 */

/** The format version of `kixx.lock.json`. */
export const LOCKFILE_VERSION = 1;

/** The lockfile's name, at the project root. */
export const LOCKFILE_NAME = 'kixx.lock.json';

/**
 * Computes the lockfile of the project in `directory` from what is on disk.
 * An installed plugin is a directory directly under `plugins/` that holds a
 * `plugin.json`. Files and directories whose names start with `.` are
 * skipped, as the payload skips them.
 * @param {Object} options
 * @param {string} options.directory - Absolute path of the project.
 * @param {import('../file-system.js').FileSystem} [options.fileSystem]
 * @returns {Promise<Lockfile>}
 * @throws {Error} When `kixx/plugin.json` or a plugin's `plugin.json` has no version.
 */
export async function createLockfile({ directory, fileSystem = defaultFileSystem }) {
    const vendored = await createDirectoryPayload({
        fileSystem,
        roots: {
            kixx: path.join(directory, 'kixx'),
            plugins: path.join(directory, 'plugins'),
        },
    });

    const files = {};
    const plugins = {};

    for (const logicalPath of await vendored.listFiles()) {
        files[logicalPath] = sha256HexBytes(await vendored.readFile(logicalPath));
    }

    for (const logicalPath of await vendored.listFiles('plugins/')) {
        const [ , name, ...rest ] = logicalPath.split('/');

        if (rest.length === 1 && rest[0] === 'plugin.json') {
            plugins[name] = { version: readPluginVersion(await vendored.readFile(logicalPath), logicalPath) };
        }
    }

    return {
        lockfileVersion: LOCKFILE_VERSION,
        kixx: { version: vendored.version },
        plugins,
        files,
    };
}

/**
 * Serializes a lockfile with object keys sorted at every level, 4-space
 * indentation, and a trailing newline, so two writes of the same tree are
 * byte-identical.
 * @param {Lockfile} lockfile
 * @returns {string}
 */
export function serializeLockfile(lockfile) {
    return `${ JSON.stringify(sortKeys(lockfile), null, 4) }\n`;
}

/**
 * Reads the project's lockfile.
 * @param {Object} args
 * @param {string} args.directory - Absolute path of the project.
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<Lockfile>}
 * @throws {UsageError} When the file is missing, can't be read, is not valid JSON, has another `lockfileVersion`, or doesn't have the shape of this version. The message names the file.
 */
export async function readLockfile(args) {
    const { directory, fileSystem = defaultFileSystem } = args ?? {};
    const filepath = path.join(directory, LOCKFILE_NAME);

    let text;

    try {
        text = await fileSystem.readFile(filepath);
    } catch (cause) {
        if (cause.code === 'ENOENT') {
            throw new UsageError(
                `The project has no ${ LOCKFILE_NAME } (looked for ${ filepath }). It records the project's `
                + 'installed plugins and vendored files. Restore it from git and try again.',
                { cause },
            );
        }

        throw new UsageError(`Unable to read ${ filepath }: ${ cause.message }`, { cause });
    }

    let lockfile;

    try {
        lockfile = JSON.parse(text);
    } catch (cause) {
        throw new UsageError(
            `${ filepath } is not valid JSON: ${ cause.message }. Restore it from git and try again.`,
            { cause },
        );
    }

    // The version first: a later version may have another shape.
    const version = isRecord(lockfile) ? lockfile.lockfileVersion : undefined;

    if (Number.isInteger(version) && version !== LOCKFILE_VERSION) {
        throw new UsageError(
            `${ filepath } has lockfileVersion ${ version }, and this kixx-dev reads version ${ LOCKFILE_VERSION }. `
            + 'It was written by a newer kixx-dev. Use that version of kixx-dev with this project.',
        );
    }

    const problem = findShapeProblem(lockfile);

    if (problem) {
        throw new UsageError(
            `${ filepath } is not a version ${ LOCKFILE_VERSION } lockfile: ${ problem }. `
            + 'Restore it from git and try again.',
        );
    }

    return lockfile;
}

/**
 * Compares the files under some of a project's directories with the
 * lockfile. It walks and hashes as {@link createLockfile} does: raw bytes,
 * and names starting with `.` skipped at any depth. Nothing is written.
 * @param {Object} args
 * @param {Lockfile} args.lockfile
 * @param {string} args.directory - Absolute path of the project.
 * @param {string[]} args.roots - The directories to check, as POSIX paths from the project root (`plugins/doc-store`). Files outside them are not looked at.
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<{ changed: string[], missing: string[], added: string[] }>} Sorted POSIX paths from the project root. `changed`: recorded, and on disk with another digest or as something other than a file. `missing`: recorded, and not on disk. `added`: on disk, and not recorded. A root that doesn't exist gives every file recorded under it as missing.
 */
export async function verifyLockfile(args) {
    const { lockfile, directory, roots, fileSystem = defaultFileSystem } = args ?? {};

    const changed = [];
    const missing = [];
    const added = [];

    for (const root of roots) {
        const prefix = `${ root.replace(/\/+$/, '') }/`;
        const onDisk = new Map();

        // One root at a time keeps the lists in a stable order.
        // eslint-disable-next-line no-await-in-loop
        for (const [ name, filepath, isFile ] of await walkFiles(fileSystem, path.join(directory, ...prefix.split('/')))) {
            onDisk.set(`${ prefix }${ name }`, { filepath, isFile });
        }

        for (const [ pathname, digest ] of Object.entries(lockfile.files)) {
            if (!pathname.startsWith(prefix)) {
                continue;
            }

            const entry = onDisk.get(pathname);

            if (!entry) {
                missing.push(pathname);
                continue;
            }

            // A link where a file was recorded has changed too.
            // eslint-disable-next-line no-await-in-loop
            if (!entry.isFile || await hashFile(fileSystem, entry.filepath) !== digest) {
                changed.push(pathname);
            }
        }

        for (const pathname of onDisk.keys()) {
            if (!Object.hasOwn(lockfile.files, pathname)) {
                added.push(pathname);
            }
        }
    }

    return { changed: changed.sort(), missing: missing.sort(), added: added.sort() };
}

/**
 * Records one plugin in a lockfile: its version, and its files in place of
 * whatever the lockfile held under `plugins/<name>/`. Every other entry is
 * kept as it is, so an edit to another vendored file still shows as a
 * digest that differs from disk. The argument is not changed.
 * @param {Lockfile} lockfile
 * @param {Object} plugin
 * @param {string} plugin.name
 * @param {string} plugin.version
 * @param {Object<string, string>} plugin.files - The SHA-256 of each of the plugin's files, by POSIX path from the project root.
 * @returns {Lockfile}
 * @throws {Error} When a path in `plugin.files` is outside `plugins/<name>/`.
 */
export function setLockfilePlugin(lockfile, plugin) {
    const { name, version, files } = plugin;
    const prefix = pluginPrefix(name);

    for (const pathname of Object.keys(files)) {
        if (!pathname.startsWith(prefix)) {
            throw new Error(`"${ pathname }" is not a file of the "${ name }" plugin (expected it under ${ prefix })`);
        }
    }

    return {
        ...lockfile,
        plugins: { ...lockfile.plugins, [name]: { version } },
        files: { ...omitPrefix(lockfile.files, prefix), ...files },
    };
}

/**
 * Takes one plugin out of a lockfile: its version, and every file under
 * `plugins/<name>/`. Every other entry is kept as it is. The argument is
 * not changed.
 * @param {Lockfile} lockfile
 * @param {string} name
 * @returns {Lockfile}
 */
export function removeLockfilePlugin(lockfile, name) {
    const plugins = { ...lockfile.plugins };

    delete plugins[name];

    return {
        ...lockfile,
        plugins,
        files: omitPrefix(lockfile.files, pluginPrefix(name)),
    };
}

async function hashFile(fileSystem, filepath) {
    return sha256HexBytes(new Uint8Array(await fileSystem.readBinaryFile(filepath)));
}

// The trailing slash keeps "doc" from matching "plugins/doc-store/".
function pluginPrefix(name) {
    return `plugins/${ name }/`;
}

function omitPrefix(files, prefix) {
    const result = {};

    for (const [ pathname, digest ] of Object.entries(files)) {
        if (!pathname.startsWith(prefix)) {
            result[pathname] = digest;
        }
    }

    return result;
}

function findShapeProblem(lockfile) {
    if (!isRecord(lockfile)) {
        return 'it is not a JSON object';
    }

    if (lockfile.lockfileVersion !== LOCKFILE_VERSION) {
        return `"lockfileVersion" is not ${ LOCKFILE_VERSION }`;
    }

    if (!isRecord(lockfile.kixx) || !isNonEmptyString(lockfile.kixx.version)) {
        return '"kixx.version" is not a string';
    }

    if (!isRecord(lockfile.plugins)) {
        return '"plugins" is not an object';
    }

    for (const [ name, plugin ] of Object.entries(lockfile.plugins)) {
        if (!isRecord(plugin) || !isNonEmptyString(plugin.version)) {
            return `"plugins.${ name }.version" is not a string`;
        }
    }

    if (!isRecord(lockfile.files)) {
        return '"files" is not an object';
    }

    for (const [ pathname, digest ] of Object.entries(lockfile.files)) {
        if (!isNonEmptyString(digest)) {
            return `the digest of "${ pathname }" in "files" is not a string`;
        }
    }

    return null;
}

function isRecord(value) {
    return isObjectNotNull(value) && !Array.isArray(value);
}

function readPluginVersion(bytes, logicalPath) {
    let manifest;

    try {
        manifest = JSON.parse(new TextDecoder().decode(bytes));
    } catch (cause) {
        throw new Error(`Can't write ${ LOCKFILE_NAME }: ${ logicalPath } is not valid JSON`, { cause });
    }

    if (typeof manifest?.version !== 'string' || manifest.version.length === 0) {
        throw new Error(`Can't write ${ LOCKFILE_NAME }: ${ logicalPath } has no version`);
    }

    return manifest.version;
}

// JSON.stringify keeps insertion order for keys that aren't array indexes.
// Lockfile keys are paths, plugin names, and fixed names.
function sortKeys(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return value;
    }

    const result = {};

    for (const key of Object.keys(value).sort()) {
        result[key] = sortKeys(value[key]);
    }

    return result;
}
