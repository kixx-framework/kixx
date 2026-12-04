/**
 * Stores compiled content through the Publishing API: which objects the
 * server lacks, their uploads, and the immutable Release.
 *
 * It is two calls, because a publish checks everything before it writes
 * anything. `compareContent()` checks the server's limits and makes only
 * reads. `storeContent()` makes the writes.
 *
 * This module holds none of the content contract. The objects, their hashes
 * and sizes, and the Release manifest come from the project's own content
 * compiler, and the bytes of an upload from its `serializeContentObject()`.
 *
 * Neither function catches what the client throws: the caller knows the
 * environment, and passes the error through `translateApiError()`.
 * @module publishing/publish-content
 */

import {
    assert,
    assertArray,
    assertFunction,
    isPlainObject,
} from '../vendor/kixx-assert/mod.js';

import UsageError from '../usage-error.js';

const MAX_CONCURRENCY = 6;
// Upload one object at a time once the server reports an overload. The drop
// is sticky for the run: the store has already shown it cannot keep up.
const OVERLOADED_CONCURRENCY = 1;

/**
 * @typedef {Object} ContentDiff
 * @property {number} total - The Release's entries: one for each content object of the compilation
 * @property {number} matched - Entries whose object the server already stores
 * @property {number} uploaded - Entries whose object it lacks. Two entries that share one object count as two, and upload once.
 * @property {Array<{type: string, pathname: string, hash: string, size: number}>} uploadedResources - The entries counted in `uploaded`
 * @property {Array<Object>} pending - The compiler's objects behind `uploadedResources`, for `storeContent()`
 */

/**
 * Checks the compilation against the server's limits, then asks the server
 * which of its objects it already stores. It writes nothing.
 * @param {Object} args
 * @param {Object} args.client - Publishing API client
 * @param {Object} args.compilation - What the project's `compileProjectContent()` resolved, with a Release
 * @param {Array<Object>} args.compilation.objects - Content objects: `{ type, pathname, payload, hash, size, sourceFiles }`
 * @param {Object} args.limits - The `limits` of the server's discovery document
 * @returns {Promise<ContentDiff>}
 * @throws {UsageError} When the Release has more entries, or an object more bytes, than the server takes. Nothing was requested.
 */
export async function compareContent(args) {
    const { client, compilation, limits } = args ?? {};

    assert(client, 'compareContent() requires a Publishing API client');
    assertArray(compilation?.objects, 'compareContent() compilation.objects');
    assertLimits(limits, 'compareContent()');

    const { objects } = compilation;

    assertManifestSize(objects, limits.maxManifestEntries);
    assertObjectSizes(objects, limits.maxObjectBytes);

    const storedObjects = await client.getObjectStatus(
        objects.map(({ hash }) => hash),
        { maxObjectStatusIds: limits.maxObjectStatusIds },
    );

    const storedIds = new Set(storedObjects.map(({ objectId }) => objectId));
    const pending = objects.filter(({ hash }) => !storedIds.has(hash));

    return {
        total: objects.length,
        matched: objects.length - pending.length,
        uploaded: pending.length,
        uploadedResources: pending.map(summarizeResource),
        pending,
    };
}

/**
 * Uploads the objects the server lacks, then creates the Release from the
 * compiler's manifest, sent as it is.
 *
 * Both writes are safe to repeat: an object is stored under its hash, and
 * the same content is the same Release. When an upload fails, the uploads
 * in flight finish, no Release is created, and the first failure is thrown.
 * @param {Object} args
 * @param {Object} args.client - Publishing API client
 * @param {Object} args.compilation - The compilation `compareContent()` was given
 * @param {{manifest: Object}} args.compilation.release - The compiler's Release
 * @param {ContentDiff} args.diff - What `compareContent()` resolved
 * @param {function(Object): (string|ArrayBuffer)} args.serializeContentObject - The project's serializer for an object's upload body
 * @param {Object} args.limits - The `limits` of the server's discovery document
 * @param {Object} [args.provenance] - Release provenance
 * @returns {Promise<Object>} The Release record: `releaseId` and what the server stored with it
 */
export async function storeContent(args) {
    const {
        client,
        compilation,
        diff,
        serializeContentObject,
        limits,
        provenance,
    } = args ?? {};

    assert(client, 'storeContent() requires a Publishing API client');
    assert(isPlainObject(compilation?.release), 'storeContent() requires a compilation with a Release');
    assertArray(diff?.pending, 'storeContent() diff.pending');
    assertFunction(serializeContentObject, 'storeContent() requires serializeContentObject');
    assertLimits(limits, 'storeContent()');

    const pendingObjects = deduplicateObjects(diff.pending, serializeContentObject);

    // A client without the getter (a fake) reads as not overloaded and keeps
    // full concurrency.
    const getConcurrency = () => {
        return client.serverOverloaded === true ? OVERLOADED_CONCURRENCY : MAX_CONCURRENCY;
    };

    await mapWithConcurrency(pendingObjects, getConcurrency, async ({ objectId, payload }) => {
        return await client.uploadObject(objectId, payload, { maxObjectBytes: limits.maxObjectBytes });
    });

    return await client.createRelease(compilation.release.manifest, provenance);
}

// A server that reports no usable limit is a defect, not the user's mistake.
function assertLimits(limits, caller) {
    assert(isPlainObject(limits), `${ caller } requires the server's limits`);

    for (const name of [ 'maxObjectBytes', 'maxObjectStatusIds', 'maxManifestEntries' ]) {
        assert(
            Number.isInteger(limits[name]) && limits[name] > 0,
            `${ caller } limits.${ name } must be a positive integer`,
        );
    }
}

// The Release's manifest has one entry for each object.
function assertManifestSize(objects, maxManifestEntries) {
    if (objects.length <= maxManifestEntries) {
        return;
    }

    throw new UsageError(
        `The content compiles to ${ objects.length } objects, and the server takes at most `
        + `${ maxManifestEntries } in one Release.\n`
        + 'Nothing was published.',
    );
}

function assertObjectSizes(objects, maxObjectBytes) {
    const oversized = objects.filter(({ size }) => size > maxObjectBytes);

    if (oversized.length === 0) {
        return;
    }

    const details = oversized.map((resource) => {
        const sources = resource.sourceFiles.length > 0
            ? `; sources: ${ resource.sourceFiles.join(', ') }`
            : '';

        return `- ${ resource.type } "${ resource.pathname }": ${ resource.size } bytes${ sources }`;
    });

    throw new UsageError([
        `Content objects exceed the server limit of ${ maxObjectBytes } bytes:`,
        ...details,
        'Nothing was published.',
    ].join('\n'));
}

// Two entries may share one object: it is serialized and uploaded once.
function deduplicateObjects(resources, serializeContentObject) {
    const objects = new Map();

    for (const resource of resources) {
        if (!objects.has(resource.hash)) {
            objects.set(resource.hash, {
                objectId: resource.hash,
                payload: serializeContentObject(resource),
            });
        }
    }

    return [ ...objects.values() ];
}

function summarizeResource(resource) {
    return {
        type: resource.type,
        pathname: resource.pathname,
        hash: resource.hash,
        size: resource.size,
    };
}

// Runs mapper over items with up to getConcurrency() workers. The limit is
// read before each item: a worker whose index is at or above it exits, so
// the pool can shrink mid-run but never grows. Worker 0 always continues,
// so every item is processed.
async function mapWithConcurrency(items, getConcurrency, mapper) {
    const results = new Array(items.length);
    let nextIndex = 0;
    let firstError = null;

    const worker = async (workerIndex) => {
        while (!firstError && nextIndex < items.length) {
            if (workerIndex > 0 && workerIndex >= getConcurrency()) {
                return;
            }

            const index = nextIndex;
            nextIndex += 1;

            try {
                results[index] = await mapper(items[index], index);
            } catch (error) {
                firstError ??= error;
            }
        }
    };

    const workers = Array.from(
        { length: Math.min(getConcurrency(), items.length) },
        (_, workerIndex) => worker(workerIndex),
    );
    await Promise.all(workers);

    if (firstError) {
        throw firstError;
    }

    return results;
}
