/**
 * A stateful fake of one site's Publishing API behind the method names of
 * `lib/publishing/publishing-api-client.js`, for tests of a deploy. It reads
 * its own writes: a build assigned through one client is the build another
 * client reads.
 *
 * The build it runs is whatever `readRunningBuildId()` answers when a request
 * arrives, so a test can tie it to what a fake Cloudflare account serves.
 * `undefined` models a Worker with no Kixx build (the placeholder): every
 * request is answered 503.
 *
 * It enforces what the server's publish gates do for a build write: a
 * content-only publish needs a build that has code, with the same code
 * fingerprint; a pre-stage is refused when the build names other code.
 *
 * `failures` maps a method name to an error thrown on every call, or to
 * `{ error, once: true }` thrown on the next call only.
 */

import PublishingApiError from '../../lib/publishing/publishing-api-error.js';


const WRITE_METHODS = Object.freeze([ 'uploadObject', 'createRelease', 'assignBuild' ]);

/**
 * @param {Object} options
 * @param {string} options.origin - The site origin, for error URLs
 * @param {function(): (string|null|undefined)} options.readRunningBuildId - The running build; null for a server
 *     started without one; undefined for no Kixx build at all
 * @param {Object<string, Object>} [options.builds] - Build id to pointer `{ releaseId, assignmentId, code, liveSourceRevision }`
 * @param {string[]} [options.storedIds] - The object ids the server stores
 * @param {Object<string, number>} [options.protocolVersions] - Running build id to the protocol it speaks; 4 otherwise
 * @param {Object} [options.contract] - `{ contentContractVersion, addressingFormat }`
 * @param {string[]} [options.events] - Receives `site.<method>` or `site.<method>:<detail>` for each request, in order
 * @param {Object<string, Error|{ error: Error, once: boolean }>} [options.failures]
 * @returns {Object} `{ state, events, failures, createClient(), requests(), writes() }`
 */
export default function createFakePublishingSite(options) {
    const {
        origin,
        readRunningBuildId,
        builds = {},
        storedIds = [],
        protocolVersions = {},
        contract = { contentContractVersion: 2, addressingFormat: 4 },
        events = [],
        failures = {},
    } = options ?? {};

    let counter = 0;

    const state = {
        builds: new Map(Object.entries(builds).map(([ buildId, pointer ]) => [ buildId, makePointer(buildId, pointer) ])),
        objects: new Set(storedIds),
        releases: [],
        assignments: [],
        clients: 0,
    };

    const site = { state, events, failures };

    function fail(status, code, method, pathname) {
        const url = `${ origin }/publishing-api/v1/${ pathname }`;

        return new PublishingApiError(`Publishing API returned HTTP ${ status } from ${ method } ${ url }`, {
            status,
            errors: code ? [ { status: String(status), code, title: code, detail: 'A detail from the server.' } ] : [],
            method,
            url,
            attempts: 1,
        });
    }

    // Records the request, throws a planned failure, and resolves the build
    // the server runs.
    function begin(name, detail, method, pathname) {
        events.push(detail === undefined ? `site.${ name }` : `site.${ name }:${ detail }`);

        const failure = site.failures[name];

        if (failure) {
            if (failure instanceof Error) {
                throw failure;
            }

            if (failure.once) {
                delete site.failures[name];
            }

            throw failure.error;
        }

        const running = readRunningBuildId();

        if (running === undefined) {
            throw fail(503, null, method, pathname);
        }

        return running;
    }

    const methods = {
        async discover(discoverOptions) {
            const runningBuildId = begin('discover', discoverOptions?.fresh ? 'fresh' : undefined, 'GET', '');

            return {
                runningBuildId,
                buildAssignmentProtocolVersion: protocolVersions[runningBuildId] ?? 4,
                contentContractVersion: contract.contentContractVersion,
                addressingFormat: contract.addressingFormat,
                limits: { maxObjectBytes: 26_214_400, maxObjectStatusIds: 100, maxManifestEntries: 10_000 },
            };
        },

        async getBuild(buildId, getOptions) {
            begin('getBuild', getOptions?.fresh ? `${ buildId }:fresh` : buildId, 'GET', `builds/${ buildId }`);

            const pointer = state.builds.get(buildId);

            return pointer ? structuredClone(pointer) : null;
        },

        async getObjectStatus(objectIds) {
            begin('getObjectStatus', undefined, 'POST', 'objects/status');

            return objectIds.filter((objectId) => state.objects.has(objectId)).map((objectId) => ({ objectId, size: 1 }));
        },

        async uploadObject(objectId) {
            begin('uploadObject', objectId, 'PUT', `objects/${ objectId }`);
            state.objects.add(objectId);

            return { objectId, size: 1, created: true };
        },

        async createRelease(manifest, provenance) {
            begin('createRelease', undefined, 'POST', 'releases');

            // The same content is the same Release, as on the server.
            const releaseId = `release-of-${ manifest.entries.join('-') }`;

            state.releases.push({ releaseId, manifest, provenance: structuredClone(provenance) });

            return { releaseId, objectCount: manifest.entries.length, totalBytes: 100, contractVersion: 2 };
        },

        async assignBuild(buildId, assignment) {
            const pathname = `builds/${ buildId }`;

            begin('assignBuild', buildId, 'PUT', pathname);

            const pointer = state.builds.get(buildId) ?? null;

            if ((pointer?.assignmentId ?? null) !== assignment.expectedAssignmentId) {
                throw fail(412, 'BuildPointerConflict', 'PUT', pathname);
            }

            if (assignment.intent === 'publish') {
                if (!pointer) {
                    throw fail(404, 'BuildNotFound', 'PUT', pathname);
                }

                if (!pointer.code) {
                    throw fail(409, 'BuildCodeUnknown', 'PUT', pathname);
                }

                if (pointer.code.fingerprint !== assignment.codeFingerprint) {
                    throw fail(409, 'CodeFingerprintMismatch', 'PUT', pathname);
                }
            } else if (pointer?.code && JSON.stringify(pointer.code) !== JSON.stringify(assignment.code)) {
                throw fail(409, 'BuildCodeMismatch', 'PUT', pathname);
            }

            counter += 1;

            const assigned = makePointer(buildId, {
                releaseId: assignment.releaseId,
                assignmentId: `assignment-${ counter }`,
                code: pointer?.code ?? assignment.code ?? null,
                liveSourceRevision: assignment.sourceRevision,
            });

            state.builds.set(buildId, assigned);
            state.assignments.push({ buildId, assignment: structuredClone(assignment) });

            return structuredClone(assigned);
        },
    };

    /**
     * @returns {Object} A client of this site. Every client shares its state.
     */
    site.createClient = () => {
        state.clients += 1;

        return { ...methods };
    };

    site.requests = () => events.filter((event) => event.startsWith('site.'));

    site.writes = () => events.filter((event) => {
        return WRITE_METHODS.some((name) => event === `site.${ name }` || event.startsWith(`site.${ name }:`));
    });

    return site;
}

function makePointer(buildId, { releaseId = 'release-live', assignmentId = 'assignment-0', code = null, liveSourceRevision = null }) {
    return {
        buildId,
        releaseId,
        assignedAt: '2026-12-01T10:00:00.000Z',
        assignmentId,
        code: code ? { ...code } : null,
        liveSourceRevision,
    };
}
