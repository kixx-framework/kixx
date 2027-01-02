import path from 'node:path';

import { isObjectNotNull } from '../../lib/vendor/kixx-assert/mod.js';
import { parseJsonc } from './fake-parsers.js';

/**
 * The files the stand-in generator writes, in its order.
 * @type {ReadonlyArray<string>}
 */
export const FAKE_GENERATED_FILE_NAMES = Object.freeze([
    'node-registry.generated.js',
    'routes.generated.js',
    'example.env.secrets',
]);

// The manifest keys the stand-in validator knows. Any other is a problem,
// as it is to core's.
const MANIFEST_KEYS = Object.freeze([
    'name',
    'version',
    'description',
    'dependencies',
    'config',
    'cloudflare',
    'secrets',
    'migrations',
    'permissions',
    'adminPanel',
]);

const CORE_MANIFEST_FILE = 'kixx/plugin.json';

/**
 * Stands in for the tooling bag a `requiresTooling` command is given, for
 * a project in a memory file system: `readInstallation()`,
 * `renderProjectFiles()`, `writeProjectFiles()`, and `parseJsonc()` under
 * `tooling`, and `createProjectFileSystem()`.
 *
 * Like core's, its functions reach the project only through the file
 * access they are handed, so a test sees what an overlay over that access
 * shows them. It is not core's validator or generator: it reads only the
 * manifest keys these tests write, and `test/conformance/` runs the same
 * code with core's. Its errors carry the names and the shape of core's.
 *
 * @param {Object} fileSystem - A memory file system, or a wrapper of one
 * @param {Object} [options]
 * @param {string[]} [options.events] - Receives `read installation`, `render`, and `generate`, one for each call
 * @returns {{ tooling: Object, createProjectFileSystem: function(string): Object }}
 */
export default function createFakeInstallationTooling(fileSystem, options) {
    const events = options?.events ?? [];

    const readInstallation = async ({ fileSystem: projectFileSystem }) => {
        events.push('read installation');

        const core = await readManifest(projectFileSystem, CORE_MANIFEST_FILE);

        if (core === undefined) {
            throw createProjectError('OperationalError', `Missing core manifest: ${ CORE_MANIFEST_FILE }`);
        }

        const plugins = [];

        for (const directoryName of await projectFileSystem.listDirectories('plugins')) {
            const file = `plugins/${ directoryName }/plugin.json`;
            const manifest = await readManifest(projectFileSystem, file);

            // A directory with no manifest is not a plugin.
            if (manifest !== undefined) {
                plugins.push(validateManifest(manifest, { file, directoryName }));
            }
        }

        return resolveInstallation(core, plugins);
    };

    const renderProjectFiles = async (args) => {
        events.push('render');
        return renderFiles(await readInstallation(args));
    };

    return {
        createProjectFileSystem(projectDirectory) {
            return createProjectFileSystem(fileSystem, projectDirectory);
        },
        tooling: {
            parseJsonc,
            readInstallation,
            renderProjectFiles,
            async writeProjectFiles(args) {
                events.push('generate');

                const files = renderFiles(await readInstallation(args));

                for (const [ fileName, text ] of files) {
                    await args.fileSystem.writeTextFile(fileName, text);
                }

                return [ ...files.keys() ];
            },
        },
    };
}

// The three methods of core's project file access, over the memory file
// system.
function createProjectFileSystem(fileSystem, projectDirectory) {
    const resolve = (relativePath) => path.posix.join(projectDirectory, relativePath);

    return {
        async readTextFile(relativePath) {
            try {
                return await fileSystem.readFile(resolve(relativePath));
            } catch (cause) {
                if (cause.code === 'ENOENT') {
                    return null;
                }

                throw cause;
            }
        },

        async listDirectories(relativePath) {
            let entries;

            try {
                entries = await fileSystem.readDirectory(resolve(relativePath));
            } catch (cause) {
                if (cause.code === 'ENOENT') {
                    return [];
                }

                throw cause;
            }

            return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
        },

        async writeTextFile(relativePath, text) {
            await fileSystem.writeFile(resolve(relativePath), text);
        },
    };
}

async function readManifest(projectFileSystem, file) {
    const text = await projectFileSystem.readTextFile(file);

    if (text === null) {
        return undefined;
    }

    try {
        return JSON.parse(text);
    } catch (cause) {
        throw createProjectError('OperationalError', `Invalid JSON in ${ file }: ${ cause.message }`);
    }
}

function validateManifest(manifest, { file, directoryName }) {
    const problems = [];

    for (const key of Object.keys(manifest)) {
        if (!MANIFEST_KEYS.includes(key)) {
            problems.push({ source: key, message: `"${ key }" is not a manifest key` });
        }
    }

    if (manifest.name !== directoryName) {
        problems.push({ source: 'name', message: `name must be "${ directoryName }"` });
    }

    if (problems.length > 0) {
        throw createValidationError(
            `Invalid plugin manifest ${ file }: ${ problems.map(({ message }) => message).join('; ') }`,
            problems,
        );
    }

    return manifest;
}

// Core first, then each plugin after the plugins it depends on, by name
// otherwise: the order core's resolver gives.
function resolveInstallation(core, plugins) {
    const names = plugins.map(({ name }) => name);
    const problems = [];

    for (const { name, dependencies = [] } of plugins) {
        for (const dependency of dependencies) {
            if (!names.includes(dependency)) {
                problems.push(`plugin "${ name }" depends on "${ dependency }", which is not installed`);
            }
        }
    }

    if (problems.length > 0) {
        throw createValidationError(
            `Invalid plugin installation: ${ problems.join('; ') }`,
            problems.map((message) => ({ message, source: '' })),
        );
    }

    const ordered = [];
    let remaining = plugins.slice().sort((a, b) => (a.name < b.name ? -1 : 1));

    while (remaining.length > 0) {
        const next = remaining.find(({ dependencies = [] }) => {
            return dependencies.every((dependency) => ordered.some(({ name }) => name === dependency));
        }) ?? remaining[0];

        ordered.push(next);
        remaining = remaining.filter((plugin) => plugin !== next);
    }

    const entries = [ core, ...ordered ].map((manifest) => ({ name: manifest.name, manifest }));
    const collect = (read) => entries.flatMap(({ name, manifest }) => (read(manifest) ?? []).map((item) => ({ owner: name, ...item })));

    return {
        entries,
        targets: {
            node: { configDefaults: mergeConfigDefaults(entries, 'node') },
            cloudflare: { configDefaults: mergeConfigDefaults(entries, 'cloudflare') },
        },
        kvNamespaces: collect((manifest) => manifest.cloudflare?.kvNamespaces),
        d1Databases: collect((manifest) => manifest.cloudflare?.d1Databases),
        r2Buckets: collect((manifest) => {
            return manifest.cloudflare?.r2Buckets?.map(({ configMap, shared = [] }) => ({ configMap, shared }));
        }),
        durableObjects: collect((manifest) => manifest.cloudflare?.durableObjects),
        secrets: collect((manifest) => manifest.secrets),
        migrations: collect((manifest) => manifest.migrations).sort((a, b) => (a.id < b.id ? -1 : 1)),
    };
}

// Every manifest's config defaults for a target, with `all` under the
// target's own, as core's resolver merges them.
function mergeConfigDefaults(entries, target) {
    const configDefaults = {};

    for (const { manifest } of entries) {
        mergeInto(configDefaults, manifest.config?.defaults?.all ?? {});
        mergeInto(configDefaults, manifest.config?.defaults?.[target] ?? {});
    }

    return configDefaults;
}

function mergeInto(target, source) {
    for (const [ key, value ] of Object.entries(source)) {
        if (isPlainRecord(value)) {
            target[key] = mergeInto(isPlainRecord(target[key]) ? target[key] : {}, value);
        } else {
            target[key] = value;
        }
    }

    return target;
}

function isPlainRecord(value) {
    return isObjectNotNull(value) && !Array.isArray(value);
}

function renderFiles(installation) {
    const names = installation.entries.map(({ name }) => name);

    return new Map([
        [ 'node-registry.generated.js', `// registry: ${ names.join(', ') }\n` ],
        [ 'routes.generated.js', `// routes: ${ names.join(', ') }\n` ],
        [ 'example.env.secrets', installation.secrets.map(({ name }) => `${ name }=\n`).join('') ],
    ]);
}

// Matched by name in the devkit: the class is never the devkit's.
function createProjectError(name, message) {
    const error = new Error(message);
    error.name = name;
    return error;
}

function createValidationError(message, problems) {
    const error = createProjectError('ValidationError', message);
    error.errors = problems;
    return error;
}
