/**
 * Edits JSONC text in place, keeping every comment and every other byte:
 * adds a member (`insertJsoncMember()`) or replaces one's value
 * (`replaceJsoncValue()`).
 *
 * This is a scanner, not a parser. It knows strings with escapes, `//` and
 * block comments, and punctuation, and nothing else of JSON's grammar. The
 * project's own `parseJsonc()` stays the authority on what a file says: a
 * caller parses the text before and after an edit and compares the two.
 * @module jsonc/edit-jsonc
 */

import { assert, assertArray, assertNonEmptyString, isString } from '../vendor/kixx-assert/mod.js';


// What an empty object's first member is indented by, past the object's own
// indentation.
const INDENT = '    ';


/**
 * Adds `"<key>": <valueText>` as the last member of the object at a path.
 *
 * The new member takes the indentation of the object's other members, and
 * `valueText`'s lines after the first are indented to match. The member
 * before it gets a comma when it has none, directly after its value, so a
 * comment that follows it stays on its line. Nothing else changes.
 * @param {string} text - JSONC text whose top-level value is an object
 * @param {Object} edit
 * @param {string[]} edit.path - Keys from the top-level object down to the object to add to; empty for the top-level object
 * @param {string} edit.key - The new member's key
 * @param {string} edit.valueText - The new member's value, as JSONC text
 * @returns {string} The new text
 * @throws {Error} With a `reason`: `path-missing` when the path names no member, `not-an-object` when it names something else, `key-exists` when the object has the key, or `malformed` when the scanner can't follow the text
 */
export function insertJsoncMember(text, edit) {
    const { path, key, valueText } = edit ?? {};

    assert(isString(text), 'insertJsoncMember() requires text');
    assertArray(path, 'insertJsoncMember() requires a path');
    assert(isString(key), 'insertJsoncMember() requires a key');
    assertNonEmptyString(valueText, 'insertJsoncMember() requires valueText');

    const object = findObject(text, path);

    if (object.members.some((member) => member.key === key)) {
        throw createEditError('key-exists', `The object at ${ describePath(path) } already has the key "${ key }"`);
    }

    const lineEnding = text.includes('\r\n') ? '\r\n' : '\n';
    const indentUnit = /^\t/m.test(text) ? '\t' : INDENT;
    const objectIndent = readLineIndent(text, object.openIndex);

    const renderMember = (indent) => {
        return `${ JSON.stringify(key) }: ${ valueText.split(/\r?\n/).join(lineEnding + indent) }`;
    };

    if (object.members.length === 0) {
        return insertIntoEmptyObject(text, object, {
            lineEnding,
            objectIndent,
            memberIndent: objectIndent + indentUnit,
            renderMember,
        });
    }

    const last = object.members.at(-1);

    // The comma goes directly after the value, before any comment on its line.
    const comma = last.commaIndex === -1 ? ',' : '';
    const anchor = last.commaIndex === -1 ? last.valueEnd : last.commaIndex + 1;
    const lineEnd = findLineEnd(text, anchor, object.closeIndex);

    // The closing brace is on the last member's line: stay on that line.
    if (lineEnd === -1) {
        const member = renderMember(readLineIndent(text, anchor));

        return `${ text.slice(0, last.valueEnd) }${ comma }${ text.slice(last.valueEnd, anchor) } ${ member }${ text.slice(anchor) }`;
    }

    const memberIndent = findMemberIndent(text, object) ?? objectIndent + indentUnit;

    return text.slice(0, last.valueEnd)
        + comma
        + text.slice(last.valueEnd, lineEnd)
        + lineEnding + memberIndent + renderMember(memberIndent)
        + text.slice(lineEnd);
}

/**
 * Replaces the value of an existing member, and nothing else: the key, the
 * comma, and every comment around the value stay as they are. `valueText`'s
 * lines after the first are indented to match the member's line.
 * @param {string} text - JSONC text whose top-level value is an object
 * @param {Object} edit
 * @param {string[]} edit.path - Keys from the top-level object down to the member, the member's own key last
 * @param {string} edit.valueText - The new value, as JSONC text
 * @returns {string} The new text
 * @throws {Error} With a `reason`: `path-missing` when the path or the member is absent, `not-an-object` when a key before the last names something else, or `malformed` when the scanner can't follow the text
 */
export function replaceJsoncValue(text, edit) {
    const { path, valueText } = edit ?? {};

    assert(isString(text), 'replaceJsoncValue() requires text');
    assertArray(path, 'replaceJsoncValue() requires a path');
    assert(path.length > 0, 'replaceJsoncValue() requires a path to a member');
    assertNonEmptyString(valueText, 'replaceJsoncValue() requires valueText');

    const object = findObject(text, path.slice(0, -1));
    const member = object.members.find(({ key }) => key === path.at(-1));

    if (!member) {
        throw createEditError('path-missing', `There is no member at ${ describePath(path) }`);
    }

    const lineEnding = text.includes('\r\n') ? '\r\n' : '\n';
    const indent = readLineIndent(text, member.keyStart);
    const value = valueText.split(/\r?\n/).join(lineEnding + indent);

    return text.slice(0, member.valueStart) + value + text.slice(member.valueEnd);
}

function insertIntoEmptyObject(text, object, layout) {
    const { lineEnding, objectIndent, memberIndent, renderMember } = layout;
    const { openIndex, closeIndex } = object;
    const lineEnd = findLineEnd(text, openIndex + 1, closeIndex);

    // The braces are on different lines: the member gets the line after the
    // opening brace, and what follows it stays where it is.
    if (lineEnd !== -1) {
        return text.slice(0, lineEnd) + lineEnding + memberIndent + renderMember(memberIndent) + text.slice(lineEnd);
    }

    // "{}" opens up into three lines.
    let spaceStart = closeIndex;

    while (isSpaceOrTab(text[spaceStart - 1])) {
        spaceStart -= 1;
    }

    return text.slice(0, spaceStart)
        + lineEnding + memberIndent + renderMember(memberIndent)
        + lineEnding + objectIndent
        + text.slice(closeIndex);
}

// Walks from the top-level object down the path, and returns the members
// of the object it ends at.
function findObject(text, path) {
    let openIndex = skipTrivia(text, 0);

    if (text[openIndex] !== '{') {
        throw createEditError('not-an-object', 'The top-level value is not an object');
    }

    for (const [ depth, segment ] of path.entries()) {
        const here = path.slice(0, depth + 1);
        const member = scanObject(text, openIndex).members.find(({ key }) => key === segment);

        if (!member) {
            throw createEditError('path-missing', `There is no member at ${ describePath(here) }`);
        }

        if (text[member.valueStart] !== '{') {
            throw createEditError('not-an-object', `The value at ${ describePath(here) } is not an object`);
        }

        openIndex = member.valueStart;
    }

    return scanObject(text, openIndex);
}

// Reads the members of the object whose opening brace is at openIndex,
// stepping over each value without looking inside it.
function scanObject(text, openIndex) {
    const members = [];
    let index = skipTrivia(text, openIndex + 1);

    while (text[index] !== '}') {
        if (text[index] !== '"') {
            throw createMalformedError(text, index, 'expected a key or a closing brace');
        }

        const keyStart = index;
        const keyEnd = skipString(text, keyStart);
        const colonIndex = skipTrivia(text, keyEnd);

        if (text[colonIndex] !== ':') {
            throw createMalformedError(text, colonIndex, 'expected a colon after a key');
        }

        const valueStart = skipTrivia(text, colonIndex + 1);
        const valueEnd = skipValue(text, valueStart);
        const nextIndex = skipTrivia(text, valueEnd);

        const member = {
            key: decodeString(text, keyStart, keyEnd),
            keyStart,
            valueStart,
            valueEnd,
            commaIndex: -1,
        };

        members.push(member);

        if (text[nextIndex] === ',') {
            member.commaIndex = nextIndex;
            index = skipTrivia(text, nextIndex + 1);
        } else if (text[nextIndex] === '}') {
            index = nextIndex;
        } else {
            throw createMalformedError(text, nextIndex, 'expected a comma or a closing brace after a value');
        }
    }

    return { openIndex, closeIndex: index, members };
}

// Returns the index just past the value that starts at index.
function skipValue(text, index) {
    const char = text[index];

    if (char === '"') {
        return skipString(text, index);
    }

    if (char === '{' || char === '[') {
        return skipContainer(text, index);
    }

    // A number, true, false, or null: everything up to what ends a value.
    let end = index;

    while (end < text.length && !/[\s,}\]/]/.test(text[end])) {
        end += 1;
    }

    if (end === index) {
        throw createMalformedError(text, index, 'expected a value');
    }

    return end;
}

// Returns the index just past the bracket that closes the one at index.
// Brackets are counted, not matched by kind: the parser checks that.
function skipContainer(text, index) {
    let depth = 0;
    let i = index;

    while (i < text.length) {
        const char = text[i];

        if (char === '"') {
            i = skipString(text, i);
        } else if (char === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
            i = skipComment(text, i);
        } else {
            if (char === '{' || char === '[') {
                depth += 1;
            } else if (char === '}' || char === ']') {
                depth -= 1;
            }

            i += 1;

            if (depth === 0) {
                return i;
            }
        }
    }

    throw createMalformedError(text, index, 'this bracket is never closed');
}

// Returns the index just past the string's closing quote.
function skipString(text, index) {
    let i = index + 1;

    while (i < text.length) {
        if (text[i] === '\\') {
            i += 2;
        } else if (text[i] === '"') {
            return i + 1;
        } else {
            i += 1;
        }
    }

    throw createMalformedError(text, index, 'this string is never closed');
}

// Returns the index just past the comment that starts at index. A line
// comment ends before its line break.
function skipComment(text, index) {
    if (text[index + 1] === '/') {
        let i = index;

        while (i < text.length && text[i] !== '\n' && text[i] !== '\r') {
            i += 1;
        }

        return i;
    }

    const end = text.indexOf('*/', index + 2);

    if (end === -1) {
        throw createMalformedError(text, index, 'this comment is never closed');
    }

    return end + 2;
}

// Returns the index of the next character that is neither whitespace nor
// part of a comment.
function skipTrivia(text, index) {
    let i = index;

    while (i < text.length) {
        if (/\s/.test(text[i])) {
            i += 1;
        } else if (text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
            i = skipComment(text, i);
        } else {
            return i;
        }
    }

    throw createMalformedError(text, text.length, 'the text ends too soon');
}

// Returns the index of the first line break after index, stepping over
// comments, or -1 when limit comes first. Only spaces, tabs, comments, and
// line breaks lie between the two.
function findLineEnd(text, index, limit) {
    let i = index;

    while (i < limit) {
        if (text[i] === '\n' || text[i] === '\r') {
            return i;
        }

        i = text[i] === '/' ? skipComment(text, i) : i + 1;
    }

    return -1;
}

// The indentation of the last member that starts its own line.
function findMemberIndent(text, object) {
    for (const member of object.members.toReversed()) {
        const indent = readLineIndent(text, member.keyStart);

        if (findLineStart(text, member.keyStart) + indent.length === member.keyStart) {
            return indent;
        }
    }

    return null;
}

function readLineIndent(text, index) {
    const start = findLineStart(text, index);
    let end = start;

    while (isSpaceOrTab(text[end])) {
        end += 1;
    }

    return text.slice(start, end);
}

function findLineStart(text, index) {
    return Math.max(text.lastIndexOf('\n', index - 1), text.lastIndexOf('\r', index - 1)) + 1;
}

function isSpaceOrTab(char) {
    return char === ' ' || char === '\t';
}

function decodeString(text, start, end) {
    try {
        return JSON.parse(text.slice(start, end));
    } catch {
        throw createMalformedError(text, start, 'this key is not a JSON string');
    }
}

function describePath(path) {
    return path.length === 0 ? 'the top level' : `"${ path.join('.') }"`;
}

function createMalformedError(text, index, problem) {
    const line = text.slice(0, index).split('\n').length;

    return createEditError('malformed', `Unable to follow the JSONC text at line ${ line }: ${ problem }`);
}

function createEditError(reason, message) {
    const error = new Error(message);

    error.reason = reason;

    return error;
}
