import fsp from 'node:fs/promises';
import path from 'node:path';

import { assertSemanticVersion, parseSemanticVersion } from './semantic-version.js';
import { getField, listVersionManifests, SOURCE_MANIFEST } from './version-manifests.js';


/**
 * Sets the Kixx version in every manifest that holds it (OP1). Every edit is
 * computed and checked before any file is written, so a refusal (a thrown
 * Error) leaves the repository unchanged. Only a failed write can leave it
 * half done: that Error's `written` lists the manifests already rewritten.
 *
 * Resolves to { oldVersion, newVersion, changes, coreVersionChanged }, where
 * changes lists { path, field, from } for each field rewritten, and
 * coreVersionChanged says whether MAJOR.MINOR.PATCH changed.
 */
export async function setVersion({ repositoryDirectory, version }) {
    assertSemanticVersion(version);

    const manifests = await listVersionManifests(repositoryDirectory);
    const edits = [];

    for (const manifest of manifests) {
        const filepath = path.join(repositoryDirectory, ...manifest.path.split('/'));
        const text = await fsp.readFile(filepath, 'utf8');
        const { text: newText, changes } = replaceStringFields({ text, fields: manifest.fields, value: version, name: manifest.path });

        edits.push({ filepath, manifest, text, newText, changes });
    }

    // listVersionManifests() lists core's manifest, the source, first.
    const oldVersion = edits.find((edit) => edit.manifest.path === SOURCE_MANIFEST).changes[0].from;
    const changes = [];
    const written = [];

    for (const edit of edits) {
        if (edit.newText !== edit.text) {
            try {
                await fsp.writeFile(edit.filepath, edit.newText);
            } catch (cause) {
                const error = new Error(`can't write ${ edit.manifest.path }: ${ cause.message }`, { cause });
                error.written = written;
                throw error;
            }
            written.push(edit.manifest.path);
        }

        for (const change of edit.changes) {
            if (change.from !== version) {
                changes.push({ path: edit.manifest.path, field: change.field, from: change.from });
            }
        }
    }

    return {
        oldVersion,
        newVersion: version,
        changes,
        coreVersionChanged: coreOf(oldVersion) !== parseSemanticVersion(version).core,
    };
}

/**
 * Replaces the string value of each field (a dot-separated key path) in a
 * JSON text, changing no other byte. Throws when a field is missing, isn't a
 * string, appears more than once, or the result parses to anything but the
 * old document with those fields changed.
 */
export function replaceStringFields({ text, fields, value, name = 'the manifest' }) {
    const before = JSON.parse(text);
    const located = locateStringValues(text);
    const spans = [];
    const changes = [];

    for (const field of fields) {
        const matches = located.filter((entry) => entry.path.join('.') === field);

        if (matches.length === 0) {
            throw new Error(`${ name } has no string "${ field }"`);
        }
        if (matches.length > 1) {
            throw new Error(`${ name } has more than one "${ field }"`);
        }

        const [ match ] = matches;
        const from = text.slice(match.start, match.end);

        if (JSON.parse(`"${ from }"`) !== getField(before, field)) {
            throw new Error(`${ name } "${ field }" can't be edited in place`);
        }

        spans.push(match);
        changes.push({ field, from });
    }

    spans.sort((a, b) => b.start - a.start);

    let newText = text;

    for (const span of spans) {
        newText = newText.slice(0, span.start) + value + newText.slice(span.end);
    }

    // The edit must change those fields and nothing else.
    const expected = JSON.parse(text);

    for (const field of fields) {
        setField(expected, field, value);
    }

    if (JSON.stringify(JSON.parse(newText)) !== JSON.stringify(expected)) {
        throw new Error(`editing ${ name } would change more than its version fields`);
    }

    return { text: newText, changes };
}

/**
 * Lists every string value in a JSON text with its key path (array items by
 * index) and the span of its characters between the quotes.
 */
function locateStringValues(text) {
    const values = [];
    const stack = [];
    let i = 0;

    while (i < text.length) {
        const character = text[i];
        const frame = stack[stack.length - 1];

        if (character === '"') {
            const end = findStringEnd(text, i);

            if (frame?.type === 'object' && frame.expectKey) {
                frame.key = JSON.parse(text.slice(i, end + 1));
            } else {
                values.push({ path: currentPath(stack), start: i + 1, end });
            }
            i = end + 1;
        } else if (character === '{') {
            stack.push({ type: 'object', expectKey: true, key: null });
            i += 1;
        } else if (character === '[') {
            stack.push({ type: 'array', index: 0 });
            i += 1;
        } else if (character === '}' || character === ']') {
            stack.pop();
            i += 1;
        } else if (character === ':') {
            frame.expectKey = false;
            i += 1;
        } else if (character === ',') {
            if (frame.type === 'object') {
                frame.expectKey = true;
            } else {
                frame.index += 1;
            }
            i += 1;
        } else {
            i += 1;
        }
    }

    return values;
}

function findStringEnd(text, start) {
    let i = start + 1;

    while (i < text.length) {
        if (text[i] === '\\') {
            i += 2;
        } else if (text[i] === '"') {
            return i;
        } else {
            i += 1;
        }
    }

    throw new Error('unterminated string');
}

function currentPath(stack) {
    return stack.map((frame) => (frame.type === 'object' ? frame.key : String(frame.index)));
}

function setField(document, field, value) {
    const keys = field.split('.');
    let target = document;

    for (const key of keys.slice(0, -1)) {
        target = target[key];
    }
    target[keys[keys.length - 1]] = value;
}

function coreOf(version) {
    const dash = version.indexOf('-');
    return dash === -1 ? version : version.slice(0, dash);
}
