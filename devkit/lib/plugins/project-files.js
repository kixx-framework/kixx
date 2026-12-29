/**
 * Reads of a project's own files that planning an install shares: a file
 * that may be absent, and what a regeneration would do to each generated
 * file. Nothing is written.
 * @module plugins/project-files
 */

import path from 'node:path';

import UsageError from '../usage-error.js';


/**
 * Reads a text file that may not exist.
 * @param {import('../file-system.js').FileSystem} fileSystem
 * @param {string} filepath - Absolute path
 * @returns {Promise<string|null>} The text, or `null` when there is no such file
 * @throws {UsageError} When the file exists and can't be read
 */
export async function readTextFileIfPresent(fileSystem, filepath) {
    try {
        return await fileSystem.readFile(filepath);
    } catch (cause) {
        if (cause.code === 'ENOENT') {
            return null;
        }

        throw new UsageError(`Unable to read ${ filepath }: ${ cause.message }`, { cause });
    }
}

/**
 * Says what writing each rendered file would do to the project, by
 * comparing its text with the file on disk.
 * @param {Object} args
 * @param {string} args.projectDirectory - Absolute path of the project
 * @param {Map<string, string>} args.rendered - File text by name, as the project's `renderProjectFiles()` resolves it
 * @param {import('../file-system.js').FileSystem} args.fileSystem
 * @returns {Promise<Array<{ path: string, action: 'created'|'updated'|'unchanged' }>>} In the generator's order
 */
export async function planGeneratedFiles(args) {
    const { projectDirectory, rendered, fileSystem } = args;
    const files = [];

    for (const [ fileName, text ] of rendered) {
        // In the generator's order, which is the order they are reported in.
        // eslint-disable-next-line no-await-in-loop
        const current = await readTextFileIfPresent(fileSystem, path.join(projectDirectory, fileName));

        let action = 'updated';

        if (current === null) {
            action = 'created';
        } else if (current === text) {
            action = 'unchanged';
        }

        files.push({ path: fileName, action });
    }

    return files;
}
