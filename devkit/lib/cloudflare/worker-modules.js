import path from 'node:path';
import defaultBundleModules from '../bundler/bundle-modules.js';
import defaultFileSystem from '../file-system.js';

/**
 * Worker entry module, relative to the project root.
 * @type {string}
 */
export const WORKER_ENTRY_FILE_NAME = 'cloudflare-server.js';

// Provided by the Workers runtime, so never packaged.
const WORKER_EXTERNALS = [ 'node:', 'cloudflare:' ];

/**
 * Turns a bundler result into the module list Cloudflare accepts, with
 * wrangler-style names. Owns the `./`
 * prefix translation: the bundler's key namespace is unchanged, and this is
 * the adapter boundary where target-specific naming belongs.
 * @module worker-modules
 */

/**
 * @typedef {Object} WorkerModule
 * @property {string} name - Module name with no `./` prefix, such as `cloudflare-server.js`.
 * @property {string} content - Module source, verbatim.
 */

/**
 * @param {Object} bundle - Bundler result.
 * @param {string} bundle.entry - Entry module key, `./`-prefixed.
 * @param {Map<string, { name: string, source: string }>} bundle.modules - Bundled modules, keyed the same way, in bundler emit order.
 * @returns {{ mainModule: string, modules: WorkerModule[] }} `mainModule` is the entry with no `./` prefix; `modules` keeps the bundler's emit order, entry first.
 * @throws {Error} When a module key does not start with `./`, meaning the bundler's documented contract changed.
 */
export function toWorkerModules(bundle) {
    const { entry, modules } = bundle;

    const workerModules = Array.from(modules.values()).map((mod) => ({
        name: stripPrefix(mod.name),
        content: mod.source,
    }));

    return {
        mainModule: stripPrefix(entry),
        modules: workerModules,
    };
}

/**
 * Bundles the static import graph rooted at `<project>/cloudflare-server.js`
 * into Cloudflare modules.
 * @param {Object} args - Options
 * @param {string} args.projectDirectory - Absolute project root
 * @param {import('../file-system.js').FileSystem} [args.fileSystem] - Filesystem adapter
 * @param {Function} [args.bundleModules] - Bundler, for tests
 * @returns {Promise<{ mainModule: string, modules: WorkerModule[] }>} Packaged modules
 * @throws {import('../bundler/bundle-error.js').default} When any reachable module cannot be bundled
 */
export async function packageWorkerModules(args) {
    const {
        projectDirectory,
        fileSystem = defaultFileSystem,
        bundleModules = defaultBundleModules,
    } = args ?? {};

    const bundle = await bundleModules({
        entryFilepath: path.join(projectDirectory, WORKER_ENTRY_FILE_NAME),
        externals: WORKER_EXTERNALS,
        fileSystem,
    });

    return toWorkerModules(bundle);
}

function stripPrefix(name) {
    if (!name.startsWith('./')) {
        throw new Error(`worker-modules: expected module key "${ name }" to start with "./"`);
    }

    return name.slice(2);
}
