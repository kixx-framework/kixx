/**
 * The `.gitignore` rule that keeps `.kixx/` private except its tracked
 * `config.json`. `env create` adds it, and provisioning makes sure of it
 * before it saves a deploy key in `.kixx/secrets.json`.
 * @module environments/gitignore
 */

import path from 'node:path';

import defaultFileSystem from '../file-system.js';
import UsageError from '../usage-error.js';
import { isNonEmptyString } from '../vendor/kixx-assert/mod.js';


const GITIGNORE_PATHNAME = '.gitignore';
const SETTINGS_PATHNAME = '.kixx/config.json';

const GITIGNORE_LINES = Object.freeze([ '.kixx/*', '!.kixx/config.json' ]);
const GITIGNORE_COMMENT = '# Kixx settings. Only .kixx/config.json is committed.';

// Each ignores the whole directory, and git never looks inside an ignored
// directory, so no later line can bring config.json back.
const WHOLE_DIRECTORY_IGNORES = Object.freeze([ '.kixx', '.kixx/', '/.kixx', '/.kixx/' ]);


/**
 * Works out whether `.gitignore` needs the two lines, without writing.
 * @param {Object} args
 * @param {string} args.projectDirectory
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<{ path: string, action: 'unchanged'|'created'|'updated', write?: () => Promise<void> }>}
 *     `write()` is present unless the action is `unchanged`
 * @throws {UsageError} When a line ignores the whole `.kixx` directory
 */
export async function planGitignore(args) {
    const { projectDirectory, fileSystem = defaultFileSystem } = args ?? {};

    const filepath = path.join(projectDirectory, GITIGNORE_PATHNAME);
    const text = await readTextFile(fileSystem, filepath);

    // git ignores spaces at the end of a pattern.
    const lines = (text ?? '').split(/\r?\n/).map((line) => line.trimEnd());
    const wholeDirectory = lines.find((line) => WHOLE_DIRECTORY_IGNORES.includes(line));

    if (wholeDirectory) {
        throw new UsageError(
            `${ filepath } ignores the whole .kixx directory with the line "${ wholeDirectory }", which hides `
            + `${ SETTINGS_PATHNAME } from git, and the environment is recorded there. Replace that line with `
            + 'these two, then run the command again:\n\n'
            + `${ indentLines(GITIGNORE_LINES.join('\n')) }\n`,
        );
    }

    if (GITIGNORE_LINES.every((line) => lines.includes(line))) {
        return { path: GITIGNORE_PATHNAME, action: 'unchanged' };
    }

    const lineEnding = text?.includes('\r\n') ? '\r\n' : '\n';
    const block = [ GITIGNORE_COMMENT, ...GITIGNORE_LINES, '' ].join(lineEnding);

    let next = block;

    if (isNonEmptyString(text)) {
        // A blank line sets the block apart from what the file holds.
        next = text + (text.endsWith('\n') ? '' : lineEnding) + lineEnding + block;
    }

    return {
        path: GITIGNORE_PATHNAME,
        action: text === null ? 'created' : 'updated',
        async write() {
            await fileSystem.writeFile(filepath, next);
        },
    };
}

async function readTextFile(fileSystem, filepath) {
    try {
        return await fileSystem.readFile(filepath);
    } catch (cause) {
        if (cause.code === 'ENOENT') {
            return null;
        }

        throw new UsageError(`Unable to read ${ filepath }: ${ cause.message }`, { cause });
    }
}

function indentLines(text) {
    return text.split('\n').map((line) => `    ${ line }`).join('\n');
}
