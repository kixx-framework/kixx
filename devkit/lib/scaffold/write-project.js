import path from 'node:path';

import { CLOUDFLARE_CONFIG_FILE_NAME } from '../config-file-names.js';
import { PROJECT_SETTINGS_PATH, serializeProjectSettings } from '../environments/project-settings.js';
import { DEFAULT_ENVIRONMENT, DEFAULT_ENVIRONMENT_BRANCH } from '../environments/resolve-environment.js';
import defaultFileSystem from '../file-system.js';
import { LOCKFILE_NAME, createLockfile, serializeLockfile } from '../lockfile/lockfile.js';
import { resolvePluginClosure } from '../plugins/plugin-closure.js';
import { readPluginFiles } from '../plugins/plugin-files.js';
import { listPluginResources, planResourceConfig } from '../plugins/resource-config.js';
import defaultLoadProjectTooling from '../project/load-project-tooling.js';
import UsageError from '../usage-error.js';
import { PROJECT_NAME_PATTERN } from './project-name.js';

/**
 * The one project writer (A-ONE-WRITER). `kixx-dev new`,
 * `tools/build-project.js`, and the test-app builder all write projects
 * with it, so tests and CI check what `new` writes.
 * @module write-project
 */

/**
 * The target directory of a new project holds something.
 */
export class DirectoryNotEmptyError extends UsageError {
    static code = 'DirectoryNotEmpty';
}

// The skeleton files a project that doesn't target Cloudflare leaves out
// (OP1). Every project gets the Node.js shell, which `kixx-dev dev` runs.
const CLOUDFLARE_ONLY_FILES = Object.freeze([ 'cloudflare-server.js', 'cloudflare-config.jsonc' ]);

// What a project takes from its theme, each at the same path at the
// project root (THM-2). The rest of a theme, such as its README, stays.
const THEME_CONTENT_DIRECTORIES = Object.freeze([ 'pages', 'templates', 'static-assets', 'public' ]);

// Where a Cloudflare project names its resources. A plugin's KV namespaces
// and D1 databases are named here for every environment.

// Empty and git-ignored: development secrets go here, never in a tracked
// file (SCAF-8).
const DEVELOPMENT_SECRETS_FILE = '.env.development.secrets';

// What a new project's `.kixx/config.json` records: production deploys main
// (GIT-2). The file is tracked; git ignores the rest of `.kixx/` (CLI-9).
const PROJECT_SETTINGS = Object.freeze({
    app: { environments: { [DEFAULT_ENVIRONMENT]: { branch: DEFAULT_ENVIRONMENT_BRANCH } } },
});

/**
 * Each substituted skeleton file and its replacements (A-SUBST). Each
 * `from` must occur exactly once in its file. A pattern matches a whole
 * line, so a checkout with CRLF line endings matches too.
 * @param {string} name - The project name.
 * @returns {Object<string, Array<[string|RegExp, string]>>}
 */
export function skeletonSubstitutions(name) {
    return {
        'README.md': [
            [ /^# kixx-app(?=\r?$)/m, `# ${ name }` ],
        ],
        'node-config.jsonc': [
            [ '"name": "kixx-app"', `"name": "${ name }"` ],
        ],
        'cloudflare-config.jsonc': [
            [ '"name": "kixx-app"', `"name": "${ name }"` ],
            [ 'replace-with-worker-name', name ],
            [ 'replace-with-key-value-namespace-name', `${ name }-key-value-store` ],
            [ 'replace-with-content-namespace-name', `${ name }-content-store` ],
        ],
        'virtual-hosts.js': [
            [ 'name: \'kixx-app\'', `name: '${ name }'` ],
        ],
    };
}

/**
 * Resolves when `directory` doesn't exist or is empty, so a new project may
 * be written there.
 * @param {string} directory - Absolute path.
 * @param {Object} [options]
 * @param {import('../file-system.js').FileSystem} [options.fileSystem]
 * @returns {Promise<void>}
 * @throws {DirectoryNotEmptyError} When the directory holds anything.
 * @throws {UsageError} When the path is a file.
 */
export async function checkTargetDirectory(directory, options) {
    const { fileSystem = defaultFileSystem } = options ?? {};

    let entries;

    try {
        entries = await fileSystem.readDirectory(directory);
    } catch (cause) {
        if (cause.code === 'ENOENT') {
            return;
        }

        if (cause.code === 'ENOTDIR') {
            throw new UsageError(`Can't write a project to ${ directory }: it is a file. Choose a directory.`);
        }

        throw cause;
    }

    if (entries.length > 0) {
        throw new DirectoryNotEmptyError(
            `Can't write a project to ${ directory }: the directory isn't empty. Choose a new or empty directory.`,
        );
    }
}

/**
 * Writes a complete project from the payload into `targetDirectory`, which
 * must exist (empty, or holding only a builder's marker). It never deletes.
 *
 * In order: the skeleton for the chosen targets, with its names substituted
 * and `gitignore` written as `.gitignore`; core at `kixx/`; each plugin in
 * `plugins` and the plugins it depends on, at `plugins/<name>/`; the
 * theme's content directories at the project root; an empty
 * `.env.development.secrets`; `.kixx/config.json`, which maps `production`
 * to `main`; the `overlays` callback; the names of those plugins'
 * Cloudflare resources, in every environment of `cloudflare-config.jsonc`;
 * the generated files, by the new project's own tooling (A-GEN); and
 * `kixx.lock.json`, last, so it hashes what is on disk, overlays included.
 *
 * @param {Object} options
 * @param {import('../payload/directory-payload.js').Payload} options.payload
 * @param {string} options.targetDirectory - Absolute path.
 * @param {string} options.name - The project name; see `project-name.js`.
 * @param {{ cloudflare: boolean }} options.targets - Node.js is always written (OP1).
 * @param {string} options.theme - A theme in the payload, such as `2027`.
 * @param {string[]} [options.plugins] - Plugins of the payload to install, with their dependencies. Default: none.
 * @param {function(string): Promise<void>} [options.overlays] - Runs with the target directory after the payload copy and before generation.
 * @param {Function} [options.loadProjectTooling] - Defaults to `lib/project/load-project-tooling.js`.
 * @param {import('../file-system.js').FileSystem} [options.fileSystem]
 * @returns {Promise<{ files: string[], warnings: string[] }>} `files`: sorted POSIX paths of every file this function wrote (not the overlays' files). `warnings`: one for each resource name written as a placeholder, because an environment records no Worker name; none without plugins.
 * @throws {UsageError} When the theme or a plugin isn't in the payload, a plugin's dependency is nowhere, or `cloudflare-config.jsonc` can't take a plugin's resource names.
 * @throws {Error} When a substitution doesn't match exactly once: the skeleton changed.
 */
export async function writeProject(options) {
    const {
        payload,
        targetDirectory,
        name,
        targets,
        theme,
        plugins = [],
        overlays,
        loadProjectTooling = defaultLoadProjectTooling,
        fileSystem = defaultFileSystem,
    } = options ?? {};

    if (typeof name !== 'string' || !PROJECT_NAME_PATTERN.test(name)) {
        throw new Error(`writeProject() needs a project name matching ${ PROJECT_NAME_PATTERN }, not ${ JSON.stringify(name) }`);
    }

    const themes = await payload.listThemes();

    if (!themes.includes(theme)) {
        throw new UsageError(`There is no theme "${ theme }". Choose one of: ${ themes.join(', ') }.`);
    }

    // Refuses a plugin the payload lacks before anything is written.
    const installed = await resolvePluginClosure({ payload, names: plugins });

    const written = [];

    const write = async (projectPath, bytes) => {
        await fileSystem.writeBinaryFile(path.join(targetDirectory, ...projectPath.split('/')), bytes);
        written.push(projectPath);
    };

    // 1. The skeleton.
    const substitutions = skeletonSubstitutions(name);

    for (const logicalPath of await payload.listFiles('skeleton/')) {
        const skeletonPath = logicalPath.slice('skeleton/'.length);

        if (!targets?.cloudflare && CLOUDFLARE_ONLY_FILES.includes(skeletonPath)) {
            continue;
        }

        let bytes = await payload.readFile(logicalPath);

        if (Object.hasOwn(substitutions, skeletonPath)) {
            bytes = substitute(bytes, skeletonPath, substitutions[skeletonPath]);
        }

        // The skeleton keeps its .gitignore as `gitignore`: a real one would
        // act on the repository it lives in, and packages leave one out.
        await write(skeletonPath === 'gitignore' ? '.gitignore' : skeletonPath, bytes);
    }

    // 2. Core.
    for (const logicalPath of await payload.listFiles('kixx/')) {
        await write(logicalPath, await payload.readFile(logicalPath));
    }

    // 3. The plugins, dependencies first. The core preset has none.
    for (const plugin of installed) {
        for (const file of await readPluginFiles({ payload, name: plugin.name })) {
            await write(file.path, file.bytes);
        }
    }

    // 4. The theme's content.
    const themePrefix = `themes/${ theme }/`;

    for (const logicalPath of await payload.listFiles(themePrefix)) {
        const projectPath = logicalPath.slice(themePrefix.length);

        if (THEME_CONTENT_DIRECTORIES.includes(projectPath.split('/')[0])) {
            await write(projectPath, await payload.readFile(logicalPath));
        }
    }

    // 5. An empty development secrets file.
    await write(DEVELOPMENT_SECRETS_FILE, new Uint8Array(0));

    // 6. The project's settings. The payload reader skips every name that
    // starts with a dot, so the file can't come from the skeleton.
    await write(PROJECT_SETTINGS_PATH, new TextEncoder().encode(serializeProjectSettings(PROJECT_SETTINGS)));

    // 7. The caller's own files.
    if (overlays) {
        await overlays(targetDirectory);
    }

    const { tooling, createProjectFileSystem } = await loadProjectTooling(targetDirectory);

    // 8. The names of the plugins' Cloudflare resources. After the
    // overlays, so a config file an overlay replaced gets them too. A
    // project with no plugins reads no installation.
    let warnings = [];

    if (installed.length > 0 && targets?.cloudflare) {
        warnings = await writeResourceNames({
            targetDirectory,
            owners: installed.map((plugin) => plugin.name),
            tooling,
            projectFileSystem: createProjectFileSystem(targetDirectory),
            fileSystem,
        });
    }

    // 9. The generated files, by the project's own generator, as
    // `kixx-dev generate` writes them.
    const generated = await tooling.writeProjectFiles({ fileSystem: createProjectFileSystem(targetDirectory) });

    written.push(...generated);

    // 10. The lockfile, over what is on disk now.
    const lockfile = await createLockfile({ directory: targetDirectory, fileSystem });
    await write(LOCKFILE_NAME, new TextEncoder().encode(serializeLockfile(lockfile)));

    return { files: [ ...new Set(written) ].sort(), warnings };
}

// Adds the name of each KV namespace, D1 database, and R2 bucket the plugins
// declare to every environment of the project's Cloudflare config, as
// `kixx-dev add` does for a plugin installed later. A name the file already
// has is kept. Resolves the plan's warnings.
async function writeResourceNames({ targetDirectory, owners, tooling, projectFileSystem, fileSystem }) {
    const filepath = path.join(targetDirectory, CLOUDFLARE_CONFIG_FILE_NAME);
    const installation = await tooling.readInstallation({ fileSystem: projectFileSystem });
    const text = await fileSystem.readFile(filepath);

    const planned = planResourceConfig({
        text,
        filepath,
        parseJsonc: tooling.parseJsonc,
        resources: listPluginResources(installation, owners),
    });

    if (planned.text !== text) {
        await fileSystem.writeFile(filepath, planned.text);
    }

    return planned.warnings;
}

function substitute(bytes, skeletonPath, replacements) {
    let text = new TextDecoder().decode(bytes);

    for (const [ from, to ] of replacements) {
        const count = from instanceof RegExp
            ? [ ...text.matchAll(new RegExp(from.source, `${ from.flags }g`)) ].length
            : text.split(from).length - 1;

        if (count !== 1) {
            const described = from instanceof RegExp ? String(from) : JSON.stringify(from);

            throw new Error(
                `The skeleton's ${ skeletonPath } must hold ${ described } exactly once, and holds it ${ count } times`,
            );
        }

        text = text.replace(from, () => to);
    }

    return new TextEncoder().encode(text);
}
