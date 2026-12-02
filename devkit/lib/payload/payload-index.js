/**
 * The payload's packed layout and its index (CLI-4, A5).
 *
 * A payload is addressed by logical POSIX paths under four roots: `kixx/`
 * (core), `plugins/<name>/`, `themes/<name>/`, and `skeleton/` (the project
 * skeleton). In a package, all four are staged under `payload/`, and every
 * file's name ends with `PAYLOAD_FILE_SUFFIX`. `payload/index.json` lists
 * every logical path with the SHA-256 of its bytes, for the https reader,
 * which can't list a directory.
 * @module payload-index
 */

/** The format version of `payload/index.json`. */
export const PAYLOAD_INDEX_VERSION = 1;

/** Where the index is, relative to the package root. */
export const PAYLOAD_INDEX_PATH = 'payload/index.json';

/**
 * Ends the name of every staged payload file. JSR rewrites the import
 * specifiers of each JavaScript and TypeScript file it publishes, even
 * inside comments, which changes the file's bytes. The suffix makes a
 * payload file opaque to it.
 */
export const PAYLOAD_FILE_SUFFIX = '.payload';

/**
 * Each logical root and the directory that holds it, relative to the
 * package root.
 */
export const PACKAGE_DIRECTORIES = Object.freeze({
    kixx: 'payload/kixx',
    plugins: 'payload/plugins',
    themes: 'payload/themes',
    skeleton: 'payload/skeleton',
});

/**
 * Maps a logical payload path to its path relative to the package root.
 * @param {string} logicalPath - For example `kixx/plugin.json` or `skeleton/package.json`.
 * @returns {string} For example `payload/kixx/plugin.json.payload` or `payload/skeleton/package.json.payload`.
 * @throws {Error} When the path is not under one of the four roots.
 */
export function packagePathFor(logicalPath) {
    const slash = logicalPath.indexOf('/');
    const root = slash === -1 ? '' : logicalPath.slice(0, slash);

    if (!Object.hasOwn(PACKAGE_DIRECTORIES, root) || slash === logicalPath.length - 1) {
        throw new Error(`"${ logicalPath }" is not a payload path: it must start with kixx/, plugins/, themes/, or skeleton/`);
    }

    return `${ PACKAGE_DIRECTORIES[root] }${ logicalPath.slice(slash) }${ PAYLOAD_FILE_SUFFIX }`;
}

/**
 * Serializes the index: `payloadVersion`, `kixxVersion`, then `files` with
 * its keys sorted, in 4-space JSON with a trailing newline, so staging the
 * same payload twice writes the same bytes.
 * @param {Object} options
 * @param {string} options.kixxVersion - Core's version, from `kixx/plugin.json`.
 * @param {Object<string, string>} options.files - Logical path to SHA-256 hex digest.
 * @returns {string} The text of `payload/index.json`.
 */
export function serializePayloadIndex({ kixxVersion, files }) {
    const sortedFiles = {};

    for (const logicalPath of Object.keys(files).sort()) {
        sortedFiles[logicalPath] = files[logicalPath];
    }

    const index = {
        payloadVersion: PAYLOAD_INDEX_VERSION,
        kixxVersion,
        files: sortedFiles,
    };

    return `${ JSON.stringify(index, null, 4) }\n`;
}

/**
 * Parses and checks the text of `payload/index.json`.
 * @param {string} text - The index text.
 * @param {string} source - Where it came from, for error messages.
 * @returns {{ kixxVersion: string, files: Object<string, string> }}
 * @throws {Error} When the text is not a version 1 index.
 */
export function parsePayloadIndex(text, source) {
    let index;

    try {
        index = JSON.parse(text);
    } catch (cause) {
        throw new Error(`The kixx-dev payload index at ${ source } is not valid JSON`, { cause });
    }

    if (index?.payloadVersion !== PAYLOAD_INDEX_VERSION) {
        throw new Error(
            `The kixx-dev payload index at ${ source } has payloadVersion ${ JSON.stringify(index?.payloadVersion) }; `
            + `this kixx-dev reads version ${ PAYLOAD_INDEX_VERSION }`,
        );
    }

    if (typeof index.kixxVersion !== 'string' || index.kixxVersion.length === 0) {
        throw new Error(`The kixx-dev payload index at ${ source } has no kixxVersion`);
    }

    const files = index.files;
    const validFiles = files !== null && typeof files === 'object' && !Array.isArray(files)
        && Object.entries(files).every(([ logicalPath, digest ]) => {
            return isPayloadPath(logicalPath) && /^[0-9a-f]{64}$/.test(digest);
        });

    if (!validFiles) {
        throw new Error(`The kixx-dev payload index at ${ source } has an invalid files map`);
    }

    return { kixxVersion: index.kixxVersion, files };
}

function isPayloadPath(logicalPath) {
    try {
        packagePathFor(logicalPath);
    } catch {
        return false;
    }

    // A path the reader turns into a URL must not climb out of the package.
    return logicalPath.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}
