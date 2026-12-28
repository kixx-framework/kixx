/**
 * A project's file access with an installation that is only planned laid
 * over it, so the project's own tooling can validate and render that
 * installation before anything on disk changes.
 *
 * It implements the file access a project's generator takes: `readTextFile`,
 * `listDirectories`, and `writeTextFile`. A planned plugin's manifest reads
 * as the text given for it, and its name is among the directories of
 * `plugins`. A hidden plugin's manifest reads as absent, and its name is
 * left out. Every other read goes to the project.
 * @module plugins/overlay-file-system
 */

const PLUGINS_DIRECTORY = 'plugins';
const MANIFEST_FILE_NAME = 'plugin.json';


/**
 * Lays planned plugins over a project's file access, and hides others.
 * @param {Object} args
 * @param {Object} args.fileSystem - The project's file access, from its `createProjectFileSystem()`
 * @param {Object<string, string>} [args.manifests] - The text of `plugin.json` for each plugin to show as installed, by plugin name
 * @param {string[]} [args.hidden] - The plugins to show as not installed
 * @returns {{ readTextFile: function(string): Promise<string|null>, listDirectories: function(string): Promise<string[]>, writeTextFile: function(): Promise<never> }} For planning only: a write rejects
 */
export function createOverlayFileSystem(args) {
    const { fileSystem, manifests = {}, hidden = [] } = args ?? {};

    const manifestPath = (name) => `${ PLUGINS_DIRECTORY }/${ name }/${ MANIFEST_FILE_NAME }`;

    // By the path the generator reads each manifest at.
    const planned = new Map(Object.entries(manifests).map(([ name, text ]) => [ manifestPath(name), text ]));
    const absent = new Set(hidden.map(manifestPath));

    return {
        async readTextFile(pathname) {
            if (absent.has(pathname)) {
                return null;
            }

            if (planned.has(pathname)) {
                return planned.get(pathname);
            }

            return await fileSystem.readTextFile(pathname);
        },

        async listDirectories(pathname) {
            const names = await fileSystem.listDirectories(pathname);

            if (pathname !== PLUGINS_DIRECTORY) {
                return names;
            }

            const shown = new Set([ ...names, ...Object.keys(manifests) ]);

            for (const name of hidden) {
                shown.delete(name);
            }

            // By code unit, as the generator requires of every listing.
            return [ ...shown ].sort();
        },

        async writeTextFile(pathname) {
            throw new Error(`A planned installation is never written: refused to write ${ pathname }`);
        },
    };
}
