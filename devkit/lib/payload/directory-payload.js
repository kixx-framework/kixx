import path from 'node:path';

import defaultFileSystem from '../file-system.js';

/**
 * A payload: the source of core, plugins, themes, and the project skeleton
 * for this kixx-dev version (CLI-4, A5). Files are addressed by logical
 * POSIX paths under `kixx/`, `plugins/<name>/`, `themes/<name>/`, and
 * `skeleton/`. See `payload-index.js`.
 *
 * @typedef {Object} Payload
 * @property {string} version - Core's version, from `kixx/plugin.json`.
 * @property {(prefix?: string) => Promise<string[]>} listFiles - Sorted logical paths that start with `prefix` (default: every path).
 * @property {(logicalPath: string) => Promise<Uint8Array>} readFile - The exact bytes of one listed file.
 * @property {() => Promise<string[]>} listThemes - Sorted theme names.
 */

/**
 * Creates a payload reader over four directories on disk: the monorepo's
 * when kixx-dev runs from source, or the staged copy in a package.
 *
 * Every file or directory whose name starts with `.` is skipped, at any
 * depth. Under `plugins/` only directories holding a `plugin.json` are
 * plugins, and plain files directly under `plugins/` and `themes/` (such as
 * a README) are skipped. A root that isn't given, or whose directory doesn't
 * exist, holds nothing. Everything else is read byte for byte. The project
 * lockfile reads a project's `kixx/` and `plugins/` the same way.
 *
 * A staged copy names every file with a suffix (see `PAYLOAD_FILE_SUFFIX`
 * in `payload-index.js`). Given `fileSuffix`, the reader takes it off each
 * name, and refuses a file without it.
 *
 * @param {Object} options
 * @param {Object} options.roots - Absolute directories.
 * @param {string} options.roots.kixx - Core.
 * @param {string} [options.roots.plugins] - Holds one directory per plugin.
 * @param {string} [options.roots.themes] - Holds one directory per theme.
 * @param {string} [options.roots.skeleton] - The project skeleton.
 * @param {string} [options.fileSuffix] - What ends every file's name on disk. Defaults to none.
 * @param {import('../file-system.js').FileSystem} [options.fileSystem]
 * @returns {Promise<Payload>}
 * @throws {Error} When `kixx/plugin.json` is missing or has no version, a root holds a symbolic link, or a file's name lacks `fileSuffix`.
 */
export async function createDirectoryPayload({ roots, fileSuffix = '', fileSystem = defaultFileSystem }) {
    // Logical path to absolute path.
    const files = new Map();

    const addTree = async (logicalDirectory, directory) => {
        if (!directory) {
            return;
        }

        for (const [ name, filepath ] of await walkFiles(fileSystem, directory)) {
            if (!name.endsWith(fileSuffix)) {
                throw new Error(`The kixx-dev payload can't hold ${ filepath }: its name doesn't end with "${ fileSuffix }"`);
            }

            files.set(`${ logicalDirectory }/${ name.slice(0, name.length - fileSuffix.length) }`, filepath);
        }
    };

    await addTree('kixx', roots.kixx);
    await addTree('skeleton', roots.skeleton);

    for (const name of await listChildDirectories(fileSystem, roots.plugins)) {
        const directory = path.join(roots.plugins, name);

        if (await fileSystem.isFile(path.join(directory, `plugin.json${ fileSuffix }`))) {
            await addTree(`plugins/${ name }`, directory);
        }
    }

    for (const name of await listChildDirectories(fileSystem, roots.themes)) {
        await addTree(`themes/${ name }`, path.join(roots.themes, name));
    }

    const logicalPaths = [ ...files.keys() ].sort();

    const readFile = async (logicalPath) => {
        if (!files.has(logicalPath)) {
            throw new Error(`The kixx-dev payload has no file "${ logicalPath }"`);
        }

        return new Uint8Array(await fileSystem.readBinaryFile(files.get(logicalPath)));
    };

    const version = readVersion(await readFile('kixx/plugin.json').catch((cause) => {
        throw new Error(`The kixx-dev payload has no kixx/plugin.json (looked in ${ roots.kixx })`, { cause });
    }));

    return Object.freeze({
        version,
        async listFiles(prefix = '') {
            return logicalPaths.filter((logicalPath) => logicalPath.startsWith(prefix));
        },
        readFile,
        async listThemes() {
            return listThemeNames(logicalPaths);
        },
    });
}

/**
 * Reads core's version from the bytes of `kixx/plugin.json`.
 * @param {Uint8Array} bytes
 * @returns {string}
 * @throws {Error} When the manifest has no version.
 */
export function readVersion(bytes) {
    let manifest;

    try {
        manifest = JSON.parse(new TextDecoder().decode(bytes));
    } catch (cause) {
        throw new Error('The kixx-dev payload\'s kixx/plugin.json is not valid JSON', { cause });
    }

    if (typeof manifest?.version !== 'string' || manifest.version.length === 0) {
        throw new Error('The kixx-dev payload\'s kixx/plugin.json has no version');
    }

    return manifest.version;
}

/**
 * The sorted names of the themes among sorted logical paths.
 * @param {string[]} logicalPaths
 * @returns {string[]}
 */
export function listThemeNames(logicalPaths) {
    const names = new Set();

    for (const logicalPath of logicalPaths) {
        const [ root, name ] = logicalPath.split('/');

        if (root === 'themes') {
            names.add(name);
        }
    }

    return [ ...names ].sort();
}

// Every file under a directory, at any depth, as [ POSIX path relative to
// it, absolute path ] pairs. Dotfiles and dot-directories are skipped.
async function walkFiles(fileSystem, directory) {
    const entries = await readEntries(fileSystem, directory);
    const result = [];

    for (const entry of entries) {
        if (entry.name.startsWith('.')) {
            continue;
        }

        const filepath = path.join(directory, entry.name);

        if (entry.isDirectory()) {
            for (const [ name, childPath ] of await walkFiles(fileSystem, filepath)) {
                result.push([ `${ entry.name }/${ name }`, childPath ]);
            }
        } else if (entry.isFile()) {
            result.push([ entry.name, filepath ]);
        } else {
            // A link or device would be copied as something other than the
            // bytes it names, so the payload refuses it.
            throw new Error(`The kixx-dev payload can't hold ${ filepath }: it is not a file or a directory`);
        }
    }

    return result;
}

async function listChildDirectories(fileSystem, directory) {
    if (!directory) {
        return [];
    }

    const entries = await readEntries(fileSystem, directory);

    return entries
        .filter((entry) => !entry.name.startsWith('.') && entry.isDirectory())
        .map((entry) => entry.name);
}

// A directory that doesn't exist holds nothing: a staged payload with no
// plugins has no plugins/ directory, because packages leave empty
// directories out.
async function readEntries(fileSystem, directory) {
    try {
        return await fileSystem.readDirectory(directory);
    } catch (cause) {
        if (cause.code === 'ENOENT') {
            return [];
        }

        throw cause;
    }
}
