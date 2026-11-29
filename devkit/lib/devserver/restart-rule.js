import { createRestartTrigger, isPluginManifestPath } from './restart-trigger.js';


/**
 * Builds the project's path classifier from its manifests, with the
 * project's own Kixx. No app code is loaded: the manifests are read as data.
 *
 * @param {Object} args
 * @param {string} args.projectDirectory - The project directory
 * @param {Object} args.tooling - What the project tooling loader resolved
 * @returns {Promise<function(string): string>} Classifies a POSIX path relative to the project root
 * @throws {Error} The project's own error when a manifest is missing or invalid
 */
export async function loadPathClassifier({ projectDirectory, tooling }) {
    const { readInstallation, listPluginContentRoots, createPathClassifier } = tooling.tooling;

    const installation = await readInstallation({
        fileSystem: tooling.createProjectFileSystem(projectDirectory),
    });

    return createPathClassifier(listPluginContentRoots(installation));
}

/**
 * Builds the devserver's restart rule for a project, and keeps it current.
 *
 * The devserver's job is to stay up and show errors, so manifests that can't
 * be read never stop it: one line is logged and paths are classified with no
 * plugin content directories. That can only cause an extra restart, never a
 * missed one.
 *
 * @param {Object} args
 * @param {string} args.projectDirectory - The project directory
 * @param {Object} args.tooling - What the project tooling loader resolved
 * @param {function(string): void} args.log - Writes a devserver status line
 * @param {Array<string>} [args.ignoredDirectories] - POSIX directories relative to the project root that never restart the app
 * @param {Function} [args.loadClassifier] - Classifier loader, replaced in tests
 * @returns {Promise<{isRestartTrigger: function(string): boolean, onRestartTrigger: function(string): Promise<void>}>}
 *   `isRestartTrigger` judges a changed path. `onRestartTrigger` is told
 *   each path that was a trigger, and reads the manifests again after one of
 *   them changed; its promise never rejects.
 */
export async function createRestartRule(args) {
    const { projectDirectory, tooling, log, ignoredDirectories, loadClassifier = loadPathClassifier } = args;

    let classify;

    try {
        classify = await loadClassifier({ projectDirectory, tooling });
    } catch (cause) {
        log(
            `warning: could not read the project's manifests (${ firstLine(cause) }); ` +
            'treating every plugin file as code until they can be read',
        );

        classify = tooling.tooling.createPathClassifier([]);
    }

    // `isReloading` is set and cleared in step with the read loop. A loader
    // that throws synchronously ends the loop before `reloading` is
    // assigned, so the promise alone can't say whether a read is running.
    let isReloading = false;
    let reloading = null;
    let isStale = false;

    async function reloadUntilCurrent() {
        do {
            isStale = false;

            try {
                // eslint-disable-next-line no-await-in-loop
                classify = await loadClassifier({ projectDirectory, tooling });
            } catch (cause) {
                log(
                    `warning: could not read the project's manifests (${ firstLine(cause) }); ` +
                    'keeping the previous restart rule',
                );
            }
        } while (isStale);

        isReloading = false;
    }

    function onRestartTrigger(relativePath) {
        if (!isPluginManifestPath(relativePath)) {
            return Promise.resolve();
        }

        // One save arrives as several events. A change during a read means
        // that read may be out of date, so it runs once more.
        if (isReloading) {
            isStale = true;
            return reloading;
        }

        isReloading = true;
        reloading = reloadUntilCurrent();

        return reloading;
    }

    // The path is always judged by the classifier in hand, so a change is
    // never lost while the manifests are read again.
    const isRestartTrigger = createRestartTrigger({ classify: (path) => classify(path), ignoredDirectories });

    return { isRestartTrigger, onRestartTrigger };
}

// A manifest error lists every problem on its own line.
function firstLine(error) {
    return String(error?.message ?? error).split('\n')[0];
}
