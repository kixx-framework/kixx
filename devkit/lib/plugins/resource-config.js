/**
 * The one value of a plugin's Cloudflare resource that has no default and
 * that provisioning can't work out: its name. A plugin's manifest declares
 * each KV namespace and D1 database as a config path, and its defaults give
 * the block its `bindingName`. This module plans the edit of
 * `cloudflare-config.jsonc` that adds the name to each environment, and
 * nothing else: never a binding name, and never an id, which
 * `kixx-dev cloudflare provision` records.
 *
 * It writes nothing. The caller writes the text it returns.
 * @module plugins/resource-config
 */

import { insertJsoncMember } from '../jsonc/edit-jsonc.js';
import { isRecordedName, placeholderResourceName, suggestResourceName } from '../cloudflare/resource-names.js';
import UsageError from '../usage-error.js';
import { isObjectNotNull } from '../vendor/kixx-assert/mod.js';


/** The owner name of core's own resources in an installation. */
const CORE_OWNER = 'kixx';

const WORKER_SECTION = 'WORKER';
const WORKER_NAME_KEY = 'name';

// The member that names each kind of resource in its config block.
const NAME_MEMBERS = Object.freeze({
    kv: 'namespaceName',
    d1: 'databaseName',
});


/**
 * A resource whose config block needs a name.
 * @typedef {Object} PluginResource
 * @property {'kv'|'d1'} type - A KV namespace or a D1 database
 * @property {string} owner - The plugin that declares it
 * @property {string} config - The block's dotted config path, such as `DOCUMENT_STORE`
 */

/**
 * A member the plan adds.
 * @typedef {Object} ResourceConfigChange
 * @property {string} environment
 * @property {string} path - The member's dotted path inside the environment's block, such as `DOCUMENT_STORE.databaseName`
 * @property {string} value
 */

/**
 * Lists the KV namespaces and D1 databases that plugins declare, from the
 * project's installation model. Core's own are left out: the skeleton and
 * `kixx-dev env create` write their blocks whole.
 * @param {Object} installation - From the project's `readInstallation()`
 * @param {string[]} [owners] - Only these plugins' resources. Default: every plugin's.
 * @returns {PluginResource[]} KV namespaces first, each list in the installation's order
 */
export function listPluginResources(installation, owners) {
    const isWanted = ({ owner }) => owner !== CORE_OWNER && (!owners || owners.includes(owner));

    // A project whose core predates D1 databases resolves none.
    return [
        ...(installation.kvNamespaces ?? []).filter(isWanted).map(({ owner, config }) => ({ type: 'kv', owner, config })),
        ...(installation.d1Databases ?? []).filter(isWanted).map(({ owner, config }) => ({ type: 'd1', owner, config })),
    ];
}

/**
 * Plans the names of plugin resources in `cloudflare-config.jsonc`.
 *
 * For each environment and each resource, it adds the name member
 * (`namespaceName` or `databaseName`) at the resource's config path inside
 * the environment's own block, creating the objects on the way that the
 * block lacks. A block that already has the member is left alone, whatever
 * its value. The name is `<the environment's WORKER.name>-<suffix>`; when
 * the environment names no Worker, it is a `replace-with-` placeholder and
 * a warning says which member to set. No existing member is changed or
 * removed, and every comment and every other byte of the text is kept.
 *
 * Only an environment's own block is read. A section at the file's top
 * level is not part of any environment's config.
 * @param {Object} args
 * @param {string} args.text - The file's text
 * @param {string} args.filepath - Named in a refusal and in a warning
 * @param {Function} args.parseJsonc - The project's parser
 * @param {PluginResource[]} args.resources
 * @param {string[]} [args.environments] - The environments to cover. Default: every one the file has.
 * @returns {{ text: string, changes: ResourceConfigChange[], warnings: string[] }} The same text when there is no change
 * @throws {UsageError} When the file can't be parsed, a block on the way is not an object, or the edit can't be made exactly. It says nothing was written and lists the members to set by hand.
 */
export function planResourceConfig(args) {
    const { text, filepath, parseJsonc, resources, environments: covered } = args;

    let before;

    try {
        before = parseJsonc(text);
    } catch (cause) {
        const members = resources.map(({ type, config }) => {
            return `    environments.<environment>.${ config }.${ NAME_MEMBERS[type] }: "<the environment's Worker name>-${ suggestResourceName({ configPath: config }) }"`;
        });

        throw new UsageError(
            `Unable to parse JSONC in ${ filepath }: ${ cause.message }. Nothing was written. `
            + (members.length > 0
                ? `Fix the file and run the command again, or set these members yourself:\n\n${ members.join('\n') }\n`
                : 'Fix the file and run the command again.'),
            { cause },
        );
    }

    const environments = readOwn(before, 'environments');
    const names = covered ?? (isRecord(environments) ? Object.keys(environments) : []);

    // Every member to add, worked out from what the file holds before any
    // text is edited, so a refusal can list all of them.
    const additions = [];
    let blocked = null;

    for (const environment of names) {
        const block = readOwn(environments, environment);

        for (const resource of resources) {
            const addition = planAddition({ environment, block, resource });

            if (addition) {
                additions.push(addition);
                blocked ??= addition.blocked ?? null;
            }
        }
    }

    const refuse = (problem, cause) => {
        const members = additions.map(({ environment, path, value }) => {
            return `    environments.${ environment }.${ path }: ${ JSON.stringify(value) }`;
        });

        return new UsageError(
            `Unable to add Cloudflare resource names to ${ filepath }: ${ problem }. Nothing was written. `
            + `Set these members yourself, then run the command again:\n\n${ members.join('\n') }\n`,
            { cause },
        );
    };

    if (blocked) {
        throw refuse(blocked);
    }

    const expected = structuredClone(before);
    let edited = text;

    for (const { environment, segments, member, value } of additions) {
        // The objects on the way that the file already has.
        let parent = expected.environments[environment];
        let depth = 0;

        while (depth < segments.length && isRecord(readOwn(parent, segments[depth]))) {
            parent = parent[segments[depth]];
            depth += 1;
        }

        // What is missing below them goes in as one new member.
        const missing = segments.slice(depth);
        const key = missing[0] ?? member;
        const newValue = missing.length > 0 ? nest(missing.slice(1), { [member]: value }) : value;

        try {
            edited = insertJsoncMember(edited, {
                path: [ 'environments', environment, ...segments.slice(0, depth) ],
                key,
                valueText: JSON.stringify(newValue, null, 4),
            });
        } catch (cause) {
            // Anything without a reason is a defect, not a file it can't edit.
            if (!cause.reason) {
                throw cause;
            }

            throw refuse(lowerFirst(cause.message), cause);
        }

        parent[key] = newValue;
    }

    if (additions.length > 0) {
        let after;

        try {
            after = parseJsonc(edited);
        } catch (cause) {
            throw refuse('the edited text does not parse', cause);
        }

        // Both hold their keys in the file's order, so the texts are equal
        // exactly when the values are.
        if (JSON.stringify(after) !== JSON.stringify(expected)) {
            throw refuse('the edit would change more than those members');
        }
    }

    return {
        text: edited,
        changes: additions.map(({ environment, path, value }) => ({ environment, path, value })),
        warnings: additions.filter(({ isPlaceholder }) => isPlaceholder).map(({ environment, path, value }) => {
            return `The "${ environment }" environment names no Worker, so environments.${ environment }.${ path } `
                + `in ${ filepath } is the placeholder "${ value }". Replace it with the resource's name on Cloudflare `
                + 'before you provision the environment.';
        }),
    };
}

// The member one resource needs in one environment, or null when its block
// has it. `blocked` says why the file can't take it.
function planAddition({ environment, block, resource }) {
    const { type, config } = resource;
    const member = NAME_MEMBERS[type];
    const segments = config.split('.');
    const path = `${ config }.${ member }`;

    const workerName = readOwn(readOwn(block, WORKER_SECTION), WORKER_NAME_KEY);
    const isPlaceholder = !isRecordedName(workerName);
    const value = isPlaceholder ? placeholderResourceName(config) : suggestResourceName({ workerName, configPath: config });

    const addition = { environment, segments, member, path, value, isPlaceholder };

    if (!isRecord(block)) {
        return { ...addition, blocked: `environments.${ environment } is not an object` };
    }

    let current = block;

    for (const [ depth, segment ] of segments.entries()) {
        if (!Object.hasOwn(current, segment)) {
            return addition;
        }

        current = current[segment];

        if (!isRecord(current)) {
            return {
                ...addition,
                blocked: `environments.${ environment }.${ segments.slice(0, depth + 1).join('.') } is not an object`,
            };
        }
    }

    // Any value counts, a placeholder included: it is the developer's.
    return Object.hasOwn(current, member) ? null : addition;
}

// { a: { b: value } } for the keys [ 'a', 'b' ].
function nest(keys, value) {
    return keys.reduceRight((inner, key) => ({ [key]: inner }), value);
}

function lowerFirst(text) {
    return text.charAt(0).toLowerCase() + text.slice(1);
}

// Not kixx-assert's isPlainObject(): it is false for an object with an own
// "constructor" key, and "constructor" may name an environment.
function isRecord(value) {
    return isObjectNotNull(value) && !Array.isArray(value);
}

function readOwn(value, key) {
    return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}
