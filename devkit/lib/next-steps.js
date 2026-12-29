/**
 * What a command that edits a project's files tells the user to do next.
 * The commands that write them share one format, so a person reads, and a
 * script parses, every list the same way.
 * @module next-steps
 */

/**
 * The note for a command that changed a tracked file: the code fingerprint
 * covers every tracked file that is not content, so the next commit is new
 * code to an environment that is already running.
 * @type {string}
 */
export const FINGERPRINT_NOTE = 'Committing these changes gives the project a new code fingerprint. An environment that is '
    + 'already running then refuses content-only publishes from the new commit until its code is deployed again. '
    + 'On Cloudflare, "kixx-dev deploy -e <environment>" does that. On a Node.js or Deno host, that means '
    + 'pre-staging the content under a new build id and restarting the server with it.';

/**
 * Formats one step: an instruction that ends with a colon, then each line
 * to copy, indented four spaces.
 * @param {string} instruction - One line, without the colon
 * @param {string[]} lines - Commands, or the names and paths the instruction speaks of
 * @returns {string}
 */
export function formatStep(instruction, lines) {
    // An entry may hold more than one line.
    const indented = lines.join('\n').split('\n').map((line) => `    ${ line }`);

    return `${ instruction }:\n${ indented.join('\n') }`;
}
