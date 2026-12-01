// The one list of version copies (D32, VER-1). kixx/plugin.json holds the
// version; every other entry is a copy that must equal it.
// tools/set-version.js writes them all, and test/versions.test.js checks them.
import fs from 'node:fs';
import path from 'node:path';


// MAJOR.MINOR.PATCH with an optional prerelease. Build metadata is refused:
// npm drops it, so the tag check would disagree with the published version.
const VERSION_PATTERN = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

// An exact JSR specifier in a doc. `jsr:@kixx/dev@<version>` and a bare
// `jsr:@kixx/dev` don't match.
const JSR_SPECIFIER_PATTERN = /jsr:@kixx\/dev@([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)/g;

const JSR_SPECIFIER_PREFIX = 'jsr:@kixx/dev@';

export const SOURCE_PATH = 'kixx/plugin.json';

// Docs that show the exact JSR specifier (A-DOCVER). A listed doc that
// doesn't exist is skipped.
export const DOC_PATHS = [
    'devkit/README.md',
    'usage-docs/README.md',
    'usage-docs/kixx-dev/new.md',
    'PUBLISHING.md',
    'create-kixx/README.md',
];


export function parseVersion(text) {
    const match = typeof text === 'string' ? VERSION_PATTERN.exec(text) : null;

    if (!match) {
        throw new Error(
            `${ JSON.stringify(text) } isn't a version: use MAJOR.MINOR.PATCH with an optional -prerelease, with no "v" prefix and no +build metadata`,
        );
    }

    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        prerelease: match[4] ? match[4].split('.') : [],
    };
}

// Lists every version copy in the repository. A JSON entry names its fields:
// `version` (top level) or a dependency name. A doc entry holds every exact
// JSR specifier in the file.
export function listVersionFiles(repositoryDirectory) {
    const entries = [
        { path: SOURCE_PATH, type: 'json', fields: [ 'version' ] },
        { path: 'devkit/package.json', type: 'json', fields: [ 'version' ] },
        { path: 'devkit/deno.json', type: 'json', fields: [ 'version' ] },
        { path: 'create-kixx/package.json', type: 'json', fields: [ 'version', 'dependencies.kixx-dev' ] },
    ];

    // The payload's rule: each directory directly under plugins/ that holds
    // a plugin.json.
    const pluginsDirectory = path.join(repositoryDirectory, 'plugins');
    const pluginNames = fs.existsSync(pluginsDirectory)
        ? fs.readdirSync(pluginsDirectory, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .filter((name) => fs.existsSync(path.join(pluginsDirectory, name, 'plugin.json')))
            .sort()
        : [];

    for (const name of pluginNames) {
        entries.push({ path: `plugins/${ name }/plugin.json`, type: 'json', fields: [ 'version' ] });
    }

    entries.push({ path: 'test-app/integration-probe/plugin.json', type: 'json', fields: [ 'version' ] });

    for (const docPath of DOC_PATHS) {
        if (fs.existsSync(path.join(repositoryDirectory, ...docPath.split('/')))) {
            entries.push({ path: docPath, type: 'doc' });
        }
    }

    return entries;
}

// Returns the source version and every copy that differs from it, as
// { path, field, found }. An empty list means every copy agrees.
export function checkVersions(repositoryDirectory) {
    const version = readSourceVersion(repositoryDirectory);
    const mismatches = [];

    for (const entry of listVersionFiles(repositoryDirectory)) {
        const text = readText(repositoryDirectory, entry.path);

        if (entry.type === 'doc') {
            for (const match of text.matchAll(JSR_SPECIFIER_PATTERN)) {
                if (match[1] !== version) {
                    mismatches.push({ path: entry.path, field: JSR_SPECIFIER_PREFIX, found: match[1] });
                }
            }
            continue;
        }

        const json = parseJson(entry.path, text);

        for (const field of entry.fields) {
            const found = readField(json, field);
            if (found !== version) {
                mismatches.push({ path: entry.path, field, found });
            }
        }
    }

    return { version, mismatches };
}

// Computes the new text of every copy, preserving formatting, and returns
// only the files whose text changes, as { path, text }. It throws, naming
// the file, before anything is written.
export function planVersionChange(repositoryDirectory, newVersion) {
    parseVersion(newVersion);

    const changes = [];

    for (const entry of listVersionFiles(repositoryDirectory)) {
        const before = readText(repositoryDirectory, entry.path);
        let after = before;

        if (entry.type === 'doc') {
            after = before.replace(JSR_SPECIFIER_PATTERN, `${ JSR_SPECIFIER_PREFIX }${ newVersion }`);
        } else {
            for (const field of entry.fields) {
                after = replaceField(entry.path, after, field, newVersion);
            }
        }

        if (after !== before) {
            changes.push({ path: entry.path, text: after });
        }
    }

    return changes;
}

// Writes every copy. Returns the paths it changed; an empty list means every
// copy already held the version.
export function setVersion(repositoryDirectory, newVersion) {
    const changes = planVersionChange(repositoryDirectory, newVersion);

    for (const { path: filePath, text } of changes) {
        fs.writeFileSync(path.join(repositoryDirectory, ...filePath.split('/')), text);
    }

    return changes.map((change) => change.path);
}


function readSourceVersion(repositoryDirectory) {
    const json = parseJson(SOURCE_PATH, readText(repositoryDirectory, SOURCE_PATH));
    return json.version;
}

function readText(repositoryDirectory, filePath) {
    return fs.readFileSync(path.join(repositoryDirectory, ...filePath.split('/')), 'utf8');
}

function parseJson(filePath, text) {
    try {
        return JSON.parse(text);
    } catch (cause) {
        throw new Error(`${ filePath } isn't valid JSON: ${ cause.message }`, { cause });
    }
}

// A field is `version` or `dependencies.<name>`.
function readField(json, field) {
    if (field === 'version') {
        return json.version;
    }

    const name = field.slice('dependencies.'.length);
    return json.dependencies ? json.dependencies[name] : undefined;
}

// Replaces exactly one textual `"<key>": "<old>"` so the rest of the file
// keeps its bytes, then parses the result to prove the field changed.
function replaceField(filePath, text, field, newVersion) {
    const oldValue = readField(parseJson(filePath, text), field);

    if (typeof oldValue !== 'string') {
        throw new Error(`${ filePath } has no string ${ field } to set`);
    }

    const key = field === 'version' ? 'version' : field.slice('dependencies.'.length);
    const pattern = new RegExp(`("${ escapeRegExp(key) }"\\s*:\\s*")${ escapeRegExp(oldValue) }"`, 'g');
    const count = Array.from(text.matchAll(pattern)).length;

    if (count !== 1) {
        throw new Error(`${ filePath } holds "${ key }": "${ oldValue }" ${ count } times; expected exactly once`);
    }

    const result = text.replace(pattern, (_match, prefix) => `${ prefix }${ newVersion }"`);

    if (readField(parseJson(filePath, result), field) !== newVersion) {
        throw new Error(`${ filePath }: setting ${ field } didn't change the parsed value`);
    }

    return result;
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
