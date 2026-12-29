/**
 * A plugin's files, from the payload to a project. Every byte is read, and
 * with a remote payload checked against its digest, before the first is
 * written.
 * @module plugins/plugin-files
 */

import path from 'node:path';

import { sha256HexBytes } from '../canonical-hash.js';
import defaultFileSystem from '../file-system.js';


/**
 * One file of a plugin.
 * @typedef {Object} PluginFile
 * @property {string} path - Its POSIX path from the project root, such as `plugins/doc-store/plugin.json`
 * @property {Uint8Array} bytes
 * @property {string} digest - The SHA-256 of the bytes, as the lockfile records it
 */

/**
 * Reads every file of a plugin from the payload.
 * @param {Object} args
 * @param {import('../payload/directory-payload.js').Payload} args.payload
 * @param {string} args.name - A plugin the payload lists
 * @returns {Promise<PluginFile[]>} Sorted by path
 */
export async function readPluginFiles(args) {
    const { payload, name } = args;
    const files = [];

    // The trailing slash keeps "doc" from matching "plugins/doc-store/".
    for (const logicalPath of await payload.listFiles(`plugins/${ name }/`)) {
        // eslint-disable-next-line no-await-in-loop
        const bytes = await payload.readFile(logicalPath);

        // A plugin's logical path is its path in a project.
        files.push({ path: logicalPath, bytes, digest: sha256HexBytes(bytes) });
    }

    return files;
}

/**
 * Writes a plugin's files into a project, each byte for byte.
 * @param {Object} args
 * @param {string} args.directory - Absolute path of the project
 * @param {PluginFile[]} args.files
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<void>}
 */
export async function writePluginFiles(args) {
    const { directory, files, fileSystem = defaultFileSystem } = args;

    for (const file of files) {
        // eslint-disable-next-line no-await-in-loop
        await fileSystem.writeBinaryFile(path.join(directory, ...file.path.split('/')), file.bytes);
    }
}
