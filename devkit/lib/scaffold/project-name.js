import path from 'node:path';

import UsageError from '../usage-error.js';

/**
 * A project name: lowercase letters, digits, and dashes, starting with a
 * letter, at most 63 characters. It is used as the Cloudflare Worker name
 * and in its namespace names. Cloudflare allows letters, digits, and dashes
 * in a Worker name, up to 255 characters, but a workers.dev subdomain needs
 * 63 or fewer that don't start or end with a dash (Wrangler configuration
 * docs, checked 2026-11-29).
 */
export const PROJECT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;

/**
 * Derives a project's name from its directory's basename (A-NAME): the
 * basename lowercased, each run of characters outside `[a-z0-9]` replaced
 * with `-`, and `-` trimmed from both ends. `My Site!` becomes `my-site`.
 * @param {string} directory - The project directory.
 * @returns {string}
 * @throws {UsageError} When the result isn't a valid project name, for example `2027`.
 */
export function deriveProjectName(directory) {
    const basename = path.basename(path.resolve(directory));

    const name = basename
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');

    if (!PROJECT_NAME_PATTERN.test(name)) {
        throw new UsageError(
            `Can't name a project after the directory "${ basename }". A project's name comes from its directory: `
            + 'lowercased, with other characters turned into dashes, it must start with a letter and have at most '
            + '63 lowercase letters, digits, and dashes. Choose another directory name.',
        );
    }

    return name;
}
