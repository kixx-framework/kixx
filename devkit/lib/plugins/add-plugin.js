/**
 * `kixx-dev add`: installs a plugin, and every plugin it depends on, from
 * the payload this kixx-dev carries into a project.
 *
 * It copies each plugin to `plugins/<name>/`, rewrites the generated files
 * with the project's own generator, adds the name of each KV namespace,
 * D1 database, and R2 bucket the plugins declare to every environment of
 * `cloudflare-config.jsonc`, and records the plugins in `kixx.lock.json`.
 *
 * Everything is read and planned first, and the project's own tooling
 * validates and renders the planned installation, so a refusal leaves the
 * project untouched. It never writes into a plugin directory that exists,
 * so a plugin the project already has is left as the developer has it, and
 * the command is safe to run again.
 * @module plugins/add-plugin
 */

import path from 'node:path';

import { CLOUDFLARE_CONFIG_FILE_NAME } from '../config-file-names.js';
import { isRecordedName } from '../cloudflare/resource-names.js';
import { isProjectError, readValidationProblems } from '../exit-codes.js';
import defaultFileSystem from '../file-system.js';
import joinNames from '../join-names.js';
import { LOCKFILE_NAME, readLockfile, serializeLockfile, setLockfilePlugin } from '../lockfile/lockfile.js';
import { FINGERPRINT_NOTE, formatStep } from '../next-steps.js';
import { readProjectVersion } from '../project/project-version.js';
import UsageError from '../usage-error.js';
import { assertFunction, assertNonEmptyString, isObjectNotNull } from '../vendor/kixx-assert/mod.js';
import { KixxVersionMismatchError, PluginNotInstallableError } from './errors.js';
import { createOverlayFileSystem } from './overlay-file-system.js';
import { checkPayloadPlugins, resolvePluginClosure } from './plugin-closure.js';
import { readPluginFiles, writePluginFiles } from './plugin-files.js';
import { planGeneratedFiles, readTextFileIfPresent } from './project-files.js';
import { listPluginResources, planResourceConfig } from './resource-config.js';


/** The name of core's entry in an installation. */
const CORE_NAME = 'kixx';

const PLUGINS_DIRECTORY = 'plugins';
const MANIFEST_FILE_NAME = 'plugin.json';


/**
 * @typedef {Object} AddedPlugin
 * @property {string} plugin - The plugin asked for
 * @property {string} kixxVersion - The project's Kixx version, which is the payload's
 * @property {Array<{ name: string, version: string, action: 'installed'|'unchanged', fileCount: number }>} plugins - The plugin and each plugin of the payload it depends on, dependencies first. `unchanged`: the project had it, and its files were not read.
 * @property {Array<{ path: string, action: 'created'|'updated'|'unchanged' }>} files - `cloudflare-config.jsonc` when the project has one, then the generated files, then `kixx.lock.json`
 * @property {Array<{ file: string, environment: string, path: string, value: string }>} config - Each resource name added to a config file
 * @property {{ kvNamespaces: Array<{ owner: string, config: string }>, d1Databases: Array<{ owner: string, config: string }>, r2Buckets: Array<{ owner: string, configMap: string, shared: string[] }>, durableObjects: Array<{ owner: string, className: string, config: string }> }} cloudflare - What those plugins declare on Cloudflare
 * @property {Array<{ owner: string, name: string, required: (boolean|'outsideDevelopment'), description: string }>} secrets - The secrets those plugins declare: names, never values
 * @property {Array<{ owner: string, id: string }>} migrations - The migrations those plugins declare
 * @property {string[]} nextSteps - What to do next. Each is an instruction that ends with a colon, then one or more lines to copy, indented four spaces.
 * @property {string[]} warnings - Notes the user should read
 */

/**
 * Installs a plugin and the plugins it depends on.
 * @param {Object} args
 * @param {string} args.projectDirectory - The project root
 * @param {string} args.plugin - The plugin's name
 * @param {import('../payload/directory-payload.js').Payload} args.payload - Where the plugins come from
 * @param {Object} args.tooling - The project's tooling bag. Its `readInstallation()` and `renderProjectFiles()` validate and render the installation before anything is written, its `writeProjectFiles()` writes the generated files, and its `parseJsonc()` reads the Cloudflare config.
 * @param {import('../file-system.js').FileSystem} [args.fileSystem]
 * @returns {Promise<AddedPlugin>}
 * @throws {KixxVersionMismatchError} When the payload's version is not the version of the project's Kixx
 * @throws {PluginNotInstallableError} When the project's tooling refuses the installation with the plugins added
 * @throws {UsageError} When the lockfile can't be read, the payload has no such plugin, a dependency is nowhere, a plugin's directory exists though the plugin is not installed, or the Cloudflare config can't take a resource name
 * @throws {Error} What the project's `readInstallation()` throws for a project whose manifests are not valid
 */
export async function addPlugin(args) {
    const {
        projectDirectory,
        plugin,
        payload,
        tooling,
        fileSystem = defaultFileSystem,
    } = args ?? {};

    const projectTooling = tooling?.tooling;

    assertNonEmptyString(projectDirectory, 'addPlugin() requires a projectDirectory');
    assertNonEmptyString(plugin, 'addPlugin() requires a plugin name');
    assertFunction(payload?.listPlugins, 'addPlugin() requires a payload');
    assertFunction(tooling?.createProjectFileSystem, 'addPlugin() requires the project\'s createProjectFileSystem()');
    assertFunction(projectTooling?.readInstallation, 'addPlugin() requires the project\'s readInstallation()');
    assertFunction(projectTooling?.renderProjectFiles, 'addPlugin() requires the project\'s renderProjectFiles()');
    assertFunction(projectTooling?.writeProjectFiles, 'addPlugin() requires the project\'s writeProjectFiles()');
    assertFunction(projectTooling?.parseJsonc, 'addPlugin() requires the project\'s parseJsonc()');

    // Check, then write: everything down to the first write is read and
    // planned, and each step may refuse, with the project as it was.
    const lockfile = await readLockfile({ directory: projectDirectory, fileSystem });

    // The payload holds one version of every plugin, tested with that
    // version of core. What counts is the core on disk, not the lockfile's
    // record of it.
    const projectVersion = await readProjectVersion(projectDirectory, { fileSystem });

    if (projectVersion !== payload.version) {
        throw new KixxVersionMismatchError(
            `This kixx-dev is version ${ payload.version }, and the project's Kixx is version ${ projectVersion }. `
            + 'A plugin is installed by the kixx-dev of the project\'s own version, so nothing was written. '
            + `Run that version, for example:\n\n    npx kixx-dev@${ projectVersion } add ${ plugin }\n`,
            { plugin, kixxDevVersion: payload.version, projectVersion },
        );
    }

    await checkPayloadPlugins({ payload, names: [ plugin ] });

    // What the project has now. A project that is already invalid ends
    // here, with its own error.
    const projectFileSystem = tooling.createProjectFileSystem(projectDirectory);
    const installation = await projectTooling.readInstallation({ fileSystem: projectFileSystem });
    const installedNames = installation.entries.map(({ name }) => name).filter((name) => name !== CORE_NAME);

    const closure = await resolvePluginClosure({
        payload,
        names: [ plugin ],
        isInstalled: (name) => installedNames.includes(name),
    });

    const plans = [];

    for (const closurePlugin of closure) {
        // Dependencies first, so the first refusal is the same every run.
        // eslint-disable-next-line no-await-in-loop
        plans.push(await planPlugin({ projectDirectory, payload, lockfile, fileSystem, closurePlugin }));
    }

    const installing = plans.filter(({ action }) => action === 'installed');
    const names = plans.map(({ name }) => name);

    // The pre-flight: the project's own tooling reads the installation as
    // it will be, with the manifests of the plugins to install laid over
    // the project's files.
    const overlay = createOverlayFileSystem({
        fileSystem: projectFileSystem,
        manifests: Object.fromEntries(installing.map(({ name, files }) => [ name, readManifestText(name, files) ])),
    });

    let planned;
    let rendered;

    try {
        planned = await projectTooling.readInstallation({ fileSystem: overlay });
        rendered = await projectTooling.renderProjectFiles({ fileSystem: overlay });
    } catch (cause) {
        // With nothing to install, the overlay is the project itself, and
        // its error is the project's own.
        if (installing.length === 0 || !isProjectError(cause)) {
            throw cause;
        }

        throw createNotInstallableError({ plugin, installing, projectVersion, cause });
    }

    const declared = listDeclarations(planned, names);

    const config = await planCloudflareConfig({
        projectDirectory,
        fileSystem,
        parseJsonc: projectTooling.parseJsonc,
        resources: listPluginResources(planned, names),
    });

    // Only the entries of the plugins to install change. Every other entry
    // stays as it is, so an edit to another vendored file still shows as a
    // digest that differs from the file.
    let nextLockfile = lockfile;

    for (const { name, version, files } of installing) {
        nextLockfile = setLockfilePlugin(nextLockfile, {
            name,
            version,
            files: Object.fromEntries(files.map((file) => [ file.path, file.digest ])),
        });
    }

    const lockfileText = serializeLockfile(nextLockfile);
    const isLockfileChanged = lockfileText !== serializeLockfile(lockfile);

    const files = [
        ...(config ? [ { path: CLOUDFLARE_CONFIG_FILE_NAME, action: config.changes.length > 0 ? 'updated' : 'unchanged' } ] : []),
        ...await planGeneratedFiles({ projectDirectory, rendered, fileSystem }),
        { path: LOCKFILE_NAME, action: isLockfileChanged ? 'updated' : 'unchanged' },
    ];

    // The writes. A failure here propagates as it is: nothing is undone.
    // The lockfile goes last, so it records a plugin only when its install
    // finished, and a directory left by a failed run is refused by the
    // next one.
    for (const plan of installing) {
        // eslint-disable-next-line no-await-in-loop
        await writePluginFiles({ directory: projectDirectory, files: plan.files, fileSystem });
    }

    await projectTooling.writeProjectFiles({ fileSystem: projectFileSystem });

    if (config && config.changes.length > 0) {
        await fileSystem.writeFile(config.filepath, config.text);
    }

    if (isLockfileChanged) {
        await fileSystem.writeFile(path.join(projectDirectory, LOCKFILE_NAME), lockfileText);
    }

    const changed = [
        ...installing.map(({ name }) => `${ PLUGINS_DIRECTORY }/${ name }`),
        ...files.filter(({ action }) => action !== 'unchanged').map((file) => file.path),
    ];

    return {
        plugin,
        kixxVersion: projectVersion,
        plugins: plans.map(({ name, version, action, fileCount }) => ({ name, version, action, fileCount })),
        files,
        config: (config?.changes ?? []).map(({ environment, path: memberPath, value }) => {
            return { file: CLOUDFLARE_CONFIG_FILE_NAME, environment, path: memberPath, value };
        }),
        cloudflare: declared.cloudflare,
        secrets: declared.secrets,
        migrations: declared.migrations,
        nextSteps: listNextSteps({ plugin, isInstall: installing.length > 0, changed, config, declared }),
        warnings: [
            ...(config?.warnings ?? []),
            ...(config ? describeDurableObjects(declared.cloudflare.durableObjects) : []),
            // Every file this command writes is tracked, and the code
            // fingerprint covers each one.
            ...(changed.length > 0 ? [ FINGERPRINT_NOTE ] : []),
        ],
    };
}

// One plugin of the closure: left as it is when the project has it, else
// read whole from the payload. A plugin is installed when the lockfile
// records it and its directory holds a manifest. Any other directory at
// its path is refused, whatever it holds: it is never compared with the
// payload, completed, or written over.
async function planPlugin({ projectDirectory, payload, lockfile, fileSystem, closurePlugin }) {
    const { name, version } = closurePlugin;
    const directory = path.join(projectDirectory, PLUGINS_DIRECTORY, name);

    if (Object.hasOwn(lockfile.plugins, name) && await fileSystem.isFile(path.join(directory, MANIFEST_FILE_NAME))) {
        const prefix = `${ PLUGINS_DIRECTORY }/${ name }/`;

        return {
            name,
            version: lockfile.plugins[name].version,
            action: 'unchanged',
            // What the lockfile records. The files are the developer's to
            // edit, so none is read.
            fileCount: Object.keys(lockfile.files).filter((pathname) => pathname.startsWith(prefix)).length,
        };
    }

    if (await exists(fileSystem, directory)) {
        throw new UsageError(
            `${ directory } exists, but the project doesn't have the "${ name }" plugin installed: a plugin is `
            + `installed when ${ LOCKFILE_NAME } records it and its directory holds a ${ MANIFEST_FILE_NAME }. `
            + 'kixx-dev never writes into a plugin directory that exists, so nothing was written. Delete the '
            + 'directory, or move it away, and run the command again.',
        );
    }

    // Every byte, before the first write: a remote payload checks each
    // file against its digest as it is read.
    const files = await readPluginFiles({ payload, name });

    return { name, version, action: 'installed', fileCount: files.length, files };
}

// The edit that names the plugins' resources in every environment, or null for a project with no Cloudflare config.
async function planCloudflareConfig({ projectDirectory, fileSystem, parseJsonc, resources }) {
    const filepath = path.join(projectDirectory, CLOUDFLARE_CONFIG_FILE_NAME);
    const text = await readTextFileIfPresent(fileSystem, filepath);

    if (text === null) {
        return null;
    }

    const planned = planResourceConfig({ text, filepath, parseJsonc, resources });
    const environments = parseJsonc(planned.text)?.environments;

    return {
        filepath,
        text: planned.text,
        changes: planned.changes,
        warnings: planned.warnings,
        environments: isObjectNotNull(environments) && !Array.isArray(environments) ? Object.keys(environments) : [],
    };
}

// What the plugins of this install declare in the planned installation,
// whether this run installs them or the project had them.
function listDeclarations(installation, names) {
    const isOwned = ({ owner }) => names.includes(owner);

    // A project whose core predates D1 databases, R2 buckets, or migrations
    // resolves no such list.
    return {
        cloudflare: {
            kvNamespaces: (installation.kvNamespaces ?? []).filter(isOwned).map(({ owner, config }) => ({ owner, config })),
            d1Databases: (installation.d1Databases ?? []).filter(isOwned).map(({ owner, config }) => ({ owner, config })),
            r2Buckets: (installation.r2Buckets ?? []).filter(isOwned).map(({ owner, configMap, shared }) => {
                return { owner, configMap, shared: [ ...shared ] };
            }),
            durableObjects: (installation.durableObjects ?? []).filter(isOwned).map(({ owner, className, config }) => {
                return { owner, className, config };
            }),
        },
        secrets: (installation.secrets ?? []).filter(isOwned).map(({ owner, name, required, description }) => {
            return { owner, name, required, description };
        }),
        migrations: (installation.migrations ?? []).filter(isOwned).map(({ owner, id }) => ({ owner, id })),
    };
}

function createNotInstallableError({ plugin, installing, projectVersion, cause }) {
    // A validation error lists its problems. Any other project error has
    // one: its message.
    const problems = Array.isArray(cause.errors) && cause.errors.length > 0
        ? readValidationProblems(cause)
        : [ { message: cause.message, source: null } ];

    return new PluginNotInstallableError(
        `This project's Kixx (version ${ projectVersion }) can't take the "${ plugin }" plugin, so nothing was `
        + `written. Its own check of the installation with the plugin added found:\n\n${ describeProblems(cause, problems) }\n`,
        {
            plugin,
            plugins: installing.map(({ name }) => name),
            kixxVersion: projectVersion,
            problems,
        },
        { cause },
    );
}

// One line per problem, under what they are problems of. A validation
// error's message is that heading, then its problems joined on one line.
function describeProblems(cause, problems) {
    const joined = `: ${ problems.map(({ message }) => message).join('; ') }`;

    if (!cause.message.endsWith(joined)) {
        return cause.message;
    }

    const heading = cause.message.slice(0, cause.message.length - joined.length);

    return [ `${ heading }:`, ...problems.map(({ message }) => `  - ${ message }`) ].join('\n');
}

// Commands to copy. This module runs none of them.
function listNextSteps({ plugin, isInstall, changed, config, declared }) {
    const steps = [];
    const { kvNamespaces, d1Databases, r2Buckets } = declared.cloudflare;
    const resources = [ ...kvNamespaces, ...d1Databases, ...r2Buckets ];

    const placeholders = (config?.changes ?? []).filter(({ value }) => !isRecordedName(value));

    if (placeholders.length > 0) {
        steps.push(formatStep(
            `Replace each placeholder name in ${ CLOUDFLARE_CONFIG_FILE_NAME } with the name the resource has, or will `
            + 'have, on Cloudflare',
            placeholders.map(({ environment, path: memberPath }) => `environments.${ environment }.${ memberPath }`),
        ));
    }

    if (config && resources.length > 0 && config.environments.length > 0) {
        steps.push(formatStep(
            `Create the Cloudflare resources ${ describeOwners(resources, 'declares', 'declare') }, in each environment`,
            config.environments.map((environment) => `kixx-dev cloudflare provision -e ${ environment }`),
        ));
    }

    // Required ones first: without one of them the app does not start.
    const required = declared.secrets.filter((secret) => secret.required !== false);
    const optional = declared.secrets.filter((secret) => secret.required === false);

    // Only a Worker takes a secret from a command. A Node.js or Deno host
    // reads its secrets file.
    const toLine = ({ name }) => (config ? `kixx-dev secrets set -e <environment> ${ name }` : name);

    if (required.length > 0) {
        steps.push(formatStep(
            `Give every environment a value for each secret ${ describeOwners(required, 'requires', 'require') }`
            + (config
                ? '. On a Node.js or Deno host it goes in .env.<environment>.secrets. On Cloudflare, this sets it on the Worker'
                : ', in its .env.<environment>.secrets file'),
            required.map(toLine),
        ));
    }

    if (optional.length > 0) {
        steps.push(formatStep(
            `Set the optional secrets ${ describeOwners(optional, 'declares', 'declare') }, in the environments that `
            + (config
                ? 'use them. On a Node.js or Deno host one goes in .env.<environment>.secrets. On Cloudflare, this sets one on the Worker'
                : 'use them, in .env.<environment>.secrets'),
            optional.map(toLine),
        ));
    }

    if (changed.length > 0) {
        steps.push(formatStep('Commit the changes', [
            `git add ${ changed.join(' ') }`,
            `git commit -m "${ isInstall ? `Add the ${ plugin } plugin` : `Update the project for the ${ plugin } plugin` }"`,
        ]));
    }

    if (declared.migrations.length > 0) {
        steps.push(formatStep(
            `Run the migrations ${ describeOwners(declared.migrations, 'declares', 'declare') } in each environment, `
            + 'after its code is deployed. The first command lists them, and each of the others runs one batch of a migration',
            [
                'kixx-dev admin migrations -e <environment>',
                ...declared.migrations.map(({ id }) => `kixx-dev admin migrations -e <environment> --run ${ id }`),
            ],
        ));
    }

    return steps;
}

// Provisioning creates no Durable Object class, so this is a note, not a
// step.
function describeDurableObjects(durableObjects) {
    if (durableObjects.length === 0) {
        return [];
    }

    const classNames = joinNames(durableObjects.map(({ className }) => className));

    return [
        `Cloudflare creates the Durable Object ${ durableObjects.length === 1 ? 'class' : 'classes' } ${ classNames } `
        + 'the first time an environment is deployed with the plugin. There is nothing to provision for it.',
    ];
}

// "the doc-store plugin declares", or "the doc-store and notes plugins
// declare", for the plugins that own the given declarations.
function describeOwners(declarations, singular, plural) {
    const owners = [ ...new Set(declarations.map(({ owner }) => owner)) ];

    return owners.length === 1
        ? `the ${ owners[0] } plugin ${ singular }`
        : `the ${ joinNames(owners) } plugins ${ plural }`;
}

function readManifestText(name, files) {
    const manifestPath = `${ PLUGINS_DIRECTORY }/${ name }/${ MANIFEST_FILE_NAME }`;

    // The payload lists a plugin by this file, so it is there.
    return new TextDecoder().decode(files.find((file) => file.path === manifestPath).bytes);
}

// Whether anything is at a path: a file, a directory, or a link, which is
// not followed, so a link that points nowhere counts too.
async function exists(fileSystem, filepath) {
    try {
        await fileSystem.lstat(filepath);
        return true;
    } catch (cause) {
        if (cause.code === 'ENOENT') {
            return false;
        }

        throw cause;
    }
}
