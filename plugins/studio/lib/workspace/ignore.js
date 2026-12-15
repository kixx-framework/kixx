/**
 * A `.gitignore` matcher for workspace paths, following `gitignore(5)` for
 * this subset:
 *
 * - blank lines and `#` comments; `\#` and `\!` escape a leading `#` or `!`;
 * - trailing spaces are trimmed unless escaped with `\`; a CRLF line ending
 *   is trimmed;
 * - `!` negates a pattern;
 * - a trailing `/` matches directories only;
 * - a `/` at the start or in the middle anchors the pattern to the
 *   `.gitignore`'s directory; otherwise it matches the name at any depth
 *   below that directory;
 * - `*`, `?` and `[...]` (ranges, and `!` or `^` negation) never match `/`;
 *   `\` escapes the next character;
 * - `**` at the start followed by a slash, at the end after a slash, or
 *   between two slashes matches any number of directories; any other `**`
 *   acts as `*`.
 *
 * The last matching pattern wins, and a deeper `.gitignore` beats a
 * shallower one. A path inside an ignored directory is ignored and cannot be
 * re-included.
 *
 * Not supported: global excludes (`core.excludesFile`), `.git/info/exclude`,
 * `core.ignoreCase` (matching is case-sensitive), and POSIX character
 * classes such as `[[:alpha:]]`. A pattern with an unterminated `[` or a
 * trailing lone `\` never matches, as in git.
 * @module workspace/ignore
 */


/**
 * @typedef {Object} IgnoreMatcher
 * @property {function(string, string): void} addIgnoreFile -
 *   `addIgnoreFile(directoryPath, text)`: adds, or replaces, the
 *   `.gitignore` of a directory, given as a canonical VFS path (`'/'` for the
 *   root)
 * @property {function(string, boolean): boolean} isIgnored -
 *   `isIgnored(path, isDirectory)`: whether a canonical VFS path is ignored.
 *   Its ancestors are directories; `isDirectory` describes the path itself.
 *   The root is never ignored.
 */

const NEVER_MATCHES = /(?!)/;


/**
 * Creates an empty matcher. Add every `.gitignore` that applies before
 * asking about paths.
 * @returns {IgnoreMatcher}
 */
export function createIgnoreMatcher() {
    // Directory path -> compiled patterns, in file order.
    const ignoreFiles = new Map();

    // Directory path -> whether it is ignored, itself or through an
    // ancestor. Cleared when an ignore file changes.
    const directoryCache = new Map();

    function matchesOwnPatterns(path, isDirectory) {
        const candidates = [];
        for (const [ directory, patterns ] of ignoreFiles) {
            if (isBelow(path, directory)) {
                candidates.push({ directory, patterns });
            }
        }

        // Deepest first, last line first: the first match decides.
        candidates.sort((a, b) => b.directory.length - a.directory.length);

        for (const { directory, patterns } of candidates) {
            const relative = directory === '/' ? path.slice(1) : path.slice(directory.length + 1);
            const name = relative.slice(relative.lastIndexOf('/') + 1);

            for (let i = patterns.length - 1; i >= 0; i -= 1) {
                const pattern = patterns[i];
                if (pattern.isDirectoryOnly && !isDirectory) {
                    continue;
                }
                if (pattern.regex.test(pattern.isAnchored ? relative : name)) {
                    return !pattern.isNegated;
                }
            }
        }

        return false;
    }

    function isDirectoryIgnored(path) {
        if (directoryCache.has(path)) {
            return directoryCache.get(path);
        }

        const parent = parentOf(path);
        const isIgnored = (parent !== '/' && isDirectoryIgnored(parent)) || matchesOwnPatterns(path, true);
        directoryCache.set(path, isIgnored);
        return isIgnored;
    }

    return {
        addIgnoreFile(directoryPath, text) {
            if (typeof directoryPath !== 'string' || !directoryPath.startsWith('/')) {
                throw new TypeError('directoryPath must be a canonical path');
            }
            if (typeof text !== 'string') {
                throw new TypeError('text must be a string');
            }

            ignoreFiles.set(directoryPath, parseIgnoreFile(text));
            directoryCache.clear();
        },

        isIgnored(path, isDirectory) {
            if (typeof path !== 'string' || !path.startsWith('/')) {
                throw new TypeError('path must be a canonical path');
            }
            if (path === '/') {
                return false;
            }

            if (isDirectory) {
                return isDirectoryIgnored(path);
            }

            const parent = parentOf(path);
            return (parent !== '/' && isDirectoryIgnored(parent)) || matchesOwnPatterns(path, false);
        },
    };
}


function parentOf(path) {
    const index = path.lastIndexOf('/');
    return index === 0 ? '/' : path.slice(0, index);
}

function isBelow(path, directory) {
    return directory === '/' || path.startsWith(`${ directory }/`);
}

function parseIgnoreFile(text) {
    const patterns = [];

    for (const rawLine of text.split('\n')) {
        const pattern = parseLine(rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine);
        if (pattern !== null) {
            patterns.push(pattern);
        }
    }

    return patterns;
}

function parseLine(rawLine) {
    let line = trimTrailingSpaces(rawLine);
    if (line === '' || line.startsWith('#')) {
        return null;
    }

    let isNegated = false;
    if (line.startsWith('!')) {
        isNegated = true;
        line = line.slice(1);
    }

    let isDirectoryOnly = false;
    if (line.endsWith('/') && !line.endsWith('\\/')) {
        isDirectoryOnly = true;
        line = line.slice(0, -1);
    }

    if (line === '') {
        return null;
    }

    // A slash anywhere but the end anchors the pattern to its directory.
    const isAnchored = line.includes('/');
    if (line.startsWith('/')) {
        line = line.slice(1);
    }

    const source = compileGlob(line);
    if (source === null) {
        return { isNegated, isDirectoryOnly, isAnchored, regex: NEVER_MATCHES };
    }

    return { isNegated, isDirectoryOnly, isAnchored, regex: new RegExp(`^${ source }$`, 'su') };
}


// Removes trailing spaces, keeping one escaped with a backslash.
function trimTrailingSpaces(line) {
    let end = line.length;

    while (end > 0 && line[end - 1] === ' ') {
        if (end >= 2 && line[end - 2] === '\\') {
            break;
        }
        end -= 1;
    }

    return line.slice(0, end);
}

// Characters that must be escaped outside a class in a `u` regex. Escaping
// anything else there is a syntax error.
const REGEX_SYNTAX = new Set([ '^', '$', '\\', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '/' ]);

// Returns regex source, or null for a pattern git never matches. Works on
// code points, so a character outside the BMP is one character.
function compileGlob(glob) {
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
