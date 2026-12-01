import fsp from 'node:fs/promises';
import path from 'node:path';


// The manifests that hold the Kixx version (OP1), besides one per plugin.
// Core's comes first: it is the source of truth.
const FIXED_MANIFESTS = [
    { path: 'kixx/plugin.json', fields: [ 'version' ] },
    { path: 'devkit/package.json', fields: [ 'version' ] },
    { path: 'devkit/deno.json', fields: [ 'version' ] },
    { path: 'create-kixx/package.json', fields: [ 'version', 'dependencies.kixx-dev' ] },
];

export const SOURCE_MANIFEST = FIXED_MANIFESTS[0].path;


/**
 * Resolves to every manifest holding the Kixx version, in a stable order, as
 * { path, fields }: path is repository-relative POSIX, and each field is a
 * dot-separated key path to a string (a key holds no dot).
 */
export async function listVersionManifests(repositoryDirectory) {
    const manifests = FIXED_MANIFESTS.map(({ path: filepath, fields }) => ({ path: filepath, fields: [ ...fields ] }));

    let entries = [];

    try {
        entries = await fsp.readdir(path.join(repositoryDirectory, 'plugins'), { withFileTypes: true });
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }

    const pluginNames = entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();

    for (const name of pluginNames) {
        const relativePath = `plugins/${ name }/plugin.json`;

        if (await isFile(path.join(repositoryDirectory, 'plugins', name, 'plugin.json'))) {
            manifests.push({ path: relativePath, fields: [ 'version' ] });
        }
    }

    return manifests;
}

/**
 * Resolves to [{ path, field, value }] for every field of every manifest.
 * A field that is missing or not a string has value undefined.
 */
export async function readVersionFields(repositoryDirectory, manifests) {
    const values = [];

    for (const manifest of manifests) {
        const text = await fsp.readFile(path.join(repositoryDirectory, ...manifest.path.split('/')), 'utf8');
        const document = JSON.parse(text);

        for (const field of manifest.fields) {
            const value = getField(document, field);
            values.push({ path: manifest.path, field, value: typeof value === 'string' ? value : undefined });
        }
    }

    return values;
}

export function getField(document, field) {
    let value = document;

    for (const key of field.split('.')) {
        if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) {
            return undefined;
        }
        value = value[key];
    }

    return value;
}

async function isFile(filepath) {
    try {
        return (await fsp.stat(filepath)).isFile();
    } catch (error) {
        if (error.code === 'ENOENT') {
            return false;
        }
        throw error;
    }
}
