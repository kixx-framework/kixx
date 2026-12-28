import { sha256HexBytes } from '../canonical-hash.js';
import { listPluginNames, listThemeNames } from './directory-payload.js';
import { PAYLOAD_INDEX_PATH, packagePathFor, parsePayloadIndex } from './payload-index.js';

/**
 * Creates a payload reader over a package served by URL: kixx-dev loaded
 * from JSR, whose `import.meta.url` is `https://jsr.io/@kixx/dev/<version>/...`
 * and which serves every published file at its path. A URL can't be
 * listed, so it reads `payload/index.json` first, and checks every file it
 * fetches against the SHA-256 there.
 *
 * Raw imports aren't used: `with { type: 'bytes' }` is unstable in Deno,
 * and the favicons are binary.
 *
 * @param {Object} options
 * @param {URL|string} options.baseUrl - The package root, ending in `/`.
 * @param {Function} [options.fetch] - Defaults to `globalThis.fetch`.
 * @returns {Promise<import('./directory-payload.js').Payload>}
 * @throws {Error} When the index can't be fetched or isn't a version 1 index.
 */
export async function createUrlPayload({ baseUrl, fetch: fetchImpl = fetch }) {
    const base = new URL(baseUrl);

    const fetchBytes = async (packagePath, description) => {
        const url = new URL(packagePath.split('/').map(encodeURIComponent).join('/'), base);

        let response;

        try {
            response = await fetchImpl(url);
        } catch (cause) {
            throw new Error(`Can't read ${ description } of the kixx-dev payload: fetching ${ url } failed`, { cause });
        }

        if (!response.ok) {
            throw new Error(
                `Can't read ${ description } of the kixx-dev payload: ${ url } answered ${ response.status }`,
            );
        }

        return new Uint8Array(await response.arrayBuffer());
    };

    const indexBytes = await fetchBytes(PAYLOAD_INDEX_PATH, `the index (${ PAYLOAD_INDEX_PATH })`);
    const index = parsePayloadIndex(new TextDecoder().decode(indexBytes), new URL(PAYLOAD_INDEX_PATH, base).href);
    const logicalPaths = Object.keys(index.files).sort();

    return Object.freeze({
        version: index.kixxVersion,
        async listFiles(prefix = '') {
            return logicalPaths.filter((logicalPath) => logicalPath.startsWith(prefix));
        },
        async readFile(logicalPath) {
            if (!Object.hasOwn(index.files, logicalPath)) {
                throw new Error(`The kixx-dev payload has no file "${ logicalPath }"`);
            }

            const bytes = await fetchBytes(packagePathFor(logicalPath), `"${ logicalPath }"`);

            if (sha256HexBytes(bytes) !== index.files[logicalPath]) {
                throw new Error(
                    `"${ logicalPath }" of the kixx-dev payload doesn't match its SHA-256 in ${ PAYLOAD_INDEX_PATH }`,
                );
            }

            return bytes;
        },
        async listThemes() {
            return listThemeNames(logicalPaths);
        },
        async listPlugins() {
            return listPluginNames(logicalPaths);
        },
    });
}
