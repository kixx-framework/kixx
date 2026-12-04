/**
 * The one edit provisioning makes to `cloudflare-config.jsonc`: the ids it
 * found or created, and the account id (PC2). Each value replaces an
 * existing member, or is added to an object the file already has; no block
 * is ever added (OP16). Every comment and every other byte is kept.
 *
 * The edit is planned with stand-in values before anything is written, so a
 * file the scanner can't edit is refused first, then made again with the
 * real values at the end. The project's own `parseJsonc()` checks both.
 * @module cloudflare/provision/cloudflare-config-edit
 */

import UsageError from '../../usage-error.js';
import { insertJsoncMember, replaceJsoncValue } from '../../jsonc/edit-jsonc.js';
import { isObjectNotNull } from '../../vendor/kixx-assert/mod.js';


/**
 * A value to record.
 * @typedef {Object} ConfigChange
 * @property {string[]} path - Keys from the top-level object down to the member
 * @property {string} value - The string to record
 * @property {string} [hint] - What to show in place of `value` when the edit is refused
 */

/**
 * Edits the text, or refuses when the edit can't be made exactly.
 * @param {Object} args
 * @param {string} args.text - The file's text
 * @param {string} args.filepath - Named in a refusal
 * @param {Function} args.parseJsonc - The project's parser
 * @param {ConfigChange[]} args.changes
 * @returns {string} The edited text; the same text when there is no change
 * @throws {UsageError} When the file can't be edited, saying nothing was written and what to add by hand
 */
export function editCloudflareConfig(args) {
    const { text, filepath, parseJsonc, changes } = args;

    if (changes.length === 0) {
        return text;
    }

    const refuse = (problem, cause) => {
        const members = changes.map(({ path, value, hint }) => `    ${ path.join('.') }: ${ JSON.stringify(hint ?? value) }`);

        return new UsageError(
            `Unable to record ids in ${ filepath }: ${ problem }. Nothing was written. `
            + 'Set these members yourself, then run the command again:\n\n'
            + `${ members.join('\n') }\n`,
            { cause },
        );
    };

    let before;

    try {
        before = parseJsonc(text);
    } catch (cause) {
        throw new UsageError(`Unable to parse JSONC in ${ filepath }: ${ cause.message }`, { cause });
    }

    const expected = structuredClone(before);
    let edited = text;

    for (const { path, value } of changes) {
        const parentPath = path.slice(0, -1);
        const key = path.at(-1);
        const parent = readOwnPath(expected, parentPath);
        const valueText = JSON.stringify(value);

        try {
            edited = isObjectNotNull(parent) && Object.hasOwn(parent, key)
                ? replaceJsoncValue(edited, { path, valueText })
                : insertJsoncMember(edited, { path: parentPath, key, valueText });
        } catch (cause) {
            // Anything without a reason is a defect, not a file it can't edit.
            if (!cause.reason) {
                throw cause;
            }

            throw refuse(lowerFirst(cause.message), cause);
        }

        if (isObjectNotNull(parent)) {
            parent[key] = value;
        }
    }

    let after;

    try {
        after = parseJsonc(edited);
    } catch (cause) {
        throw refuse('the edited text does not parse', cause);
    }

    // Both hold their keys in the file's order, so the texts are equal
    // exactly when the values are.
    if (JSON.stringify(after) !== JSON.stringify(expected)) {
        throw refuse('the edit would change more than those members');
    }

    return edited;
}

function readOwnPath(value, path) {
    let current = value;

    for (const key of path) {
        if (!isObjectNotNull(current) || !Object.hasOwn(current, key)) {
            return undefined;
        }
        current = current[key];
    }

    return current;
}

function lowerFirst(text) {
    return text.charAt(0).toLowerCase() + text.slice(1);
}
