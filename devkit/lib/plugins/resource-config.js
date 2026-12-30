/**
 * The one value of a plugin's Cloudflare resource that has no default and
 * that provisioning can't work out: its name. A plugin's manifest declares
 * each KV namespace and D1 database as a config path, and its R2 buckets as
 * the path of a map with one block per bucket. Its defaults give each block
 * its `bindingName`. This module plans the edit of
 * `cloudflare-config.jsonc` that adds the name to each environment, and
 * nothing else: never a binding name, and never an id, which
 * `kixx-dev cloudflare provision` records.
 *
 * It writes nothing. The caller writes the text it returns.
 * @module plugins/resource-config
 */

import { insertJsoncMember } from '../jsonc/edit-jsonc.js';
import { isRecordedName, placeholderResourceName, suggestBucketName, suggestResourceName } from '../cloudflare/resource-names.js';
import UsageError from '../usage-error.js';
import { isObjectNotNull } from '../vendor/kixx-assert/mod.js';


/** The owner name of core's own resources in an installation. */
const CORE_OWNER = 'kixx';

const WORKER_SECTION = 'WORKER';
const WORKER_NAME_KEY = 'name';

// The app's name, at the top level of cloudflare-config.jsonc.
const APP_NAME_KEY = 'name';

// The member that names each kind of resource in its config block.
const NAME_MEMBERS = Object.freeze({
    kv: 'namespaceName',
    d1: 'databaseName',
    r2: 'bucketName',
});


/**
 * A KV namespace or a D1 database, whose config block needs a name.
 * @typedef {Object} PluginBlockResource
 * @property {'kv'|'d1'} type
 * @property {string} owner - The plugin that declares it
 * @property {string} config - The block's dotted config path, such as `DOCUMENT_STORE`
 */

/**
 * A map of R2 buckets. Each of its members is a block that needs a name.
 * @typedef {Object} PluginBucketMap
 * @property {'r2'} type
 * @property {string} owner - The plugin that declares it
 * @property {string} configMap - The map's dotted config path, such as `OBJECT_STORE.buckets`
 * @property {string[]} shared - The members that are one bucket for every environment
 * @property {string[]} members - The members the plugins' defaults give the map. An environment may add its own.
 */

/** @typedef {PluginBlockResource|PluginBucketMap} PluginResource */

/**
 * A member the plan adds.
 * @typedef {Object} ResourceConfigChange
 * @property {string} environment
 * @property {string} path - The member's dotted path inside the environment's block, such as `DOCUMENT_STORE.databaseName`
 * @property {string} value
 */

/**
 * Lists the KV namespaces, D1 databases, and maps of R2 buckets that plugins declare, from the
 * project's installation model. Core's own are left out: the skeleton and
 * `kixx-dev env create` write their blocks whole.
 * @param {Object} installation - From the project's `readInstallation()`
 * @param {string[]} [owners] - Only these plugins' resources. Default: every plugin's.
 * @returns {PluginResource[]} KV namespaces, then D1 databases, then R2 bucket maps, each list in the installation's order
 */
export function listPluginResources(installation, owners) {
    const isWanted = ({ owner }) => owner !== CORE_OWNER && (!owners || owners.includes(owner));

    const defaults = installation.targets?.cloudflare?.configDefaults;

    // A project whose core predates D1 databases or R2 buckets resolves none.
    return [
        ...(installation.kvNamespaces ?? []).filter(isWanted).map(({ owner, config }) => ({ type: 'kv', owner, config })),
        ...(installation.d1Databases ?? []).filter(isWanted).map(({ owner, config }) => ({ type: 'd1', owner, config })),
        ...(installation.r2Buckets ?? []).filter(isWanted).map(({ owner, configMap, shared }) => {
            return { type: 'r2', owner, configMap, shared: [ ...shared ], members: listKeys(readAtPath(defaults, configMap)) };
        }),
    ];
}

/**
 * Lists the buckets a map declares for one environment: the members of the
 * plugins' defaults, then the ones the environment's own block adds, in the
 * file's order.
 * @param {PluginBucketMap} resource
 * @param {*} block - The environment's own block
 * @returns {string[]} Member names, each once
 */
export function listBucketMembers(resource, block) {
    return [ ...new Set([ ...resource.members, ...listKeys(readAtPath(block, resource.configMap)) ]) ];
}

/**
 * Plans the names of plugin resources in `cloudflare-config.jsonc`.
 *
 * For each environment and each resource, it adds the name member
 * (`namespaceName`, `databaseName`, or `bucketName`) at the resource's config
 * path inside the environment's own block, and for a map of R2 buckets at
 * each member's path, creating the objects on the way that the
 * block lacks. A block that already has the member is left alone, whatever
 * its value. The name is `<the environment's WORKER.name>-<suffix>`, and a
 * shared bucket's is the name another environment already records for it,
 * else `<the file's top-level name>-<suffix>`, the same in every
 * environment. When there is no such name to start with, it is a
 * `replace-with-` placeholder and a warning says which member to set. No existing member is changed or
 * removed, and every comment and every other byte of the text is kept.
 *
 * Only the environments' own blocks are read, with one exception: the file's
 * top-level `name`, which names the app. A section at the file's top level
 * is not part of any environment's config.
 * @param {Object} args
 * @param {string} args.text - The file's text
 * @param {string} args.filepath - Named in a refusal and in a warning
 * @param {Function} args.parseJsonc - The project's parser
 * @param {PluginResource[]} args.resources
 * @param {string[]} [args.environments] - The environments to cover. Default: every one the file has.
 * @returns {{ text: string, changes: ResourceConfigChange[], warnings: string[] }} The same text when there is no change
 * @throws {UsageError} When the file can't be parsed, a block on the way is not an object, the environments record different names for a shared bucket that needs one, or the edit can't be made exactly. It says nothing was written and lists the members to set by hand.
 */
export function planResourceConfig(args) {
    const { text, filepath, parseJsonc, resources, environments: covered } = args;

    let before;

    try {
        before = parseJsonc(text);
    } catch (cause) {
        const members = resources.flatMap((resource) => describeNameMembers(resource));

        throw new UsageError(
            `Unable to parse JSONC in ${ filepath }: ${ cause.message }. Nothing was written. `
            + (members.length > 0
                ? `Fix the file and run the command again, or set these members yourself:\n\n${ members.join('\n') }\n`
                : 'Fix the file and run the command again.'),
            { cause },
        );
    }

    const appName = readOwn(before, APP_NAME_KEY);
    const environments = readOwn(before, 'environments');
    const names = covered ?? (isRecord(environments) ? Object.keys(environments) : []);

    // Every member to add, worked out from what the file holds before any
    // text is edited, so a refusal can list all of them.
    const additions = [];
    let blocked = null;

    for (const environment of names) {
        const block = readOwn(environments, environment);

        for (const target of resources.flatMap((resource) => listNameTargets({ resource, block, appName, environments }))) {
            const addition = planAddition({ environment, block, target });

            if (addition?.recorded.some(({ name }) => name !== addition.value)) {
                throw refuseSharedNames(filepath, addition);
            }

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
        warnings: additions.filter(({ isPlaceholder }) => isPlaceholder).map(({ environment, path, value, isShared }) => {
            return `${ isShared ? 'The file has no top-level "name"' : `The "${ environment }" environment names no Worker` }, `
                + `so environments.${ environment }.${ path } in ${ filepath } is the placeholder "${ value }". `
                + 'Replace it with the resource\'s name on Cloudflare before you provision the environment.';
        }),
    };
}

// The blocks of one environment that hold a resource's names: the block of a
// KV namespace or a D1 database, or one for each bucket of a map. Each has
// the name its resource gets, and `recorded`, the names the environments
// already record for it when it is a shared bucket.
function listNameTargets({ resource, block, appName, environments }) {
    const { type } = resource;
    const member = NAME_MEMBERS[type];
    const workerName = readOwn(readOwn(block, WORKER_SECTION), WORKER_NAME_KEY);

    if (type !== 'r2') {
        const { config } = resource;
        const isPlaceholder = !isRecordedName(workerName);
        const value = isPlaceholder ? placeholderResourceName(config) : suggestResourceName({ workerName, configPath: config });

        return [ { segments: config.split('.'), member, value, isPlaceholder, isShared: false, recorded: [] } ];
    }

    return listBucketMembers(resource, block).map((bucket) => {
        const isShared = resource.shared.includes(bucket);

        // A member the developer added may be any key, a dot included.
        const segments = [ ...resource.configMap.split('.'), bucket ];
        const recorded = isShared ? listRecordedNames(environments, [ ...segments, member ]) : [];
        const isPlaceholder = recorded.length === 0 && !isRecordedName(isShared ? appName : workerName);
        const suggested = isPlaceholder
            ? placeholderResourceName(bucket)
            : suggestBucketName({ bucket, isShared, workerName, appName });

        return { segments, member, value: recorded[0]?.name ?? suggested, isPlaceholder, isShared, recorded };
    });
}

// The name each environment records at one path, placeholders left out.
function listRecordedNames(environments, segments) {
    return listKeys(environments)
        .map((environment) => ({ environment, name: segments.reduce(readOwn, environments[environment]) }))
        .filter(({ name }) => isRecordedName(name));
}

// A shared bucket is one bucket, so only the developer can say which name is
// right.
function refuseSharedNames(filepath, { environment, path, recorded }) {
    const members = recorded.map((entry) => `    environments.${ entry.environment }.${ path }: ${ JSON.stringify(entry.name) }`);

    return new UsageError(
        `Unable to add Cloudflare resource names to ${ filepath }: environments.${ environment }.${ path } names a bucket `
        + 'that every environment shares, and the other environments record different names for it. Nothing was written. '
        + `Give it the same name in all of them, then run the command again:\n\n${ members.join('\n') }\n`,
    );
}

// The name members of a resource in any environment, for a file that can't
// be read.
function describeNameMembers(resource) {
    const describeMember = (config, prefix, suffix) => {
        return `    environments.<environment>.${ config }.${ NAME_MEMBERS[resource.type] }: "<${ prefix }>-${ suffix }"`;
    };

    if (resource.type !== 'r2') {
        return [ describeMember(resource.config, 'the environment\'s Worker name', suggestResourceName({ configPath: resource.config })) ];
    }

    return resource.members.map((bucket) => describeMember(
        `${ resource.configMap }.${ bucket }`,
        resource.shared.includes(bucket) ? 'the app\'s name' : 'the environment\'s Worker name',
        suggestResourceName({ configPath: bucket }),
    ));
}

// The member a block needs in one environment, or null when the block has
// it. `blocked` says why the file can't take it.
function planAddition({ environment, block, target }) {
    const { segments, member } = target;
    const addition = { environment, path: [ ...segments, member ].join('.'), ...target };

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

// The value at a dotted config path, reading own members only.
function readAtPath(value, configPath) {
    return configPath.split('.').reduce(readOwn, value);
}

function listKeys(value) {
    return isRecord(value) ? Object.keys(value) : [];
}
