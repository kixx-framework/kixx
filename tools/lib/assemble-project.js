// Builds a complete Kixx project in a directory with the same writer
// `kixx-dev new` uses (devkit/lib/scaffold/write-project.js): the project
// skeleton with its names substituted, core as kixx/, optional plugins, the
// 2027 Theme's content, an empty .env.development.secrets,
// .kixx/config.json, optional overlays and the files they import, the
// generated files, and kixx.lock.json.
// assembleTestApp() builds the integration suite's test app the same way.
//
// The skeleton, core, plugins, and theme are always this repository's, read
// through the devkit's source payload: they are not options. Tools may
// import the devkit (A-ONE-WRITER); core may not.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { OperationalError } from '../../kixx/errors/mod.js';
import { locatePayload } from '../../devkit/lib/payload/locate-payload.js';
import loadProjectTooling from '../../devkit/lib/project/load-project-tooling.js';
import { deriveProjectName } from '../../devkit/lib/scaffold/project-name.js';
import { writeProject } from '../../devkit/lib/scaffold/write-project.js';
import { readImportGraph } from './import-graph.js';


const REPOSITORY_DIRECTORY = fileURLToPath(new URL('../../', import.meta.url));
const CORE_DIRECTORY = path.join(REPOSITORY_DIRECTORY, 'kixx');

// Written at the root of every directory this module builds. A directory
// that holds it may be replaced. Any other directory that isn't empty is
// never touched.
export const MARKER_FILE_NAME = '.kixx-assembled';

const MARKER_TEXT = 'Built by tools/lib/assemble-project.js. The next build replaces this whole directory.\n';


/**
 * Builds a project in targetDirectory, replacing a project built there
 * before. It targets Cloudflare and Node.js, with the 2027 Theme.
 *
 * @param {Object} options
 * @param {string} options.targetDirectory - Absolute path. It must not exist, be empty, or hold the marker file of an earlier build.
 * @param {string} [options.name] - The project name. Defaults to one derived from the directory's basename, as `kixx-dev new` derives it.
 * @param {string[]} [options.plugins] - Plugins of this repository to install with their dependencies, as `kixx-dev add` installs them. Default: none.
 * @param {Array<{from: string, to: string}>} [options.overlays] - Files or directories to copy over the skeleton and theme, in order, before the files are generated. `from` is an absolute path. `to` is a POSIX path relative to the target. A later file replaces an earlier one.
 * @param {string[]} [options.closureEntries] - Absolute paths of files in this repository to copy with everything they import.
 * @returns {Promise<string[]>} Every file written, as sorted POSIX paths relative to the target
 * @throws {OperationalError} When the target can't be replaced, the name is invalid, or an import can't be resolved
 */
export async function assembleProject(options) {
    const { targetDirectory, name, plugins = [], overlays = [], closureEntries = [] } = options ?? {};

    if (typeof targetDirectory !== 'string' || !path.isAbsolute(targetDirectory)) {
        throw new OperationalError('Can\'t build the project: the target directory must be an absolute path.');
    }

    // Before the target is touched, so a bad name never costs an earlier
    // build.
    const projectName = name ?? deriveName(targetDirectory);

    await prepareTargetDirectory(targetDirectory);

    // The marker goes in first, so the next build may replace a build that
    // failed part way.
    await fsp.writeFile(path.join(targetDirectory, MARKER_FILE_NAME), MARKER_TEXT);

    await writeProject({
        payload: await locatePayload(),
        targetDirectory,
        name: projectName,
        targets: { cloudflare: true },
        theme: '2027',
        plugins,
        loadProjectTooling,
        overlays: () => copyOverlays({ targetDirectory, overlays, closureEntries }),
    });

    // The target was empty, so everything in it now was written here.
    return listFiles(targetDirectory).map((filename) => filename.split(path.sep).join('/')).sort();
}

// Copies the overlays, then what they and the closure entries import from
// the rest of the repository, at their repository paths.
async function copyOverlays({ targetDirectory, overlays, closureEntries }) {
    // The plugins the writer installed from the payload, before any overlay
    // adds one of its own.
    const installedPluginDirectories = listPluginDirectories(targetDirectory);

    const overlaySourceFiles = [];

    for (const { from, to } of overlays) {
        await fsp.cp(from, path.join(targetDirectory, ...to.split('/')), { recursive: true });
        overlaySourceFiles.push(...listFiles(from).map((filename) => path.join(from, filename)));
    }

    // An overlay's own files are already in the target, at its `to`. What
    // they import from the rest of the repository is not.
    const entryFiles = [
        ...closureEntries,
        ...overlaySourceFiles.filter((filepath) => filepath.endsWith('.js')),
    ];

    for (const filepath of readImportClosure({ entryFiles })) {
        if (overlaySourceFiles.includes(filepath)) {
            continue;
        }

        const destination = path.join(targetDirectory, path.relative(REPOSITORY_DIRECTORY, filepath));

        // An installed plugin's files come from the payload alone. An import
        // that reaches one of them in the repository finds it installed.
        if (installedPluginDirectories.some((directory) => isInsideDirectory(directory, destination))) {
            continue;
        }

        await fsp.mkdir(path.dirname(destination), { recursive: true });
        await fsp.copyFile(filepath, destination);
    }
}

// The directories directly under the target's plugins/ that hold a
// plugin.json, as absolute paths.
function listPluginDirectories(targetDirectory) {
    const pluginsDirectory = path.join(targetDirectory, 'plugins');

    if (!fs.existsSync(pluginsDirectory)) {
        return [];
    }

    return fs.readdirSync(pluginsDirectory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(pluginsDirectory, entry.name))
        .filter((directory) => fs.existsSync(path.join(directory, 'plugin.json')));
}

// The devkit's name rule throws its own UsageError; a tool reports an
// OperationalError.
function deriveName(targetDirectory) {
    try {
        return deriveProjectName(targetDirectory);
    } catch (cause) {
        if (cause.name === 'UsageError') {
            throw new OperationalError(`Can't build the project: ${ cause.message }`, { cause });
        }

        throw cause;
    }
}

// The integration suite's test app: the skeleton, core, the theme, the admin,
// doc-store, job-queue, and object-store plugins, one test-only plugin that
// mounts the probe, and a second page.
const TEST_APP_DIRECTORY = path.join(REPOSITORY_DIRECTORY, 'test-app');
const TEST_APP_PLUGIN_NAME = 'integration-probe';

/**
 * Builds the integration suite's test app, named kixx-test-app, in
 * targetDirectory: a project with the admin, doc-store, job-queue, and
 * object-store plugins installed by the project writer, as `kixx-dev add`
 * installs them, the test-only integration-probe plugin, the probe and the suites it runs, the
 * test app's own Cloudflare config, to which the writer adds the names of
 * object-store's buckets, and its /about page. Everything else is what
 * `kixx-dev new` writes.
 *
 * @param {string} targetDirectory - As for assembleProject()
 * @returns {Promise<string[]>} Every file written, as sorted POSIX paths relative to the target
 * @throws {OperationalError} When the target can't be replaced, or an import can't be resolved
 */
export function assembleTestApp(targetDirectory) {
    return assembleProject({
        targetDirectory,
        name: 'kixx-test-app',
        // From the payload, so the probe's imports of them are their
        // installed files.
        plugins: [ 'admin', 'doc-store', 'job-queue', 'object-store' ],
        overlays: [
            {
                from: path.join(TEST_APP_DIRECTORY, TEST_APP_PLUGIN_NAME),
                to: `plugins/${ TEST_APP_PLUGIN_NAME }`,
            },
            // The test app's Cloudflare resources are its own.
            {
                from: path.join(TEST_APP_DIRECTORY, 'cloudflare-config.jsonc'),
                to: 'cloudflare-config.jsonc',
            },
            // A second page, rendered in the theme's base template. A new
            // project has only the theme's home page.
            {
                from: path.join(TEST_APP_DIRECTORY, 'pages', 'about'),
                to: 'pages/about',
            },
        ],
        // The plugin's imports reach both already. They are named so the
        // probe is in the build whatever the plugin imports.
        closureEntries: [
            path.join(TEST_APP_DIRECTORY, 'probe', 'probe-handler.js'),
            path.join(TEST_APP_DIRECTORY, 'probe', 'probe-suites.js'),
        ],
    });
}

/**
 * Follows static relative imports from the entry files and returns every
 * file reached outside core, the entry files included. Core is not read: a
 * built project already holds all of it.
 *
 * @param {Object} options
 * @param {string[]} options.entryFiles - Absolute paths
 * @param {string} [options.rootDirectory] - No import may leave it. Defaults to this repository.
 * @param {string} [options.coreDirectory] - Defaults to this repository's core.
 * @returns {string[]} Absolute paths
 * @throws {OperationalError} When an entry file doesn't exist, or an import leaves the root or names a file that doesn't exist
 */
export function readImportClosure(options) {
    const {
        entryFiles,
        rootDirectory = REPOSITORY_DIRECTORY,
        coreDirectory = CORE_DIRECTORY,
    } = options ?? {};

    for (const entryFile of entryFiles) {
        if (!fs.existsSync(entryFile)) {
            throw new OperationalError(`Can't build the project: ${ entryFile } doesn't exist.`);
        }
    }

    const resolve = (importer, specifier) => {
        const target = path.resolve(path.dirname(importer), specifier);

        if (!isInsideDirectory(rootDirectory, target)) {
            throw new OperationalError(
                `Can't build the project: ${ importer } imports "${ specifier }", which is outside ${ rootDirectory }.`,
            );
        }

        if (!fs.existsSync(target)) {
            throw new OperationalError(
                `Can't build the project: ${ importer } imports "${ specifier }", which doesn't exist.`,
            );
        }

        return target;
    };

    const isInsideCore = (filepath) => isInsideDirectory(coreDirectory, filepath);

    return readImportGraph(entryFiles, isInsideCore, resolve)
        .map(({ file }) => file)
        .filter((filepath) => !isInsideCore(filepath));
}

// Leaves an empty directory at the target. The marker is the whole check: a
// directory without it that holds anything is refused and left as it is.
async function prepareTargetDirectory(targetDirectory) {
    let names;

    try {
        names = await fsp.readdir(targetDirectory);
    } catch (cause) {
        if (cause.code === 'ENOENT') {
            await fsp.mkdir(targetDirectory, { recursive: true });
            return;
        }

        if (cause.code === 'ENOTDIR') {
            throw new OperationalError(`Can't build the project: ${ targetDirectory } is not a directory.`, { cause });
        }

        throw cause;
    }

    if (names.length === 0) {
        return;
    }

    if (!names.includes(MARKER_FILE_NAME)) {
        throw new OperationalError(
            `Can't build the project: ${ targetDirectory } isn't empty and wasn't built by this tool `
            + `(it has no ${ MARKER_FILE_NAME } file). Choose another directory, or remove it yourself.`,
        );
    }

    await fsp.rm(targetDirectory, { recursive: true, force: true });
    await fsp.mkdir(targetDirectory, { recursive: true });
}

// Every file under a directory, at any depth, as paths relative to it. A
// path that is a file gives one empty name: the file itself.
function listFiles(directoryOrFile) {
    if (!fs.statSync(directoryOrFile).isDirectory()) {
        return [ '' ];
    }

    return fs.readdirSync(directoryOrFile, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(directoryOrFile, path.join(entry.parentPath, entry.name)));
}

function isInsideDirectory(directory, filepath) {
    const relativePath = path.relative(directory, filepath);
    return !relativePath.startsWith('..') && !path.isAbsolute(relativePath);
}
