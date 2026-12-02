import path from 'node:path';
import { fileURLToPath } from 'node:url';

import defaultFileSystem from '../file-system.js';
import { createDirectoryPayload } from './directory-payload.js';
import { PACKAGE_DIRECTORIES, PAYLOAD_FILE_SUFFIX, PAYLOAD_INDEX_PATH } from './payload-index.js';
import { createUrlPayload } from './url-payload.js';

// This module is lib/payload/locate-payload.js, so the devkit root is two
// directories up.
const DEVKIT_ROOT_FROM_MODULE = '../../';

/**
 * Finds this kixx-dev's payload (CLI-4, A5) and returns a reader over it.
 * Three places are tried, in order:
 *
 * 1. Source: kixx-dev runs from the Kixx monorepo. The devkit directory's
 *    parent holds `kixx/plugin.json`, `devkit/templates/project/`, and a
 *    `devkit/` whose real path is this devkit's. The real-path check means
 *    an npm install (`node_modules/kixx-dev/`) is never taken for the
 *    monorepo, even beside an installed `kixx` package. Source wins over a
 *    stale staged `payload/` in a checkout.
 * 2. Packed on disk: an npm install, or any file copy of the package, with
 *    `payload/index.json`. The directories are walked and the payload
 *    suffix is taken off each file's name; the index isn't read, because
 *    the files on disk are the package's own.
 * 3. Packed remote: kixx-dev loaded from an `https:` URL (JSR). The index
 *    is fetched, then each file, checked against its SHA-256.
 *
 * @param {Object} [options]
 * @param {URL|string} [options.moduleUrl] - Where this module was loaded from. Defaults to its own `import.meta.url`.
 * @param {import('../file-system.js').FileSystem} [options.fileSystem]
 * @param {Function} [options.fetch] - Defaults to `globalThis.fetch`.
 * @returns {Promise<import('./directory-payload.js').Payload>}
 * @throws {Error} When no payload is found. That is a packaging defect.
 */
export async function locatePayload(options) {
    const {
        moduleUrl = import.meta.url,
        fileSystem = defaultFileSystem,
        fetch: fetchImpl,
    } = options ?? {};

    const devkitUrl = new URL(DEVKIT_ROOT_FROM_MODULE, moduleUrl);

    if (devkitUrl.protocol === 'https:') {
        return createUrlPayload({ baseUrl: devkitUrl, fetch: fetchImpl });
    }

    if (devkitUrl.protocol !== 'file:') {
        throw new Error(
            `Can't find the kixx-dev payload: kixx-dev was loaded from ${ devkitUrl.href }, `
            + 'and only file: and https: locations are supported',
        );
    }

    const devkitDirectory = path.resolve(fileURLToPath(devkitUrl));
    const repositoryDirectory = path.dirname(devkitDirectory);

    if (await isSourceCheckout({ fileSystem, devkitDirectory, repositoryDirectory })) {
        return createDirectoryPayload({
            fileSystem,
            roots: {
                kixx: path.join(repositoryDirectory, 'kixx'),
                plugins: path.join(repositoryDirectory, 'plugins'),
                themes: path.join(repositoryDirectory, 'themes'),
                skeleton: path.join(repositoryDirectory, 'devkit', 'templates', 'project'),
            },
        });
    }

    const indexPath = path.join(devkitDirectory, ...PAYLOAD_INDEX_PATH.split('/'));

    if (await fileSystem.isFile(indexPath)) {
        const inPackage = (packageDirectory) => path.join(devkitDirectory, ...packageDirectory.split('/'));

        return createDirectoryPayload({
            fileSystem,
            fileSuffix: PAYLOAD_FILE_SUFFIX,
            roots: {
                kixx: inPackage(PACKAGE_DIRECTORIES.kixx),
                plugins: inPackage(PACKAGE_DIRECTORIES.plugins),
                themes: inPackage(PACKAGE_DIRECTORIES.themes),
                skeleton: inPackage(PACKAGE_DIRECTORIES.skeleton),
            },
        });
    }

    throw new Error(
        'Can\'t find the kixx-dev payload (core, plugins, themes, and the project skeleton). '
        + `Looked for a Kixx repository at ${ repositoryDirectory } and for ${ indexPath }. `
        + 'This kixx-dev install is incomplete: reinstall it.',
    );
}

async function isSourceCheckout({ fileSystem, devkitDirectory, repositoryDirectory }) {
    const siblingDevkit = path.join(repositoryDirectory, 'devkit');

    const found = await fileSystem.isFile(path.join(repositoryDirectory, 'kixx', 'plugin.json'))
        && await isDirectory(fileSystem, path.join(siblingDevkit, 'templates', 'project'));

    if (!found) {
        return false;
    }

    const [ siblingRealPath, devkitRealPath ] = await Promise.all([
        fileSystem.realpath(siblingDevkit),
        fileSystem.realpath(devkitDirectory),
    ]);

    return siblingRealPath === devkitRealPath;
}

async function isDirectory(fileSystem, filepath) {
    try {
        const stats = await fileSystem.stat(filepath);
        return stats.isDirectory();
    } catch (cause) {
        if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') {
            return false;
        }

        throw cause;
    }
}
