// Checks the payload bytes JSR serves for a published @kixx/dev version
// against that version's own payload index. JSR rewrites the import
// specifiers of the JavaScript and TypeScript files it publishes, and a
// publish dry run can't show the result, so only the published version's
// manifest proves the payload arrived unchanged.
import { sha256HexBytes } from '../../devkit/lib/canonical-hash.js';
import { PAYLOAD_INDEX_PATH, packagePathFor, parsePayloadIndex } from '../../devkit/lib/payload/payload-index.js';


const JSR_ORIGIN = 'https://jsr.io';


/**
 * Compares every file of a published version's `payload/index.json` with
 * the checksum JSR's version manifest (`<version>_meta.json`) records for
 * it. Run it from a checkout of the published version, so packagePathFor()
 * maps paths as that version does.
 *
 * @param {Object} options
 * @param {string} options.packageName - The JSR name, for example `@kixx/dev`.
 * @param {string} options.version - The published version.
 * @param {Function} [options.fetch] - Defaults to `globalThis.fetch`.
 * @returns {Promise<{ checkedFiles: number, problems: string[] }>} `problems` is empty when JSR serves the payload unchanged.
 * @throws {Error} When the manifest or the index can't be fetched or read.
 */
export async function checkPublishedPayload({ packageName, version, fetch: fetchImpl = fetch }) {
    const manifestUrl = `${ JSR_ORIGIN }/${ packageName }/${ version }_meta.json`;
    const indexUrl = `${ JSR_ORIGIN }/${ packageName }/${ version }/${ PAYLOAD_INDEX_PATH }`;

    const manifestBytes = await fetchBytes(fetchImpl, manifestUrl);
    const indexBytes = await fetchBytes(fetchImpl, indexUrl);

    const published = readManifest(new TextDecoder().decode(manifestBytes), manifestUrl);
    const index = parsePayloadIndex(new TextDecoder().decode(indexBytes), indexUrl);
    const problems = [];

    if (index.kixxVersion !== version) {
        problems.push(`${ PAYLOAD_INDEX_PATH } holds Kixx ${ index.kixxVersion }, not ${ version }`);
    }

    // The index is the reference for every other file, so check it first.
    const indexProblem = compare(published, PAYLOAD_INDEX_PATH, sha256HexBytes(indexBytes));

    if (indexProblem) {
        problems.push(indexProblem);
    }

    const logicalPaths = Object.keys(index.files).sort();

    for (const logicalPath of logicalPaths) {
        const problem = compare(published, packagePathFor(logicalPath), index.files[logicalPath]);

        if (problem) {
            problems.push(`${ problem } (payload ${ logicalPath })`);
        }
    }

    return { checkedFiles: logicalPaths.length, problems };
}

function compare(published, packagePath, digest) {
    const entry = published[`/${ packagePath }`];

    if (!entry) {
        return `${ packagePath } is in the payload index but JSR doesn't serve it`;
    }

    if (entry.checksum !== `sha256-${ digest }`) {
        return `${ packagePath } doesn't match its SHA-256 in ${ PAYLOAD_INDEX_PATH }: JSR changed its bytes`;
    }

    return null;
}

async function fetchBytes(fetchImpl, url) {
    let response;

    try {
        response = await fetchImpl(url);
    } catch (cause) {
        throw new Error(`fetching ${ url } failed`, { cause });
    }

    if (!response.ok) {
        throw new Error(`${ url } answered ${ response.status }`);
    }

    return new Uint8Array(await response.arrayBuffer());
}

function readManifest(text, url) {
    let meta;

    try {
        meta = JSON.parse(text);
    } catch (cause) {
        throw new Error(`${ url } is not valid JSON`, { cause });
    }

    const manifest = meta?.manifest;

    if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error(`${ url } has no manifest`);
    }

    return manifest;
}
