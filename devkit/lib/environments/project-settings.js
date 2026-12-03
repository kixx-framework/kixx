/**
 * Reads and writes the project's own settings file, `<project>/.kixx/config.json`,
 * and never the merged view. The file is tracked, so what a command records
 * in it reaches a teammate and a CI checkout, which have no home layer.
 * @module environments/project-settings
 */

import path from 'node:path';

import defaultFileSystem from '../file-system.js';
import UsageError from '../usage-error.js';
import { assert, assertNonEmptyString, isPlainObject } from '../vendor/kixx-assert/mod.js';


/**
 * The settings file's path from the project root, with POSIX separators.
 * @type {string}
 */
export const PROJECT_SETTINGS_PATH = '.kixx/config.json';

const SETTINGS_PATHNAME = path.join(...PROJECT_SETTINGS_PATH.split('/'));


/**
 * Reads the project's settings file.
 * @param {Object} args
 * @param {string} args.projectDirectory - The project root
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<{filepath: string, exists: boolean, data: Object}>} `data` is `{}` when there is no file
 * @throws {UsageError} When the file can't be read, is not JSON, or is not a JSON object
 */
export async function readProjectSettings(args) {
    const { projectDirectory, fileSystem = defaultFileSystem } = args ?? {};

    assertNonEmptyString(projectDirectory, 'readProjectSettings() requires a projectDirectory');

    const filepath = path.join(projectDirectory, SETTINGS_PATHNAME);
    let text;

    try {
        text = await fileSystem.readFile(filepath);
    } catch (cause) {
        if (cause.code === 'ENOENT') {
            return { filepath, exists: false, data: {} };
        }

        throw new UsageError(`Unable to read ${ filepath }: ${ cause.message }`, { cause });
    }

    let data;

    try {
        data = JSON.parse(text);
    } catch (cause) {
        throw new UsageError(`Unable to parse JSON in ${ filepath }: ${ cause.message }`, { cause });
    }

    if (!isPlainObject(data)) {
        throw new UsageError(`Expected a JSON object at the top level of ${ filepath }`);
    }

    return { filepath, exists: true, data };
}

/**
 * The settings file's text: 4-space JSON with a final newline. Every writer
 * uses it, so a new project's file and one a command rewrites are the same
 * bytes.
 * @param {Object} data - The whole file's contents
 * @returns {string}
 */
export function serializeProjectSettings(data) {
    assert(isPlainObject(data), 'serializeProjectSettings() requires data to be a plain object');

    return `${ JSON.stringify(data, null, 4) }\n`;
}

/**
 * Writes the project's settings file, creating `.kixx/` when it is missing.
 * @param {Object} args
 * @param {string} args.projectDirectory - The project root
 * @param {Object} args.data - The whole file's contents
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<string>} The file's path
 */
export async function writeProjectSettings(args) {
    const { projectDirectory, data, fileSystem = defaultFileSystem } = args ?? {};

    assertNonEmptyString(projectDirectory, 'writeProjectSettings() requires a projectDirectory');
    assert(isPlainObject(data), 'writeProjectSettings() requires data to be a plain object');

    const filepath = path.join(projectDirectory, SETTINGS_PATHNAME);

    await fileSystem.writeFile(filepath, serializeProjectSettings(data));

    return filepath;
}
