/**
 * Loads framework logic from the project's own copy of Kixx, at run time, so
 * one CLI version works across project versions (CLI-3).
 *
 * This is the only module of the devkit with a dynamic `import()`, and the
 * only way the devkit reaches code outside itself. It imports eleven of the
 * project's modules and nothing else, and never an entry point.
 * `test/import-hygiene.test.js` pins both.
 *
 * Three are core's tooling, imported for every command that declares
 * `requiresTooling`: `kixx/tooling/mod.js` and two adapter modules.
 *
 * Eight are imported only when a command asks, so a command that only reads
 * content can't fail on app code, and no command pays for what it doesn't
 * use:
 *
 * - `loadVirtualHosts()` imports `virtual-hosts.js`, which imports the routes
 *   modules. `routes` calls it.
 * - `loadApplication()` imports `node-registry.generated.js`, `app/app.js`,
 *   and core's `kixx/adapters/node/server/lib/build-node-application.js`.
 *   `render` calls it.
 * - `loadDeployKey()` imports core's `kixx/deploy-key/mod.js`.
 *   `deploy-key generate` calls it.
 * - `loadBuildId()` imports core's `kixx/utils/build-id.js`. `publish` calls
 *   it, and only when it is given `--build-id`.
 * - `loadConfigReader()` imports core's `kixx/config/read-config.js`, so the
 *   Cloudflare commands merge a config as the app does.
 * - `loadSecretNames()` imports core's `kixx/config/secrets-manifest.js`, for
 *   its `compareSecretNames()`.
 *
 * An error a project module throws while it loads is not wrapped: its stack
 * names the file and line.
 *
 * Classes loaded here are the project's, not the devkit's. Never use
 * `instanceof` on an error project code throws; match `error.name`.
 * @module load-project-tooling
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isFunction } from '../vendor/kixx-assert/mod.js';
import UsageError from '../usage-error.js';
import { UnsupportedProjectVersionError } from './project-version.js';


// POSIX paths from the project root.
const TOOLING_MODULE = 'kixx/tooling/mod.js';
const PROJECT_FILE_SYSTEM_MODULE = 'kixx/adapters/node/tooling/lib/project-file-system.js';
const CONTENT_SOURCE_MODULE = 'kixx/adapters/node/content-compiler/lib/file-system-content-source.js';

// Loaded only when a command calls loadVirtualHosts() or loadApplication().
const VIRTUAL_HOSTS_MODULE = 'virtual-hosts.js';
const NODE_REGISTRY_MODULE = 'node-registry.generated.js';
const APP_MODULE = 'app/app.js';
const BUILD_APPLICATION_MODULE = 'kixx/adapters/node/server/lib/build-node-application.js';

// Loaded only when a command calls loadDeployKey(). It is not part of the
// tooling entry, and it is in every project this kixx-dev supports.
const DEPLOY_KEY_MODULE = 'kixx/deploy-key/mod.js';

// Loaded only when a command calls loadBuildId(). Also outside the tooling
// entry, and in every project this kixx-dev supports.
const BUILD_ID_MODULE = 'kixx/utils/build-id.js';

// Loaded only when a command calls loadConfigReader() or loadSecretNames().
// Both modules, with these exports, are in 7.0.0-alpha.2.
const READ_CONFIG_MODULE = 'kixx/config/read-config.js';
const SECRETS_MANIFEST_MODULE = 'kixx/config/secrets-manifest.js';

/**
 * Every export of the project's `kixx/tooling/mod.js` the devkit calls. A
 * project whose tooling lacks one is refused before any command runs.
 * @type {ReadonlyArray<string>}
 */
export const REQUIRED_TOOLING_EXPORTS = Object.freeze([
    'writeProjectFiles',
    'parseSecretsManifest',
    'compileProjectContent',
    'describeVirtualHosts',
    'readInstallation',
    'listPluginContentRoots',
    'createPathClassifier',
    'parseJsonc',
    'serializeContentObject',
    'parseGitLsTree',
    'computeCodeFingerprint',
    'isValidGitObjectId',
    'renderProjectFiles',
]);


/**
 * @typedef {Object} ProjectTooling
 * @property {Object} tooling - The project's `kixx/tooling/mod.js` namespace
 * @property {function(string): Object} createProjectFileSystem - File access for the generator, rooted at a project directory
 * @property {function(string): Object} createFileSystemContentSource - Content access for the compiler, rooted at a project directory
 * @property {function(): Promise<Array<Object>>} loadVirtualHosts - Imports the project's `virtual-hosts.js` and resolves its default export
 * @property {function(): Promise<Readonly<ProjectApplication>>} loadApplication - Imports the project's registry, its app, and core's build step
 * @property {function(): Promise<Readonly<{generateDeployKey: function(): Promise<{key: string, hash: string}>}>>} loadDeployKey - Imports core's deploy key module
 * @property {function(): Promise<Readonly<{isValidBuildId: function(*): boolean}>>} loadBuildId - Imports core's build id module: the rule a server checks its own `BUILD_ID` with
 * @property {function(): Promise<Readonly<{readConfig: function(Object, string, Object=): Object}>>} loadConfigReader - Imports core's config reader
 * @property {function(): Promise<Readonly<{compareSecretNames: function(Object): {missing: string[], extra: string[]}}>>} loadSecretNames - Imports core's secret name comparison
 */

/**
 * @typedef {Object} ProjectApplication
 * @property {Object} registry - The project's `node-registry.generated.js` namespace
 * @property {Object} app - The project's `app/app.js` namespace
 * @property {function(Object): Promise<Object>} buildNodeApplication - Core's build step: boots the application without serving it
 */

/**
 * Imports the project's tooling modules.
 * @param {string} projectDirectory - Absolute path of the project
 * @param {Object} [options]
 * @param {function(string): Promise<Object>} [options.importModule] - Imports a module by file URL; a test passes a fake
 * @returns {Promise<Readonly<ProjectTooling>>}
 * @throws {UnsupportedProjectVersionError} When a core module is missing, or lacks an export the devkit calls
 */
export default async function loadProjectTooling(projectDirectory, options) {
    const { importModule = importByUrl } = options ?? {};

    // Imports one module of the project by file URL. `describeMissing` makes
    // the error for a file that isn't there.
    const load = async (modulePath, describeMissing = describeMissingCoreModule) => {
        const filepath = path.join(projectDirectory, ...modulePath.split('/'));

        // Checked before importing so a missing file is told apart from a
        // module that fails to load, on every runtime.
        if (!await isFile(filepath)) {
            throw describeMissing(modulePath, filepath);
        }

        return await importModule(pathToFileURL(filepath).href);
    };

    const tooling = await load(TOOLING_MODULE);
    const projectFileSystemModule = await load(PROJECT_FILE_SYSTEM_MODULE);
    const contentSourceModule = await load(CONTENT_SOURCE_MODULE);

    for (const name of REQUIRED_TOOLING_EXPORTS) {
        assertExport(tooling, name, TOOLING_MODULE);
    }

    assertExport(projectFileSystemModule, 'createProjectFileSystem', PROJECT_FILE_SYSTEM_MODULE);
    assertExport(contentSourceModule, 'createFileSystemContentSource', CONTENT_SOURCE_MODULE);

    async function loadVirtualHosts() {
        const virtualHostsModule = await load(VIRTUAL_HOSTS_MODULE, describeMissingProjectFile);
        return virtualHostsModule.default;
    }

    async function loadApplication() {
        const registry = await load(NODE_REGISTRY_MODULE, describeMissingGeneratedFile);
        const app = await load(APP_MODULE, describeMissingProjectFile);
        const buildModule = await load(BUILD_APPLICATION_MODULE);

        assertExport(buildModule, 'buildNodeApplication', BUILD_APPLICATION_MODULE);

        return Object.freeze({
            registry,
            app,
            buildNodeApplication: buildModule.buildNodeApplication,
        });
    }

    async function loadDeployKey() {
        const deployKeyModule = await load(DEPLOY_KEY_MODULE);

        assertExport(deployKeyModule, 'generateDeployKey', DEPLOY_KEY_MODULE);

        return Object.freeze({ generateDeployKey: deployKeyModule.generateDeployKey });
    }

    async function loadBuildId() {
        const buildIdModule = await load(BUILD_ID_MODULE);

        assertExport(buildIdModule, 'isValidBuildId', BUILD_ID_MODULE);

        return Object.freeze({ isValidBuildId: buildIdModule.isValidBuildId });
    }

    async function loadConfigReader() {
        const readConfigModule = await load(READ_CONFIG_MODULE);

        assertExport(readConfigModule, 'readConfig', READ_CONFIG_MODULE);

        return Object.freeze({ readConfig: readConfigModule.readConfig });
    }

    async function loadSecretNames() {
        const secretsManifestModule = await load(SECRETS_MANIFEST_MODULE);

        assertExport(secretsManifestModule, 'compareSecretNames', SECRETS_MANIFEST_MODULE);

        return Object.freeze({ compareSecretNames: secretsManifestModule.compareSecretNames });
    }

    return Object.freeze({
        tooling,
        createProjectFileSystem: projectFileSystemModule.createProjectFileSystem,
        createFileSystemContentSource: contentSourceModule.createFileSystemContentSource,
        loadVirtualHosts,
        loadApplication,
        loadDeployKey,
        loadBuildId,
        loadConfigReader,
        loadSecretNames,
    });
}

function describeMissingCoreModule(modulePath, filepath) {
    return new UnsupportedProjectVersionError(
        `The project's Kixx is missing ${ modulePath } (looked for ${ filepath }). `
        + 'This kixx-dev needs it. Restore or upgrade the project\'s kixx/ directory.',
    );
}

function describeMissingProjectFile(modulePath, filepath) {
    return new UsageError(
        `The project has no ${ modulePath } (looked for ${ filepath }). `
        + 'This command loads it to read the project\'s app. Restore the file and try again.',
    );
}

function describeMissingGeneratedFile(modulePath, filepath) {
    return new UsageError(
        `The project has no ${ modulePath } (looked for ${ filepath }). `
        + 'It is a generated file. Run "kixx-dev generate" to write it, and try again.',
    );
}

function importByUrl(url) {
    return import(url);
}

function assertExport(mod, name, modulePath) {
    if (!isFunction(mod?.[name])) {
        throw new UnsupportedProjectVersionError(
            `The project's ${ modulePath } does not export ${ name }(), which this kixx-dev needs. `
            + 'Upgrade the project\'s Kixx, or install an older kixx-dev.',
        );
    }
}

async function isFile(filepath) {
    try {
        const stats = await fsp.stat(filepath);
        return stats.isFile();
    } catch {
        return false;
    }
}
