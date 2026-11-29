/**
 * Stand-ins for the path classifier the devserver takes from a project's
 * tooling. The fake knows only enough to tell the classes apart:
 * `test/conformance/project-tooling.test.js` runs the restart rule with the
 * real one.
 */

const CONTENT_ROOTS = [ 'pages', 'templates', 'static-assets', 'public' ];
const AGENT_FILE_NAMES = [ 'AGENTS.md', 'CLAUDE.md' ];

/**
 * @param {Array<{pagesDirectory?: string}>} [contentRoots=[]] - Plugin content roots, as the project's tooling lists them
 * @returns {function(string): string} A classifier that throws for a path with an empty segment
 */
export function createPathClassifier(contentRoots = []) {
    const pluginDirectories = contentRoots.flatMap((root) => {
        return [ root.pagesDirectory, root.templatesDirectory, root.staticAssetsDirectory ].filter(Boolean);
    });

    return function classify(path) {
        const segments = path.split('/');
        const basename = segments[segments.length - 1];

        if (segments.includes('')) {
            throw new Error(`classifyPath: path ${ JSON.stringify(path) } must not have an empty segment`);
        }

        if (CONTENT_ROOTS.includes(segments[0]) || pluginDirectories.some((directory) => path.startsWith(`${ directory }/`))) {
            return 'content';
        }
        if (AGENT_FILE_NAMES.includes(basename) || (segments[0] === 'kixx' && segments[1] === 'agents')) {
            return 'agent';
        }
        if (segments[0] === 'test') {
            return 'test';
        }
        if (segments[0] === 'docs' || basename.endsWith('.md')) {
            return 'docs';
        }

        return 'code';
    };
}

/**
 * Stands in for what the tooling loader resolves, with the three exports
 * the devserver's restart rule calls.
 *
 * @param {Object} [options]
 * @param {Function} [options.readInstallation] - Resolves an installation, or rejects as unreadable manifests do
 * @returns {Object} The bag, with a `calls` list of every readInstallation() argument
 */
export function makeFakeDevTooling(options) {
    const calls = [];

    const readInstallation = options?.readInstallation ?? (async () => {
        return { contentRoots: [] };
    });

    return {
        calls,
        tooling: {
            async readInstallation(args) {
                calls.push(args);
                return await readInstallation(args);
            },
            listPluginContentRoots(installation) {
                return installation.contentRoots;
            },
            createPathClassifier,
        },
        createProjectFileSystem(projectDirectory) {
            return { projectDirectory };
        },
    };
}
