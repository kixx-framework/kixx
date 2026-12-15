/**
 * The Git-style glob syntax shared by `.gitignore` (`workspace/ignore.js`)
 * and `fs.glob` and `fs.grep` (`vfs/search.js`):
 *
 * - `*` matches any run of characters but `/`, and `?` matches one
 *   character but `/`;
 * - `[...]` matches one character from a set or range, negated with a
 *   leading `!` or `^`, and never matches `/`;
 * - `**` matches any number of directories, but only as a leading `**` + `/`,
 *   a trailing `/` + `**` (or the whole pattern), or a `/` + `**` + `/`
 *   between slashes; any other `**` acts as `*`;
 * - `\` escapes the next character.
 *
 * Patterns work on code points, so a character outside the BMP is one
 * character. Matching is case-sensitive. There are no POSIX character
 * classes (`[[:alpha:]]`) and no brace expansion (`{a,b}` is literal). A
 * pattern with an unterminated `[` or a trailing lone `\` never matches,
 * as in git.
 * @module vfs/glob
 */

// Characters that must be escaped outside a class in a `u` regex. Escaping
// anything else there is a syntax error.
const REGEX_SYNTAX = new Set([ '^', '$', '\\', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '/' ]);

/**
 * Compiles a glob to regex source, without anchors. Anchor it as
 * `` new RegExp(`^${ source }$`, 'su') `` and test it against a path
 * relative to the directory the pattern is rooted at.
 * @param {string} glob
 * @returns {string|null} Regex source, or `null` for a pattern git never
 *   matches (an unterminated `[` or a trailing lone `\`)
 */
export function compileGlob(glob) {
    const chars = Array.from(glob);
    let source = '';
    let i = 0;

    if (chars[0] === '*' && chars[1] === '*' && chars[2] === '/') {
        source += '(?:.*/)?';
        i = 3;
    }

    while (i < chars.length) {
        const char = chars[i];

        if (char === '\\') {
            if (i + 1 >= chars.length) {
                return null;
            }
            source += escapeLiteral(chars[i + 1]);
            i += 2;
        } else if (char === '*') {
            const runEnd = skipStars(chars, i);
            const isDoubleStar = runEnd - i >= 2;
            const isAfterSlash = i === 0 || chars[i - 1] === '/';

            if (isDoubleStar && isAfterSlash && runEnd === chars.length) {
                // A trailing `**` after a slash (or the whole pattern):
                // everything inside, at any depth.
                source += '.+';
            } else if (isDoubleStar && isAfterSlash && chars[runEnd] === '/') {
                // `**` between slashes: zero or more directories.
                source += '(?:.*/)?';
                i = runEnd + 1;
                continue;
            } else {
                source += '[^/]*';
            }
            i = runEnd;
        } else if (char === '?') {
            source += '[^/]';
            i += 1;
        } else if (char === '[') {
            const parsed = compileClass(chars, i);
            if (parsed === null) {
                return null;
            }
            source += parsed.source;
            i = parsed.end;
        } else {
            source += escapeLiteral(char);
            i += 1;
        }
    }

    return source;
}

function skipStars(chars, start) {
    let end = start;
    while (chars[end] === '*') {
        end += 1;
    }
    return end;
}

function escapeLiteral(char) {
    return REGEX_SYNTAX.has(char) ? `\\${ char }` : char;
}

// Compiles `[...]` starting at `start` (the `[`). Returns null when the class
// is not terminated.
function compileClass(chars, start) {
    let i = start + 1;
    let isNegated = false;

    if (chars[i] === '!' || chars[i] === '^') {
        isNegated = true;
        i += 1;
    }

    const items = [];
    let isFirst = true;

    while (i < chars.length && (chars[i] !== ']' || isFirst)) {
        isFirst = false;

        let low = chars[i];
        if (low === '\\') {
            i += 1;
            if (i >= chars.length) {
                return null;
            }
            low = chars[i];
        }
        i += 1;

        if (chars[i] === '-' && i + 1 < chars.length && chars[i + 1] !== ']') {
            let high = chars[i + 1];
            i += 2;
            if (high === '\\') {
                if (i >= chars.length) {
                    return null;
                }
                high = chars[i];
                i += 1;
            }

            // A reversed range matches nothing, as in git.
            if (low.codePointAt(0) <= high.codePointAt(0)) {
                items.push(`${ escapeClassChar(low) }-${ escapeClassChar(high) }`);
            }
        } else {
            items.push(escapeClassChar(low));
        }
    }

    if (i >= chars.length) {
        return null;
    }

    // A bracket expression never matches `/` in a path.
    const body = items.join('');
    const source = isNegated ? `[^/${ body }]` : `(?!/)[${ body }]`;
    return { source: body === '' && !isNegated ? '(?!)' : source, end: i + 1 };
}

function escapeClassChar(char) {
    return '\\]['.includes(char) || char === '^' || char === '-' ? `\\${ char }` : char;
}
