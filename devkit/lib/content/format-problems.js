import { isNonEmptyString, isObjectNotNull } from '../vendor/kixx-assert/mod.js';


const NO_FILE = '(no file)';
const NO_CODE = 'problem';


/**
 * Formats the content compiler's problems as text lines: one group per file,
 * in the order each file first appears, and one line per problem with its
 * code and its message.
 *
 * ```
 * pages/blog/page.html
 *   template-syntax-error: Unclosed block "if" (line 4)
 * ```
 *
 * It never throws: a problem with a missing field is still printed.
 * @param {Array<Object>} problems - Problems as the project's compiler made them: `{ code, message, filepath }` and more
 * @returns {string[]} Lines, without line endings. Empty when there is no problem.
 */
export function formatProblems(problems) {
    if (!Array.isArray(problems)) {
        return [];
    }

    const groups = new Map();

    for (const problem of problems) {
        const source = isObjectNotNull(problem) ? problem : {};
        const filepath = isNonEmptyString(source.filepath) ? source.filepath : NO_FILE;
        const code = isNonEmptyString(source.code) ? source.code : NO_CODE;
        const message = isNonEmptyString(source.message) ? source.message : '';

        if (!groups.has(filepath)) {
            groups.set(filepath, []);
        }

        groups.get(filepath).push(message ? `  ${ code }: ${ message }` : `  ${ code }`);
    }

    const lines = [];

    for (const [ filepath, problemLines ] of groups) {
        lines.push(filepath, ...problemLines);
    }

    return lines;
}
