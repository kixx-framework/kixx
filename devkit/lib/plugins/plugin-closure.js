/**
 * Which plugins an install takes from the payload: the plugins asked for
 * and everything they depend on, dependencies first.
 *
 * It reads two fields of each manifest as JSON data, `version` and
 * `dependencies`, and validates nothing else. The project's own tooling
 * stays the authority on whether the resulting installation is valid.
 * @module plugins/plugin-closure
 */

import UsageError from '../usage-error.js';
import { isNonEmptyString } from '../vendor/kixx-assert/mod.js';


/**
 * A plugin to install, or to find installed already.
 * @typedef {Object} ClosurePlugin
 * @property {string} name
 * @property {*} version - The manifest's `version`, as it is written
 * @property {string[]} dependencies - The names its manifest lists
 */

/**
 * Refuses a plugin the payload doesn't carry. A name reaches a path only
 * after it passed this check.
 * @param {Object} args
 * @param {import('../payload/directory-payload.js').Payload} args.payload
 * @param {string[]} args.names - The plugins asked for
 * @returns {Promise<string[]>} The names of the plugins the payload carries, sorted
 * @throws {UsageError} When the payload lacks one of them. The message lists what it carries.
 */
export async function checkPayloadPlugins(args) {
    const { payload, names } = args;
    const available = await payload.listPlugins();

    for (const name of names) {
        if (!available.includes(name)) {
            throw new UsageError(
                `This kixx-dev has no plugin named "${ name }". `
                + (available.length > 0 ? `It carries: ${ available.join(', ') }.` : 'It carries no plugins.'),
            );
        }
    }

    return available;
}

/**
 * Resolves the plugins to consider for an install.
 * @param {Object} args
 * @param {import('../payload/directory-payload.js').Payload} args.payload
 * @param {string[]} args.names - The plugins asked for
 * @param {function(string): boolean} [args.isInstalled] - Whether the project has a plugin. A dependency the payload lacks is fine when the project has it. Default: the project has none.
 * @returns {Promise<ClosurePlugin[]>} Each plugin of the payload that was asked for or is depended on, once: a dependency before its dependents, and by name otherwise
 * @throws {UsageError} When the payload lacks a plugin asked for, or a dependency is in neither the payload nor the project
 * @throws {Error} When a manifest in the payload is not valid JSON
 */
export async function resolvePluginClosure(args) {
    const { payload, names, isInstalled = () => false } = args;

    const available = await checkPayloadPlugins({ payload, names });

    const found = new Map();
    const pending = [ ...names ].sort();

    // Ends on a cycle too: a plugin is read once.
    while (pending.length > 0) {
        const name = pending.shift();

        if (found.has(name)) {
            continue;
        }

        // One at a time, so the same input refuses with the same message.
        // eslint-disable-next-line no-await-in-loop
        const plugin = await readPlugin(payload, name);

        found.set(name, plugin);

        for (const dependency of [ ...plugin.dependencies ].sort()) {
            if (available.includes(dependency)) {
                pending.push(dependency);
            } else if (!isInstalled(dependency)) {
                throw new UsageError(
                    `The "${ name }" plugin depends on "${ dependency }", which this kixx-dev doesn't carry and the `
                    + `project doesn't have. Install "${ dependency }" in the project's plugins/ directory first.`,
                );
            }
        }
    }

    return orderPlugins([ ...found.values() ]);
}

// The order the project's own resolver gives an installation: repeatedly
// the plugin, first by name, whose dependencies are all placed. Names sort
// by code unit, so every machine orders alike.
function orderPlugins(plugins) {
    const names = new Set(plugins.map((plugin) => plugin.name));
    const placed = new Set();
    const ordered = [];

    let remaining = plugins.slice().sort((a, b) => {
        if (a.name === b.name) {
            return 0;
        }
        return a.name < b.name ? -1 : 1;
    });

    while (remaining.length > 0) {
        // A dependency outside the closure is one the project has.
        const ready = remaining.find((plugin) => {
            return plugin.dependencies.every((name) => placed.has(name) || !names.has(name));
        });

        // Nothing is ready in a cycle. Its first plugin by name goes next,
        // and the project's resolver reports the cycle.
        const next = ready ?? remaining[0];

        ordered.push(next);
        placed.add(next.name);
        remaining = remaining.filter((plugin) => plugin !== next);
    }

    return ordered;
}

async function readPlugin(payload, name) {
    const logicalPath = `plugins/${ name }/plugin.json`;

    let manifest;

    try {
        manifest = JSON.parse(new TextDecoder().decode(await payload.readFile(logicalPath)));
    } catch (cause) {
        throw new Error(`The kixx-dev payload's ${ logicalPath } is not valid JSON`, { cause });
    }

    // Anything but a list of names counts as none. The project's validator
    // says what is wrong with it.
    const dependencies = Array.isArray(manifest?.dependencies)
        ? manifest.dependencies.filter((dependency) => isNonEmptyString(dependency))
        : [];

    return { name, version: manifest?.version, dependencies };
}
