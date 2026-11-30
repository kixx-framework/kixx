import path from 'node:path';

import { sha256HexBytes } from '../canonical-hash.js';
import defaultFileSystem from '../file-system.js';
import { createDirectoryPayload } from '../payload/directory-payload.js';

/**
 * The project lockfile, `kixx.lock.json` (D4, A-LOCK). It records the Kixx
 * version a project was written from, its installed plugins, and the
 * SHA-256 of every vendored file: everything under `kixx/` and under each
 * installed plugin's directory. Theme, skeleton, generated, and app files
 * are the project's own (D31, THM-2), so they aren't listed. `upgrade`
 * downloads the recorded version's payload as its merge base (D39), so
 * the lockfile holds hashes only. Nothing checks it: editing a vendored
 * file is allowed (D54). See `docs/scaffold-and-lockfile.md`.
 * @module lockfile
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
 * @returns {Promise<{ lockfileVersion: number, kixx: { version: string }, plugins: Object<string, { version: string }>, files: Object<string, string> }>}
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
 * @param {Object} lockfile - From {@link createLockfile}.
 * @returns {string}
 */
export function serializeLockfile(lockfile) {
    return `${ JSON.stringify(sortKeys(lockfile), null, 4) }\n`;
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
