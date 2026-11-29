import { isNonEmptyString } from '../vendor/kixx-assert/mod.js';


// Never read by a running server, wherever the classifier puts them.
const IGNORED_ROOT_DIRECTORIES = new Set([ 'data', 'tmp' ]);

const LOCK_FILE_NAME = 'kixx.lock.json';
const EXAMPLE_ENV_PREFIX = 'example.env';
const PLUGIN_MANIFEST_NAME = 'plugin.json';

// The one class of path a running server has loaded and won't read again.
const CODE = 'code';


/**
 * Builds the rule that decides whether a changed file should restart the
 * app server. A development server serves content from the working tree, so
 * only code restarts it. What is code is the project's own Kixx's call:
 * `classify` is the classifier from the project's tooling.
 *
 * On top of the classifier the rule ignores paths that never affect a
 * running server (dependencies, dot-directories, data, scratch files, the
 * lock file, example dotenv files, dot-files), and restarts for dotenv files.
 * It also ignores the app's data directories, where the server writes its
 * own stores, so a write never restarts it.
 *
 * @param {Object} args
 * @param {function(string): string} args.classify - Classifies a POSIX path relative to the project root; may throw for a path it refuses
 * @param {Array<string>} [args.ignoredDirectories] - POSIX directories relative to the project root whose files are never triggers, except dotenv files
 * @returns {function(string|null|undefined): boolean} Takes a path relative
 *   to the real project directory, as a recursive fs.watch() reports it, and
 *   returns true for a trigger. A missing path, or one the classifier
 *   refuses, counts as a trigger: a missed restart is worse than an extra one.
 */
export function createRestartTrigger({ classify, ignoredDirectories = [] }) {
    const ignoredPrefixes = ignoredDirectories.map((directory) => `${ directory.replace(/\/+$/, '') }/`);

    return function isRestartTrigger(relativePath) {
        if (!isNonEmptyString(relativePath)) {
            return true;
        }

        const segments = relativePath.replace(/\\/g, '/').split('/');
        const basename = segments.pop();

        if (segments.some((segment) => segment === 'node_modules' || segment.startsWith('.'))) {
            return false;
        }

        if (segments.length > 0 && IGNORED_ROOT_DIRECTORIES.has(segments[0])) {
            return false;
        }

        if (segments.length === 0 && (basename === LOCK_FILE_NAME || basename.startsWith(EXAMPLE_ENV_PREFIX))) {
            return false;
        }

        if (basename === '.env' || basename.startsWith('.env.')) {
            return true;
        }

        if (basename.startsWith('.')) {
            return false;
        }

        const posixPath = [ ...segments, basename ].join('/');

        if (ignoredPrefixes.some((prefix) => posixPath.startsWith(prefix))) {
            return false;
        }

        try {
            return classify(posixPath) === CODE;
        } catch {
            return true;
        }
    };
}

/**
 * Says whether a changed path is a plugin manifest, core's included. A
 * manifest declares the plugin's content directories, so the classifier is
 * rebuilt after one changes.
 *
 * @param {string|null|undefined} relativePath - Path as fs.watch() reports it
 * @returns {boolean}
 */
export function isPluginManifestPath(relativePath) {
    if (!isNonEmptyString(relativePath)) {
        return false;
    }

    return relativePath.replace(/\\/g, '/').split('/').pop() === PLUGIN_MANIFEST_NAME;
}
