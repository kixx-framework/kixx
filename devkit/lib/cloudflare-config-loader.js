import path from 'node:path';
import { assertFunction, isObjectNotNull } from './vendor/kixx-assert/mod.js';
import defaultFileSystem from './file-system.js';
import UsageError from './usage-error.js';


export const CLOUDFLARE_CONFIG_FILE_NAME = 'cloudflare-config.jsonc';


/**
 * Reads and parses the project's `cloudflare-config.jsonc`. The file is data,
 * never executed, so the CLI needs no permission to run project code. The
 * JSONC parser is the project's own, from its tooling, so the CLI and the
 * app read the file the same way.
 * @param {string} projectDirectory - Directory containing cloudflare-config.jsonc
 * @param {Object} args
 * @param {function(string): *} args.parseJsonc - `parseJsonc` from the project's tooling
 * @param {import('./file-system.js').FileSystem} [args.fileSystem] - File system seam for tests
 * @returns {Promise<Object>} The parsed configuration object
 * @throws {UsageError} When the file is absent or unreadable, is not valid JSONC, is not an object, or lacks an `environments` object
 */
export async function loadCloudflareConfig(projectDirectory, args) {
    const { config } = await readCloudflareConfigFile(projectDirectory, args);
    return config;
}

/**
 * Like `loadCloudflareConfig()`, and also resolves the file's path and text,
 * for a caller that edits the file without re-serializing it.
 * @param {string} projectDirectory - Directory containing cloudflare-config.jsonc
 * @param {Object} args - As for `loadCloudflareConfig()`
 * @returns {Promise<{ filepath: string, text: string, config: Object }>}
 * @throws {UsageError} As `loadCloudflareConfig()` does
 */
export async function readCloudflareConfigFile(projectDirectory, args) {
    const { parseJsonc, fileSystem = defaultFileSystem } = args ?? {};

    assertFunction(parseJsonc, 'loadCloudflareConfig() requires parseJsonc');

    const filepath = path.resolve(projectDirectory, CLOUDFLARE_CONFIG_FILE_NAME);

    let source;

    try {
        source = await fileSystem.readFile(filepath);
    } catch (cause) {
        if (cause.code === 'ENOENT') {
            throw new UsageError(`Missing required Cloudflare configuration file: ${ filepath }`, { cause });
        }

        throw new UsageError(`Unable to read ${ filepath }: ${ cause.message }`, { cause });
    }

    let config;

    try {
        config = parseJsonc(source);
    } catch (cause) {
        throw new UsageError(`Unable to parse JSONC in ${ filepath }: ${ cause.message }`, { cause });
    }

    if (!isRecord(config)) {
        throw new UsageError(`Expected a JSON object at the top level of ${ filepath }`);
    }

    if (!isRecord(config.environments)) {
        throw new UsageError(`Expected an "environments" object in ${ filepath }`);
    }

    return { filepath, text: source, config };
}

// Not kixx-assert's isPlainObject(): it is false for an object with an own
// "constructor" key, and "constructor" may name an environment.
function isRecord(value) {
    if (!isObjectNotNull(value) || Array.isArray(value)) {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
