/**
 * Commit object parsing and serialization.
 * @module git/object/commit
 */

import { GitError } from '../errors.js';
import { decodeUtf8, encodeUtf8 } from '../bytes/bytes.js';


const HEX_OID_PATTERN = /^[0-9a-f]{40}$/;
const IDENTITY_PATTERN = /^(.*?) ?<([^<>]*)> (\d+) ([+-]\d{4})$/;


/**
 * @typedef {Object} Identity
 * @property {string} name
 * @property {string} email
 * @property {number} timestamp - Seconds since the Unix epoch
 * @property {string} timezone - Raw offset string such as `+0530` or `-0000`,
 *   kept as stored so `-0000` survives
 */

/**
 * @typedef {Object} Commit
 * @property {string} tree - Root tree oid
 * @property {string[]} parents - Parent oids in order
 * @property {Identity} author
 * @property {Identity} committer
 * @property {string} message - Everything after the blank line, verbatim
 */

/**
 * Parses a commit object's content. Headers other than `tree`, `parent`,
 * `author` and `committer` (such as `gpgsig`, `mergetag` and `encoding`) are
 * skipped, so the result cannot be re-serialized to the same bytes; the core
 * only reads `tree` and `parents` from existing commits.
 * @param {Uint8Array} data - Commit content (without the object header)
 * @returns {Commit}
 * @throws {GitError} `ParseError` (`reason: 'invalid-commit'`) for a missing
 *   or malformed `tree`, `parent`, `author` or `committer` header
 */
export function parseCommit(data) {
    const text = decodeUtf8(data);

    const blankLineIndex = text.indexOf('\n\n');
    const headerText = blankLineIndex === -1 ? text : text.slice(0, blankLineIndex);
    const message = blankLineIndex === -1 ? '' : text.slice(blankLineIndex + 2);

    let tree = null;
    let author = null;
    let committer = null;
    const parents = [];

    for (const line of headerText.split('\n')) {
        // Continuation lines of multi-line headers such as gpgsig.
        if (line.startsWith(' ')) {
            continue;
        }

        const spaceIndex = line.indexOf(' ');
        const key = spaceIndex === -1 ? line : line.slice(0, spaceIndex);
        const value = spaceIndex === -1 ? '' : line.slice(spaceIndex + 1);

        if (key === 'tree') {
            tree = parseOid(value, 'tree');
        } else if (key === 'parent') {
            parents.push(parseOid(value, 'parent'));
        } else if (key === 'author') {
            author = parseIdentity(value, 'author');
        } else if (key === 'committer') {
            committer = parseIdentity(value, 'committer');
        }
    }

    if (!tree || !author || !committer) {
        throw invalidCommit('Commit is missing a tree, author or committer header');
    }

    return { tree, parents, author, committer, message };
}

/**
 * Serializes a new commit built from parts: `tree`, one `parent` line per
 * parent, `author`, `committer`, a blank line, then the message verbatim
 * (no newline is added).
 * @param {Commit} commit - Identities and oids must already be valid
 * @returns {Uint8Array}
 */
export function serializeCommit(commit) {
    const { tree, parents = [], author, committer, message } = commit;

    let text = `tree ${ tree }\n`;
    for (const parent of parents) {
        text += `parent ${ parent }\n`;
    }
    text += `author ${ formatIdentity(author) }\n`;
    text += `committer ${ formatIdentity(committer) }\n`;
    text += `\n${ message }`;

    return encodeUtf8(text);
}

/**
 * Formats a UTC offset in minutes as git's `+hhmm` / `-hhmm`.
 * @param {number} offsetMinutes - Minutes east of UTC (for example 330 for +0530)
 * @returns {string}
 */
export function formatTimezone(offsetMinutes) {
    const sign = offsetMinutes < 0 ? '-' : '+';
    const absolute = Math.abs(offsetMinutes);
    const hours = String(Math.floor(absolute / 60)).padStart(2, '0');
    const minutes = String(absolute % 60).padStart(2, '0');

    return `${ sign }${ hours }${ minutes }`;
}


function formatIdentity(identity) {
    const { name, email, timestamp, timezone } = identity;
    return `${ name } <${ email }> ${ timestamp } ${ timezone }`;
}

function parseOid(value, header) {
    if (!HEX_OID_PATTERN.test(value)) {
        throw invalidCommit(`Commit has a malformed ${ header } oid`);
    }
    return value;
}

function parseIdentity(value, header) {
    const match = IDENTITY_PATTERN.exec(value);
    if (!match) {
        throw invalidCommit(`Commit has a malformed ${ header } header`);
    }

    return {
        name: match[1],
        email: match[2],
        timestamp: Number.parseInt(match[3], 10),
        timezone: match[4],
    };
}

function invalidCommit(message) {
    return new GitError('ParseError', message, { data: { reason: 'invalid-commit' } });
}
