import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';
import {
    DEFAULT_CODE_FINGERPRINT,
    DEFAULT_SOURCE_REVISION,
    chooseSourceRevision,
    publishContent,
} from '../../../../test-app/test/test-helpers/publish.js';


const LIVE_COMMIT = 'a'.repeat(40);
const CODE_COMMIT = 'b'.repeat(40);
const CALLER_COMMIT = 'c'.repeat(40);

const FINGERPRINT = `kxfp1:${ 'd'.repeat(64) }`;

const BUILD = Object.freeze({
    releaseId: 'release-0',
    assignmentId: 'assignment-1',
    code: { revision: CODE_COMMIT, fingerprint: FINGERPRINT },
    liveSourceRevision: LIVE_COMMIT,
});


// A Publishing API that stores every object already and records what it is
// asked. `build` is the running build's attributes, or null for a build
// never assigned.
function makeFakeApi(build) {
    const requests = [];

    const answer = (status, document) => new Response(JSON.stringify(document), { status });

    async function fetch(url, init) {
        const route = `${ init.method } ${ new URL(url).pathname.slice('/publishing-api/v1'.length) }`;
        const attributes = typeof init.body === 'string' ? JSON.parse(init.body).data.attributes : null;

        requests.push({ route, attributes });

        switch (route) {
            case 'GET /':
                return answer(200, {
                    data: {
                        attributes: {
                            runningBuildId: 'build-1',
                            buildAssignmentProtocolVersion: 4,
                            contentContractVersion: 2,
                            addressingFormat: 4,
                            limits: { maxObjectStatusIds: 100 },
                        },
                    },
                });
            case 'POST /objects/status':
                return answer(200, { data: attributes.objectIds.map((id) => ({ id })) });
            case 'POST /releases':
                return answer(201, { data: { id: 'release-1' } });
            case 'GET /builds/build-1':
                return build
                    ? answer(200, { data: { attributes: build } })
                    : answer(404, { errors: [ { code: 'BuildNotFound' } ] });
            case 'PUT /builds/build-1':
                return answer(200, { data: { attributes: { assignmentId: 'assignment-2' } } });
            default:
                throw new Error(`Unexpected request: ${ route }`);
        }
    }

    return {
        fetch,
        attributesOf(route) {
            return requests.find((request) => request.route === route).attributes;
        },
    };
}

async function publish(build, options) {
    const api = makeFakeApi(build);

    const result = await publishContent({
        baseUrl: 'http://127.0.0.1:2026',
        deployKey: null,
        files: { 'public/hello.txt': 'hello\n' },
        fetch: api.fetch,
        ...options,
    });

    return {
        result,
        release: api.attributesOf('POST /releases'),
        assignment: api.attributesOf('PUT /builds/build-1'),
    };
}


describe('test-app/test/test-helpers/publish.js', ({ describe }) => {

    describe('chooseSourceRevision()', ({ it }) => {
        it('keeps the live commit of a build that exists', () => {
            assertEqual(LIVE_COMMIT, chooseSourceRevision(undefined, BUILD));
        });

        it('falls back to the commit of the build\'s code', () => {
            assertEqual(CODE_COMMIT, chooseSourceRevision(undefined, { ...BUILD, liveSourceRevision: null }));
        });

        it('falls back to the made-up commit for a build that records neither', () => {
            assertEqual(DEFAULT_SOURCE_REVISION, chooseSourceRevision(undefined, { ...BUILD, liveSourceRevision: null, code: null }));
        });

        it('gives a build never assigned the made-up commit', () => {
            assertEqual(DEFAULT_SOURCE_REVISION, chooseSourceRevision(undefined, null));
        });

        it('takes the caller\'s commit over the build\'s', () => {
            assertEqual(CALLER_COMMIT, chooseSourceRevision(CALLER_COMMIT, BUILD));
            assertEqual(CALLER_COMMIT, chooseSourceRevision(CALLER_COMMIT, null));
        });
    });

    describe('publishContent()', ({ it }) => {
        it('publishes to a build that exists with the commit the build already serves', async () => {
            const { result, release, assignment } = await publish(BUILD);

            assertEqual('publish', result.intent);
            assertEqual('publish', assignment.intent);
            assertEqual(LIVE_COMMIT, assignment.sourceRevision);
            assertEqual(FINGERPRINT, assignment.codeFingerprint);
            assertEqual('assignment-1', assignment.expectedAssignmentId);

            // The Release's provenance keeps the made-up commit.
            assertEqual(DEFAULT_SOURCE_REVISION, release.provenance.sourceRevision);
        });

        it('pre-stages a build never assigned with the made-up commit and fingerprint', async () => {
            const { result, assignment } = await publish(null);

            assertEqual('prestage', result.intent);
            assertEqual(null, assignment.expectedAssignmentId);
            assertEqual(DEFAULT_SOURCE_REVISION, assignment.sourceRevision);
            assertEqual(DEFAULT_SOURCE_REVISION, assignment.code.revision);
            assertEqual(DEFAULT_CODE_FINGERPRINT, assignment.code.fingerprint);
        });

        it('sends the commit its caller names, to a build that exists too', async () => {
            const { release, assignment } = await publish(BUILD, { sourceRevision: CALLER_COMMIT });

            assertEqual(CALLER_COMMIT, assignment.sourceRevision);
            assertEqual(CALLER_COMMIT, release.provenance.sourceRevision);
        });
    });
});
