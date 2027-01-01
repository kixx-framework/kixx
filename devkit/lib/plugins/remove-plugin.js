/**
 * `kixx-dev remove`: takes a plugin out of a project.
 *
 * It deletes `plugins/<name>/`, rewrites the generated files with the
 * project's own generator, and drops the plugin from `kixx.lock.json`.
 * It deletes nothing else: the plugin's config sections, its stored data,
 * its Cloudflare resources, and its secrets stay as they are, and the
 * result lists them.
 *
 * Everything is read and planned first, and the project's own tooling
 * validates and renders the installation without the plugin, so a refusal
 * leaves the project untouched. It refuses while another plugin depends
 * on the plugin, and while the plugin's files are not the files the
 * lockfile records, which only `force` overrides.
 * @module plugins/remove-plugin
 */

import path from 'node:path';

import { CLOUDFLARE_CONFIG_FILE_NAME, NODE_CONFIG_FILE_NAME } from '../config-file-names.js';
import { isRecordedName } from '../cloudflare/resource-names.js';
import defaultFileSystem from '../file-system.js';
import joinNames from '../join-names.js';
import { LOCKFILE_NAME, readLockfile, removeLockfilePlugin, serializeLockfile, verifyLockfile } from '../lockfile/lockfile.js';
import { FINGERPRINT_NOTE, formatStep } from '../next-steps.js';
import UsageError from '../usage-error.js';
import { assertFunction, assertNonEmptyString, isObjectNotNull } from '../vendor/kixx-assert/mod.js';
import { PluginFilesEditedError, PluginInUseError } from './errors.js';
import { createOverlayFileSystem } from './overlay-file-system.js';
import { planGeneratedFiles, readTextFileIfPresent } from './project-files.js';
import { listBucketMembers, listPluginResources } from './resource-config.js';


const PLUGINS_DIRECTORY = 'plugins';

// A refusal names this many files. Its data holds every one.
const MAX_LISTED_FILES = 20;


/**
 * @typedef {Object} RemovedPlugin
 * @property {string} plugin - The plugin removed
 * @property {string|null} version - The version the lockfile recorded, else the version in its manifest, else `null`
 * @property {boolean} forced - Whether `force` was given
 * @property {number} removedFiles - How many files were deleted with `plugins/<name>/`, dotfiles included. `0` when the directory was already gone.
 * @property {Array<{ path: string, action: 'created'|'updated'|'unchanged' }>} files - The generated files, then `kixx.lock.json`
 * @property {PluginRemains} remains - What the plugin leaves behind, which nothing here deletes
 * @property {string[]} nextSteps - What to do next. Each is an instruction that ends with a colon, then one or more lines to copy, indented four spaces.
 * @property {string[]} warnings - Notes the user should read
 */

/**
 * What a removed plugin leaves in the project and outside it. Every list
 * is empty for a plugin the project's installation did not hold: one whose
 * directory was gone, or held no manifest.
 * @typedef {Object} PluginRemains
 * @property {Array<{ file: string, environment: string, key: string }>} config - Each of the plugin's config sections that an environment of a config file still holds
 * @property {{ kvNamespaces: Array<{ config: string, environment: string, namespaceName: (string|null), namespaceId: (string|null) }>, d1Databases: Array<{ config: string, environment: string, databaseName: (string|null), databaseId: (string|null) }>, r2Buckets: Array<{ config: string, environment: string, bucketName: (string|null), shared: boolean }>, durableObjects: Array<{ className: string, config: string }> }} cloudflare - Each KV namespace and D1 database it declared, for each environment of the Cloudflare config, with the name and id recorded there (`null` when none is); each of its R2 buckets the same way, where `config` is the bucket's own path and `shared` says every environment uses the one bucket; and each Durable Object class it declared. All four are empty in a project with no Cloudflare config.
 * @property {string[]} secrets - The names of the secrets it declared: never a value
 * @property {Array<{ key: string, value: * }>} nodeDefaults - The default of each of its config sections on Node.js and Deno, which says where it kept its data
 */

/**
 * Removes a plugin from a project.
 * @param {Object} args
 * @param {string} args.projectDirectory - The project root
 * @param {string} args.plugin - The plugin's name
 * @param {boolean} [args.force=false] - Delete the plugin's files though they differ from the lockfile
 * @param {Object} args.tooling - The project's tooling bag. Its `readInstallation()` says what depends on the plugin and what the plugin declares, its `renderProjectFiles()` validates and renders the installation without it before anything is deleted, its `writeProjectFiles()` writes the generated files, and its `parseJsonc()` reads the config files.
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<RemovedPlugin>}
 * @throws {PluginInUseError} When another installed plugin depends on the plugin
 * @throws {PluginFilesEditedError} When the plugin's files differ from the lockfile and `force` is not given
 * @throws {UsageError} When the lockfile can't be read, the project has no such plugin, or a config file can't be parsed
 * @throws {Error} What the project's tooling throws for a project that is not valid, with the plugin or without it
 */
export async function removePlugin(args) {
    const {
        projectDirectory,
        plugin,
        force = false,
        tooling,
        fileSystem = defaultFileSystem,
    } = args ?? {};

    const projectTooling = tooling?.tooling;

    assertNonEmptyString(projectDirectory, 'removePlugin() requires a projectDirectory');
    assertNonEmptyString(plugin, 'removePlugin() requires a plugin name');
    assertFunction(tooling?.createProjectFileSystem, 'removePlugin() requires the project\'s createProjectFileSystem()');
    assertFunction(projectTooling?.readInstallation, 'removePlugin() requires the project\'s readInstallation()');
    assertFunction(projectTooling?.renderProjectFiles, 'removePlugin() requires the project\'s renderProjectFiles()');
    assertFunction(projectTooling?.writeProjectFiles, 'removePlugin() requires the project\'s writeProjectFiles()');
    assertFunction(projectTooling?.parseJsonc, 'removePlugin() requires the project\'s parseJsonc()');

    // Check, then write: everything down to the deletion is read and
    // planned, and each step may refuse, with the project as it was.
    const lockfile = await readLockfile({ directory: projectDirectory, fileSystem });

    const pluginsDirectory = path.join(projectDirectory, PLUGINS_DIRECTORY);
    const directoryNames = await listDirectoryNames(fileSystem, pluginsDirectory);
    const isRecorded = Object.hasOwn(lockfile.plugins, plugin);

    // A path is made only from a name the plugins directory itself listed,
    // so no name can reach a directory outside it.
    const hasDirectory = directoryNames.includes(plugin);

    if (!hasDirectory && !isRecorded) {
        const installed = [ ...new Set([ ...directoryNames, ...Object.keys(lockfile.plugins) ]) ].sort();

        throw new UsageError(
            `The project has no plugin named "${ plugin }". `
            + (installed.length > 0 ? `Its plugins: ${ installed.join(', ') }.` : 'It has no plugins.'),
        );
    }

    // What the project has now. A project that is not valid ends here, with
    // its own error: a plugin is never removed around a broken manifest.
    const projectFileSystem = tooling.createProjectFileSystem(projectDirectory);
    const installation = await projectTooling.readInstallation({ fileSystem: projectFileSystem });

    const dependents = installation.entries
        .filter(({ name, manifest }) => name !== plugin && (manifest?.dependencies ?? []).includes(plugin))
        .map(({ name }) => name);

    if (dependents.length > 0) {
        throw createInUseError(plugin, dependents);
    }

    const directory = path.join(pluginsDirectory, plugin);
    let removedFiles = 0;

    // With no directory nothing is left to protect, and the run finishes a
    // removal that was interrupted.
    if (hasDirectory) {
        const differences = await verifyLockfile({
            lockfile,
            directory: projectDirectory,
            fileSystem,
            roots: [ `${ PLUGINS_DIRECTORY }/${ plugin }` ],
        });

        const isEdited = differences.changed.length + differences.missing.length + differences.added.length > 0;

        if (isEdited && !force) {
            throw createFilesEditedError({ plugin, isRecorded, differences });
        }

        removedFiles = await countFiles(fileSystem, directory);
    }

    // The pre-flight: the project's own tooling renders the installation as
    // it will be, with the plugin hidden. It is the last check before a
    // deletion that can't be undone.
    const overlay = createOverlayFileSystem({ fileSystem: projectFileSystem, hidden: [ plugin ] });
    const rendered = await projectTooling.renderProjectFiles({ fileSystem: overlay });

    const configFiles = await readConfigFiles({ projectDirectory, fileSystem, parseJsonc: projectTooling.parseJsonc });
    const cloudflareConfig = configFiles.find(({ file }) => file === CLOUDFLARE_CONFIG_FILE_NAME) ?? null;
    const remains = listRemains({ installation, plugin, configFiles, cloudflareConfig });

    // Only the plugin's entries go. Every other entry stays as it is, so an
    // edit to another vendored file still shows as a digest that differs
    // from the file.
    const lockfileText = serializeLockfile(removeLockfilePlugin(lockfile, plugin));
    const isLockfileChanged = lockfileText !== serializeLockfile(lockfile);

    const files = [
        ...await planGeneratedFiles({ projectDirectory, rendered, fileSystem }),
        { path: LOCKFILE_NAME, action: isLockfileChanged ? 'updated' : 'unchanged' },
    ];

    // The writes. A failure here propagates as it is: nothing is undone.
    // The lockfile goes last, so it lists the plugin until the removal
    // finished, and running the command again finishes it.
    if (hasDirectory) {
        await fileSystem.remove(directory);
    }

    // A project with no plugins has no plugins directory.
    if ((await listEntryNames(fileSystem, pluginsDirectory))?.length === 0) {
        await fileSystem.remove(pluginsDirectory);
    }

    await projectTooling.writeProjectFiles({ fileSystem: projectFileSystem });

    if (isLockfileChanged) {
        await fileSystem.writeFile(path.join(projectDirectory, LOCKFILE_NAME), lockfileText);
    }

    const changed = files.filter(({ action }) => action !== 'unchanged').map((file) => file.path);
    const hasCloudflareConfig = cloudflareConfig !== null;

    return {
        plugin,
        version: lockfile.plugins[plugin]?.version ?? findEntry(installation, plugin)?.manifest?.version ?? null,
        forced: force === true,
        removedFiles,
        files,
        remains,
        nextSteps: [
            formatStep('Commit the changes', [
                // The plugin's files may never have been committed, and git
                // refuses to add a path that matches nothing.
                `git rm -r -q --cached --ignore-unmatch ${ PLUGINS_DIRECTORY }/${ plugin }`,
                ...(changed.length > 0 ? [ `git add ${ changed.join(' ') }` ] : []),
                `git commit -m "Remove the ${ plugin } plugin"`,
            ]),
            ...describeClassRetirement(remains.cloudflare.durableObjects, cloudflareConfig),
        ],
        warnings: [
            describeStoredData(hasCloudflareConfig),
            ...describeBuckets(remains.cloudflare.r2Buckets),
            ...describeSecrets(remains.secrets, hasCloudflareConfig),
            `App code that imports from ${ PLUGINS_DIRECTORY }/${ plugin }/, and a migration in app/app.json that uses it, `
            + 'fails until you change it.',
            ...describeDurableObjects(remains.cloudflare.durableObjects),
            // Every file this command writes or deletes is tracked, and the
            // code fingerprint covers each one.
            FINGERPRINT_NOTE,
        ],
    };
}

function createInUseError(plugin, dependents) {
    const isOne = dependents.length === 1;

    return new PluginInUseError(
        `The "${ plugin }" plugin can't be removed: the ${ joinNames(dependents) } ${ isOne ? 'plugin depends' : 'plugins depend' } `
        + `on it. Nothing was changed, and --force does not override this. Remove ${ isOne ? 'that plugin' : 'those plugins' } first:\n\n`
        // The last to be installed goes first: one of them may depend on
        // another.
        + `${ dependents.toReversed().map((name) => `    kixx-dev remove ${ name }`).join('\n') }\n`,
        { plugin, dependents },
    );
}

function createFilesEditedError({ plugin, isRecorded, differences }) {
    const { changed, missing, added } = differences;
    const directory = `${ PLUGINS_DIRECTORY }/${ plugin }/`;

    const lines = [
        ...changed.map((pathname) => `  changed  ${ pathname }`),
        ...added.map((pathname) => `  added    ${ pathname }`),
        ...missing.map((pathname) => `  missing  ${ pathname }`),
    ];

    const listed = lines.length > MAX_LISTED_FILES
        ? [ ...lines.slice(0, MAX_LISTED_FILES), `  and ${ lines.length - MAX_LISTED_FILES } more` ]
        : lines;

    return new PluginFilesEditedError(
        (isRecorded
            ? `The files in ${ directory } are not the files ${ LOCKFILE_NAME } records for the "${ plugin }" plugin`
            // A plugin kixx-dev did not install: the developer's own.
            : `${ LOCKFILE_NAME } doesn't record a "${ plugin }" plugin, so every file in ${ directory } counts as added`)
        + `. Nothing was changed.\n\n${ listed.join('\n') }\n\n`
        + `Removing the plugin deletes ${ directory } and everything in it. Keep what you want to keep, then run the `
        + `command again with --force:\n\n    kixx-dev remove ${ plugin } --force\n`,
        { plugin, changed, missing, added },
    );
}

// What the plugin's manifest declared that outlives its code, read from the
// installation the plugin was still part of.
function listRemains({ installation, plugin, configFiles, cloudflareConfig }) {
    const isOwned = ({ owner }) => owner === plugin;
    const keys = findEntry(installation, plugin)?.manifest?.config?.keys ?? [];

    // The project's own merge of each manifest's defaults for the target.
    const nodeDefaults = installation.targets?.node?.configDefaults ?? {};

    const environments = cloudflareConfig?.environments ?? [];

    // A project whose core predates D1 databases resolves none.
    const kvNamespaces = (installation.kvNamespaces ?? []).filter(isOwned);
    const d1Databases = (installation.d1Databases ?? []).filter(isOwned);
    const bucketMaps = listPluginResources(installation, [ plugin ]).filter(({ type }) => type === 'r2');

    return {
        // Only an environment's own block: a section at a file's top level
        // is part of no environment's config.
        config: configFiles.flatMap(({ file, environments: fileEnvironments }) => {
            return fileEnvironments.flatMap(({ name, block }) => {
                return keys.filter((key) => Object.hasOwn(block, key)).map((key) => ({ file, environment: name, key }));
            });
        }),
        cloudflare: {
            kvNamespaces: environments.flatMap(({ name, block }) => {
                return kvNamespaces.map(({ config }) => {
                    const resource = readAtPath(block, config);

                    return {
                        config,
                        environment: name,
                        namespaceName: readRecorded(resource, 'namespaceName'),
                        namespaceId: readRecorded(resource, 'namespaceId'),
                    };
                });
            }),
            d1Databases: environments.flatMap(({ name, block }) => {
                return d1Databases.map(({ config }) => {
                    const resource = readAtPath(block, config);

                    return {
                        config,
                        environment: name,
                        databaseName: readRecorded(resource, 'databaseName'),
                        databaseId: readRecorded(resource, 'databaseId'),
                    };
                });
            }),
            r2Buckets: environments.flatMap(({ name, block }) => bucketMaps.flatMap((resource) => {
                const { configMap, shared } = resource;
                const buckets = readAtPath(block, configMap);

                return listBucketMembers(resource, block).map((bucket) => {
                    return {
                        config: `${ configMap }.${ bucket }`,
                        environment: name,
                        bucketName: isRecord(buckets) && Object.hasOwn(buckets, bucket)
                            ? readRecorded(buckets[bucket], 'bucketName')
                            : null,
                        shared: shared.includes(bucket),
                    };
                });
            })),
            // A project with no Cloudflare config has nothing on Cloudflare.
            durableObjects: cloudflareConfig === null ? [] : (installation.durableObjects ?? []).filter(isOwned).map(({ className, config }) => {
                return { className, config };
            }),
        },
        secrets: (installation.secrets ?? []).filter(isOwned).map(({ name }) => name),
        nodeDefaults: keys.filter((key) => Object.hasOwn(nodeDefaults, key)).map((key) => ({ key, value: nodeDefaults[key] })),
    };
}

// The environments of each config file the project has, with each one's own
// block.
async function readConfigFiles({ projectDirectory, fileSystem, parseJsonc }) {
    const configFiles = [];

    for (const file of [ NODE_CONFIG_FILE_NAME, CLOUDFLARE_CONFIG_FILE_NAME ]) {
        const filepath = path.join(projectDirectory, file);

        // One file, then the other, so the first refusal is the same every run.
        // eslint-disable-next-line no-await-in-loop
        const text = await readTextFileIfPresent(fileSystem, filepath);

        if (text === null) {
            continue;
        }

        let parsed;

        try {
            parsed = parseJsonc(text);
        } catch (cause) {
            throw new UsageError(
                `Unable to parse JSONC in ${ filepath }: ${ cause.message }. Nothing was changed. `
                + 'Fix the file and run the command again.',
                { cause },
            );
        }

        const environments = isRecord(parsed) && isRecord(parsed.environments) ? parsed.environments : {};

        configFiles.push({
            file,
            environments: Object.entries(environments)
                .filter(([ , block ]) => isRecord(block))
                .map(([ name, block ]) => ({ name, block })),
        });
    }

    return configFiles;
}

// Deleting a plugin's code deletes none of what it stored.
function describeStoredData(hasCloudflareConfig) {
    return 'Only the plugin\'s code was removed. What it stored is untouched: its files under the app\'s data directory '
        + `on Node.js and Deno${ hasCloudflareConfig ? ', and its Cloudflare resources' : '' }. `
        + 'Delete them yourself when you no longer need the data.';
}

function describeBuckets(r2Buckets) {
    const recorded = r2Buckets.filter(({ bucketName }) => bucketName !== null);

    if (recorded.length === 0) {
        return [];
    }

    const shared = [ ...new Set(recorded.filter((bucket) => bucket.shared).map(({ bucketName }) => bucketName)) ];

    return [
        'kixx-dev never deletes an R2 bucket, or anything in one.'
        + (shared.length > 0
            ? ` Every environment uses the shared ${ shared.length === 1 ? 'bucket' : 'buckets' } ${ joinNames(shared) }.`
            : ''),
    ];
}

function describeSecrets(secrets, hasCloudflareConfig) {
    if (secrets.length === 0) {
        return [];
    }

    return [
        `The plugin's ${ secrets.length === 1 ? 'secret stays' : 'secrets stay' } where you set `
        + `${ secrets.length === 1 ? 'it' : 'them' }: in each .env.<environment>.secrets file`
        + `${ hasCloudflareConfig ? ', and on each environment\'s Worker' : '' }. `
        + `Remove ${ secrets.length === 1 ? 'it' : 'them' } there when nothing else uses ${ secrets.length === 1 ? 'it' : 'them' }.`,
    ];
}

// The config is never edited here: the entry destroys data, so the developer
// writes it for each environment.
function describeClassRetirement(durableObjects, cloudflareConfig) {
    if (durableObjects.length === 0) {
        return [];
    }

    const classNames = durableObjects.map(({ className }) => className);
    const isOne = classNames.length === 1;

    const outcome = `The next deploy there then permanently deletes the `
        + `Durable Object ${ isOne ? 'class' : 'classes' } ${ joinNames(classNames) }, and everything `
        + `${ isOne ? 'it' : 'they' } stored`;

    const withoutList = [];
    const steps = [];

    for (const { name, block } of cloudflareConfig.environments) {
        const listed = readAtPath(block, 'WORKER.deletedDurableObjects');

        if (listed === undefined) {
            withoutList.push(name);
            continue;
        }

        const missing = classNames.filter((className) => !Array.isArray(listed) || !listed.includes(className));

        if (missing.length > 0) {
            steps.push(formatStep(
                `If the ${ name } environment was deployed with the plugin, add to the "deletedDurableObjects" list its "WORKER" `
                + `block in ${ CLOUDFLARE_CONFIG_FILE_NAME } already has, and commit. ${ outcome }`,
                [ missing.map((className) => JSON.stringify(className)).join(', ') ],
            ));
        }
    }

    if (withoutList.length > 0) {
        steps.unshift(formatStep(
            `For each environment that was deployed with the plugin (yours: ${ joinNames(withoutList) }), add this member to its `
            + `"WORKER" block in ${ CLOUDFLARE_CONFIG_FILE_NAME }, and commit. ${ outcome }`,
            [ `"deletedDurableObjects": [ ${ classNames.map((className) => JSON.stringify(className)).join(', ') } ]` ],
        ));
    }

    return steps;
}

function describeDurableObjects(durableObjects) {
    if (durableObjects.length === 0) {
        return [];
    }

    const isOne = durableObjects.length === 1;
    const classNames = joinNames(durableObjects.map(({ className }) => className));

    return [
        `The plugin declared the Durable Object ${ isOne ? 'class' : 'classes' } ${ classNames }. Cloudflare refuses an `
        + `upload that drops a class it has storage for, so "kixx-dev deploy" stops with Cloudflare's error 100402 for an `
        + 'environment that was deployed with the plugin, until its config marks the '
        + `${ isOne ? 'class' : 'classes' } deleted. An environment that never had the plugin needs no entry.`,
    ];
}

function findEntry(installation, plugin) {
    return installation.entries.find(({ name }) => name === plugin);
}

// The value at a dotted config path of an environment's block.
function readAtPath(block, configPath) {
    let value = block;

    for (const key of configPath.split('.')) {
        if (!isRecord(value) || !Object.hasOwn(value, key)) {
            return undefined;
        }

        value = value[key];
    }

    return value;
}

// A name or an id as the config records it. A placeholder records nothing.
function readRecorded(resource, key) {
    return isRecord(resource) && isRecordedName(resource[key]) ? resource[key] : null;
}

function isRecord(value) {
    return isObjectNotNull(value) && !Array.isArray(value);
}

// The directories directly in a directory. A link is not one, as it is not
// to the project's own tooling.
async function listDirectoryNames(fileSystem, directory) {
    const entries = await readEntries(fileSystem, directory);

    return (entries ?? []).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

// The names in a directory, or null when there is no such directory.
async function listEntryNames(fileSystem, directory) {
    const entries = await readEntries(fileSystem, directory);

    return entries === null ? null : entries.map((entry) => entry.name);
}

async function readEntries(fileSystem, directory) {
    try {
        return await fileSystem.readDirectory(directory);
    } catch (cause) {
        if (cause.code === 'ENOENT') {
            return null;
        }

        throw cause;
    }
}

// Every file the deletion takes, dotfiles too: the lockfile's count leaves
// those out.
async function countFiles(fileSystem, directory) {
    let count = 0;

    for (const entry of await fileSystem.readDirectory(directory)) {
        // eslint-disable-next-line no-await-in-loop
        count += entry.isDirectory() ? await countFiles(fileSystem, path.join(directory, entry.name)) : 1;
    }

    return count;
}
