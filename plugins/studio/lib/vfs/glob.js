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
 *
 * A compiled glob is a small nondeterministic automaton, not a regex. Its
 * matcher walks the path's code points once, keeping the set of pattern
 * states it could be in, so it never backtracks: a test takes time bounded
 * by pattern length times path length, however many wildcards the pattern
 * has. (A regex for `*a*a*a…*b` backtracks exponentially on a long name.)
 * @module vfs/glob
 */

/**
 * @typedef {Object} GlobMatcher
 * @property {function(string): boolean} test - `test(path)`: whether the
 *   whole path matches. Give it a path relative to the directory the pattern
 *   is rooted at.
 */

const SLASH = 0x2F;

// Edge kinds. Each edge consumes one code point.
const ANY = 0;
const NOT_SLASH = 1;
const LITERAL = 2;
const CLASS = 3;

/**
 * Compiles a glob to a matcher anchored at both ends of the path.
 * @param {string} glob
 * @returns {GlobMatcher|null} The matcher, or `null` for a pattern git never
 *   matches (an unterminated `[` or a trailing lone `\`)
 */
export function compileGlob(glob) {
    const chars = Array.from(glob);
    const automaton = createAutomaton();
    let i = 0;

    if (chars[0] === '*' && chars[1] === '*' && chars[2] === '/') {
        automaton.addDirectories();
        i = 3;
    }

    while (i < chars.length) {
        const char = chars[i];

        if (char === '\\') {
            if (i + 1 >= chars.length) {
                return null;
            }
            automaton.addEdge({ kind: LITERAL, codePoint: chars[i + 1].codePointAt(0) });
            i += 2;
        } else if (char === '*') {
            const runEnd = skipStars(chars, i);
            const isDoubleStar = runEnd - i >= 2;
            const isAfterSlash = i === 0 || chars[i - 1] === '/';

            if (isDoubleStar && isAfterSlash && runEnd === chars.length) {
                // A trailing `**` after a slash (or the whole pattern):
                // everything inside, at any depth, but at least one
                // character.
                automaton.addEdge({ kind: ANY });
                automaton.addLoop(ANY);
            } else if (isDoubleStar && isAfterSlash && chars[runEnd] === '/') {
                // `**` between slashes: zero or more directories.
                automaton.addDirectories();
                i = runEnd + 1;
                continue;
            } else {
                automaton.addLoop(NOT_SLASH);
            }
            i = runEnd;
        } else if (char === '?') {
            automaton.addEdge({ kind: NOT_SLASH });
            i += 1;
        } else if (char === '[') {
            const parsed = parseClass(chars, i);
            if (parsed === null) {
                return null;
            }
            automaton.addEdge({ kind: CLASS, ranges: parsed.ranges, isNegated: parsed.isNegated });
            i = parsed.end;
        } else {
            automaton.addEdge({ kind: LITERAL, codePoint: char.codePointAt(0) });
            i += 1;
        }
    }

    return automaton.toMatcher();
}

// Builds the automaton one construct at a time. States are numbered from 0
// (the start); `current` is the state the next construct starts from, and
// the last one is the only accepting state. Every loop gets a fresh state,
// so a state's empty moves are never retaken after it consumes a character.
function createAutomaton() {
    const states = [ newState() ];
    let current = 0;

    function addState() {
        states.push(newState());
        return states.length - 1;
    }

    return {
        // One code point matching `edge`.
        addEdge(edge) {
            const next = addState();
            states[current].edges.push({ ...edge, to: next });
            current = next;
        },

        // Any run, possibly empty, of code points of one kind.
        addLoop(kind) {
            const loop = addState();
            states[current].empty.push(loop);
            states[loop].edges.push({ kind, to: loop });
            current = loop;
        },

        // Nothing, or any run of code points ending in `/`: zero or more
        // whole directories.
        addDirectories() {
            const loop = addState();
            const next = addState();
            states[current].empty.push(loop, next);
            states[loop].edges.push({ kind: ANY, to: loop }, { kind: LITERAL, codePoint: SLASH, to: next });
            current = next;
        },

        toMatcher() {
            return createMatcher(states, current);
        },
    };
}

function newState() {
    return { edges: [], empty: [] };
}

function createMatcher(states, accepting) {
    return Object.freeze({
        test(path) {
            let active = closeOver(states, [ 0 ]);

            for (const char of path) {
                const codePoint = char.codePointAt(0);
                const next = [];

                for (const state of active) {
                    for (const edge of states[state].edges) {
                        if (matchesEdge(edge, codePoint)) {
                            next.push(edge.to);
                        }
                    }
                }

                if (next.length === 0) {
                    return false;
                }
                active = closeOver(states, next);
            }

            return active.includes(accepting);
        },
    });
}

// The states reachable from `start` by empty moves, each listed once.
function closeOver(states, start) {
    const seen = new Uint8Array(states.length);
    const result = [];
    const stack = start.slice();

    while (stack.length > 0) {
        const state = stack.pop();
        if (seen[state] === 1) {
            continue;
        }
        seen[state] = 1;
        result.push(state);
        stack.push(...states[state].empty);
    }

    return result;
}

function matchesEdge(edge, codePoint) {
    switch (edge.kind) {
        case ANY:
            return true;
        case NOT_SLASH:
            return codePoint !== SLASH;
        case LITERAL:
            return codePoint === edge.codePoint;
        default:
            // A bracket expression never matches `/` in a path.
            return codePoint !== SLASH && isInRanges(edge.ranges, codePoint) !== edge.isNegated;
    }
}

function isInRanges(ranges, codePoint) {
    return ranges.some(([ low, high ]) => codePoint >= low && codePoint <= high);
}

function skipStars(chars, start) {
    let end = start;
    while (chars[end] === '*') {
        end += 1;
    }
    return end;
}

// Parses `[...]` starting at `start` (the `[`) into code point ranges.
// Returns null when the class is not terminated.
function parseClass(chars, start) {
    let i = start + 1;
    let isNegated = false;

    if (chars[i] === '!' || chars[i] === '^') {
        isNegated = true;
        i += 1;
    }

    const ranges = [];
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
                ranges.push([ low.codePointAt(0), high.codePointAt(0) ]);
            }
        } else {
            ranges.push([ low.codePointAt(0), low.codePointAt(0) ]);
        }
    }

    if (i >= chars.length) {
        return null;
    }

    return { ranges, isNegated, end: i + 1 };
}
