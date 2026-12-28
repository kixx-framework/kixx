/**
 * Creates an in-memory stand-in for `lib/file-system.js`. A file's contents
 * are a string (text) or a `Uint8Array` (bytes). Directories are implied by
 * the files under them. `modes` holds the mode a file was last written with,
 * when one was given. Reads of an unknown path reject with an `ENOENT`
 * error, like the real one. Paths are absolute POSIX paths. Add methods as
 * tests need them.
 * @param {Object<string, string|Uint8Array>} [files] - Absolute filepath to file contents
 * @param {Object} [options]
 * @param {Object<string, string>} [options.realpaths] - What `realpath()` resolves a path to, standing in for a symbolic link. Any other existing path resolves to itself.
 * @returns {{ files: Map<string, string|Uint8Array>, modes: Map<string, number>, readFile: Function, readBinaryFile: Function, readDirectory: Function, stat: Function, lstat: Function, realpath: Function, writeFile: Function, writeBinaryFile: Function, isFile: Function, makeDirectory: Function, remove: Function }}
 */
export default function createMemoryFileSystem(files, options) {
    const contents = new Map(Object.entries(files ?? {}));
    const realpaths = options?.realpaths ?? {};

    // The mode each file was last written with, when one was given.
    const modes = new Map();

    // Directories made with makeDirectory(), which may hold no file.
    const directories = new Set();

    const isDirectory = (filepath) => {
        const prefix = filepath.endsWith('/') ? filepath : `${ filepath }/`;
        if (directories.has(filepath.replace(/\/+$/, ''))) {
            return true;
        }
        for (const name of [ ...contents.keys(), ...directories ]) {
            if (name.startsWith(prefix)) {
                return true;
            }
        }
        return false;
    };

    const readContents = (filepath) => {
        if (!contents.has(filepath)) {
            throw createNotFoundError(filepath);
        }
        return contents.get(filepath);
    };

    const stat = async (filepath) => {
        if (contents.has(filepath)) {
            return createEntry(filepath, false);
        }
        if (isDirectory(filepath)) {
            return createEntry(filepath, true);
        }
        throw createNotFoundError(filepath);
    };

    return {
        files: contents,
        modes,
        async readFile(filepath) {
            const value = readContents(filepath);
            return typeof value === 'string' ? value : new TextDecoder().decode(value);
        },
        async readBinaryFile(filepath) {
            const value = readContents(filepath);
            const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
        async readDirectory(directory) {
            if (contents.has(directory)) {
                const error = new Error(`ENOTDIR: not a directory, scandir '${ directory }'`);
                error.code = 'ENOTDIR';
                throw error;
            }
            if (!isDirectory(directory)) {
                throw createNotFoundError(directory);
            }

            const prefix = directory.endsWith('/') ? directory : `${ directory }/`;
            const entries = new Map();

            for (const name of contents.keys()) {
                if (name.startsWith(prefix)) {
                    const [ first, ...rest ] = name.slice(prefix.length).split('/');
                    entries.set(first, rest.length > 0);
                }
            }

            for (const name of directories) {
                if (name.startsWith(prefix)) {
                    entries.set(name.slice(prefix.length).split('/')[0], true);
                }
            }

            return [ ...entries ].map(([ name, directoryEntry ]) => createEntry(name, directoryEntry));
        },
        stat,
        // It holds no links, so there is nothing not to follow.
        lstat: stat,
        async realpath(filepath) {
            if (Object.hasOwn(realpaths, filepath)) {
                return realpaths[filepath];
            }
            if (contents.has(filepath) || isDirectory(filepath)) {
                return filepath;
            }
            throw createNotFoundError(filepath);
        },
        async writeFile(filepath, text, writeOptions) {
            contents.set(filepath, text);

            if (writeOptions?.mode !== undefined) {
                modes.set(filepath, writeOptions.mode);
            }
        },
        async writeBinaryFile(filepath, bytes) {
            contents.set(filepath, Uint8Array.from(bytes));
        },
        async isFile(filepath) {
            return contents.has(filepath);
        },
        async makeDirectory(directory) {
            if (contents.has(directory)) {
                const error = new Error(`EEXIST: file already exists, mkdir '${ directory }'`);
                error.code = 'EEXIST';
                throw error;
            }
            directories.add(directory.replace(/\/+$/, ''));
        },
        async remove(filepath) {
            const prefix = `${ filepath.replace(/\/+$/, '') }/`;
            for (const name of [ ...contents.keys() ]) {
                if (name === filepath || name.startsWith(prefix)) {
                    contents.delete(name);
                }
            }
            for (const name of [ ...directories ]) {
                if (name === filepath.replace(/\/+$/, '') || name.startsWith(prefix)) {
                    directories.delete(name);
                }
            }
        },
    };
}

function createEntry(name, directory) {
    return {
        name,
        isFile: () => !directory,
        isDirectory: () => directory,
        isSymbolicLink: () => false,
    };
}

function createNotFoundError(filepath) {
    const error = new Error(`ENOENT: no such file or directory, open '${ filepath }'`);
    error.code = 'ENOENT';
    return error;
}
