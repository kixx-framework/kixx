import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, isFunction, isString } from '../../lib/vendor/kixx-assert/mod.js';
import PublishCommand from '../../commands/publish.js';
import loadProjectTooling from '../../lib/project/load-project-tooling.js';
import * as repository from '../../lib/git/repository.js';
import { runProcess } from '../../lib/run-process.js';
import PublishingAPIClient from '../../lib/publishing/publishing-api-client.js';
import runPublish from '../../lib/publishing/run-publish.js';
import { BUILD_ASSIGNMENT_PROTOCOL_VERSION } from '../../lib/publishing/negotiate-capabilities.js';
import captureOutput from '../helpers/capture-output.js';
import { createGitEnvironment, runGit } from '../helpers/real-git.js';
import { buildProject, removeProject } from './built-project.js';
// Conformance tests may read core. These are what a server built from this
// repository reports and accepts.
import { computeCodeFingerprint, parseGitLsTree } from '../../../kixx/code-fingerprint/mod.js';
import { FORMAT } from '../../../kixx/content-addressable-store/addressing.js';
import { CONTENT_CONTRACT_VERSION } from '../../../kixx/content-addressable-store/content-addressable-store.js';
import { validateReleaseProvenance } from '../../../kixx/content-addressable-store/publishing-history.js';
import { validateReleaseManifest } from '../../../kixx/content-addressable-store/release-manifest.js';
import { findBuildAssignmentProblems, findReleaseProvenanceProblems } from '../../../kixx/publish-gates/mod.js';
import {
    BUILD_ASSIGNMENT_PROTOCOL_VERSION as CORE_BUILD_ASSIGNMENT_PROTOCOL_VERSION,
    MAX_MANIFEST_ENTRIES,
    MAX_OBJECT_BYTES,
    MAX_OBJECT_STATUS_IDS,
} from '../../../kixx/publishing-api/constants.js';


// Copying the skeleton and core, importing core, and committing the project
// take longer than the 1000ms default on a busy machine.
const TIMEOUT = { timeout: 60000 };

const ORIGIN = 'https://www.example.com';
const ENVIRONMENT = Object.freeze({ name: 'production', branch: 'main', origin: ORIGIN });

// Made up, in the shape of a real id (26 characters of lowercase base32):
// the server computes a Release's id, and the pipeline only passes it on.
const RELEASE_ID = 'kq3vhm5zj2wd7xnb4tcy6r2aoe';
const ASSIGNMENT_ID = '0b0a7a3e-2a53-4a41-9d0f-5f3c7a1d2e4b';
const NEXT_ASSIGNMENT_ID = '7c1f6a0d-93f8-4b7e-8a26-1d0e5b9c3f42';

// The publish pipeline as a command runs it: the project's own compiler and
// fingerprint, loaded from a real project; the real git binary on that
// project's repository; and the real client. Only the server is canned.
// Every remote is a path on this machine.
describe('publish pipeline conformance with core', ({ before, after, it }) => {
    let projectDirectory;
    let remoteDirectory;
    let loaded;
    let compilation;
    let git;
    let head;
    let fingerprint;

    before(async () => {
        projectDirectory = await buildProject();
        remoteDirectory = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-dev-remote-')));

        const env = await createGitEnvironment(remoteDirectory);
        const remote = path.join(remoteDirectory, 'origin.git');

        await runGit([ 'init', '--quiet', '--bare', '--initial-branch=main', remote ], remoteDirectory, env);
        await runGit([ 'init', '--quiet', '--initial-branch=main' ], projectDirectory, env);
        await runGit([ 'add', '-A' ], projectDirectory, env);
        await runGit([ 'commit', '--quiet', '-m', 'Add the project' ], projectDirectory, env);
        await runGit([ 'remote', 'add', 'origin', pathToFileURL(remote).href ], projectDirectory, env);
        await runGit([ 'push', '--quiet', 'origin', 'main' ], projectDirectory, env);

        head = await runGit([ 'rev-parse', 'HEAD' ], projectDirectory, env);

        // The real module, with every git process in the test's environment.
        const runInTestEnvironment = (call) => runProcess({ ...call, env: call.env ?? env });

        git = Object.fromEntries(Object.entries(repository)
            .filter(([ , value ]) => isFunction(value))
            .map(([ name, fn ]) => [ name, (args) => fn({ ...args, env, runProcess: runInTestEnvironment }) ]));

        loaded = await loadProjectTooling(projectDirectory);

        compilation = await loaded.tooling.compileProjectContent({
            fileSystem: loaded.createProjectFileSystem(projectDirectory),
            source: loaded.createFileSystemContentSource(projectDirectory),
        });

        // Core's own answer for the same commit, without the devkit. The
        // project has no plugin, so it has no content roots of its own.
        const listing = await runProcess({
            command: 'git',
            args: [ 'ls-tree', '-r', '-z', head ],
            cwd: projectDirectory,
            env,
            captureStdoutBytes: true,
        });

        fingerprint = await computeCodeFingerprint({ entries: parseGitLsTree(listing.stdoutBytes), contentRoots: [] });
    }, TIMEOUT);

    after(async () => {
        await removeProject(projectDirectory);
        await removeProject(remoteDirectory);
    });

    function publish(server, options) {
        return runPublish({
            projectDirectory,
            tooling: loaded,
            environment: ENVIRONMENT,
            client: new PublishingAPIClient({ origin: ORIGIN, deployKey: 'not-a-real-deploy-key', fetch: server }),
            git,
            ...options,
        });
    }

    it('takes the content contract from the project\'s tooling', () => {
        assertEqual(CONTENT_CONTRACT_VERSION, loaded.tooling.CONTENT_CONTRACT_VERSION);
        assertEqual(FORMAT, loaded.tooling.ADDRESSING_FORMAT);
    });

    it('speaks the build assignment protocol core serves', () => {
        assertEqual(CORE_BUILD_ASSIGNMENT_PROTOCOL_VERSION, BUILD_ASSIGNMENT_PROTOCOL_VERSION);
    });

    it('compiles the theme\'s content with no problems', () => {
        assertEqual('', compilation.report.problems.map(({ message }) => message).join('\n'));
        assert(compilation.release, 'the compilation has a Release');
        assert(compilation.objects.length > 0, 'the theme has content');
    });

    it('fingerprints the commit as core does, from the real repository', async () => {
        const server = makeServer({ runningBuildId: null });

        const result = await publish(server, { buildId: 'build-1', dryRun: true });

        assertEqual(fingerprint, result.codeFingerprint);
        assertEqual(head, result.sourceRevision);
    }, TIMEOUT);

    it('pre-stages a build with a manifest, a provenance, and a build write core accepts', async () => {
        const server = makeServer({ runningBuildId: null });

        const result = await publish(server, { buildId: 'build-1' });

        assertEqual('prestage', result.intent);
        assertEqual(RELEASE_ID, result.releaseId);
        assertEqual(NEXT_ASSIGNMENT_ID, result.assignmentId);
        assertEqual(compilation.objects.length, result.objects.total);

        const [ release ] = server.bodiesOf('POST', '/publishing-api/v1/releases');
        const { manifest, provenance } = release.data.attributes;

        // The compiler's manifest, sent as it is.
        assertEqual(JSON.stringify(compilation.release.manifest), JSON.stringify(manifest));
        assertEqual(compilation.objects.length, validateReleaseManifest(manifest).length);

        validateReleaseProvenance(provenance);
        assertEqual('', describeProblems(findReleaseProvenanceProblems(provenance, { isDevelopment: false })));
        assertEqual(head, provenance.sourceRevision);
        assertEqual('build-1', provenance.intendedForBuildId);

        const [ write ] = server.bodiesOf('PUT', '/publishing-api/v1/builds/build-1');
        const { attributes } = write.data;

        assertEqual('', describeProblems(findBuildAssignmentProblems(attributes, { isDevelopment: false })));
        assertEqual(JSON.stringify({
            intent: 'prestage',
            releaseId: RELEASE_ID,
            expectedAssignmentId: null,
            reason: 'publish',
            sourceRevision: head,
            code: { revision: head, fingerprint },
        }), JSON.stringify(attributes));
    }, TIMEOUT);

    it('publishes content to the running build with a build write core accepts', async () => {
        // The build was staged from this commit, so its code is this
        // commit's: a fingerprint that differed from core's would be refused.
        const server = makeServer({
            runningBuildId: 'build-1',
            builds: {
                'build-1': {
                    releaseId: 'e'.repeat(64),
                    assignedAt: '2026-12-01T10:00:00.000Z',
                    assignmentId: ASSIGNMENT_ID,
                    code: { revision: head, fingerprint },
                    liveSourceRevision: head,
                },
            },
        });

        const result = await publish(server);

        assertEqual('publish', result.intent);
        assertEqual('build-1', result.buildId);
        assertEqual(false, result.unchanged);

        const [ write ] = server.bodiesOf('PUT', '/publishing-api/v1/builds/build-1');
        const { attributes } = write.data;

        assertEqual('', describeProblems(findBuildAssignmentProblems(attributes, { isDevelopment: false })));
        assertEqual(JSON.stringify({
            intent: 'publish',
            releaseId: RELEASE_ID,
            expectedAssignmentId: ASSIGNMENT_ID,
            reason: 'publish',
            sourceRevision: head,
            codeFingerprint: fingerprint,
        }), JSON.stringify(attributes));
    }, TIMEOUT);

    it('uploads each object once, with the serializer\'s bytes at the manifest\'s size', async () => {
        const server = makeServer({ runningBuildId: null });

        await publish(server, { buildId: 'build-1' });

        const sizes = new Map(validateReleaseManifest(compilation.release.manifest).map((file) => {
            return [ file.hash, file.size ];
        }));
        const objects = new Map(compilation.objects.map((object) => [ object.hash, object ]));
        const uploads = server.calls.filter(({ init, url }) => {
            return init.method === 'PUT' && url.pathname.startsWith('/publishing-api/v1/objects/');
        });

        assertEqual(objects.size, uploads.length);
        assertEqual(
            [ ...objects.keys() ].toSorted().join('\n'),
            uploads.map(({ url }) => url.pathname.split('/').at(-1)).toSorted().join('\n'),
        );

        for (const { url, init } of uploads) {
            const objectId = url.pathname.split('/').at(-1);
            const expected = toBytes(loaded.tooling.serializeContentObject(objects.get(objectId)));

            assert(init.body instanceof Uint8Array, `the body of ${ objectId } is bytes`);
            assertEqual(sizes.get(objectId), init.body.byteLength, `the manifest's size for ${ objectId }`);
            assert(isSameBytes(expected, init.body), `the bytes of ${ objectId }`);
        }
    }, TIMEOUT);

    it('writes nothing on a dry run', async () => {
        const server = makeServer({ runningBuildId: null });

        const result = await publish(server, { buildId: 'build-1', dryRun: true });

        assertEqual(true, result.dryRun);
        assertEqual(null, result.releaseId);
        assertEqual(compilation.objects.length, result.objects.uploaded);
        assertEqual(
            'GET /publishing-api/v1/\nGET /publishing-api/v1/builds/build-1\nPOST /publishing-api/v1/objects/status',
            server.calls.map(({ url, init }) => `${ init.method } ${ url.pathname }`).join('\n'),
        );
    }, TIMEOUT);

    // The command over everything real but the server: its options and
    // settings, the pipeline, the project's Kixx, and git.
    it('runs as the publish command: the progress lines, then what was staged and what to do next', async () => {
        const server = makeServer({ runningBuildId: null });
        const output = captureOutput();

        const command = new PublishCommand({
            projectDirectory,
            config: { app: { environments: { production: { origin: `${ ORIGIN }/` } } } },
            secrets: { app: { environments: { production: { deployKey: 'not-a-real-deploy-key' } } } },
            tooling: loaded,
            output,
            stderr: captureOutput(),
            env: {},
            git,
            createClient: (options) => new PublishingAPIClient({ ...options, fetch: server }),
        });

        const result = await command.run({ 'environment': 'production', 'build-id': 'v7.0.0_rc.1' });
        const total = compilation.objects.length;

        assertEqual('prestage', result.intent);
        assertEqual('v7.0.0_rc.1', result.buildId);
        assertEqual(head, result.sourceRevision);
        assertEqual(fingerprint, result.codeFingerprint);
        assertEqual(1, server.bodiesOf('PUT', '/publishing-api/v1/builds/v7.0.0_rc.1').length);

        assertEqual(
            [
                'Checking the git repository.',
                'Compiling the content.',
                'Checking that the commit is on the branch "main" of the git remote "origin".',
                `Connecting to the "production" environment at ${ ORIGIN }.`,
                'Checking the commit against what the site is serving.',
                'Comparing the content with what the server stores.',
                `Uploading ${ total } content objects and creating the Release.`,
                `Assigning Release ${ RELEASE_ID } to build "v7.0.0_rc.1".`,
                '',
                'Pre-staged build "v7.0.0_rc.1".',
                '',
                'Environment:  production',
                `Site origin:  ${ ORIGIN }`,
                'Branch:       main',
                `Commit:       ${ head.slice(0, 12) } (${ head })`,
                `Release:      ${ RELEASE_ID }`,
                `Objects:      ${ total } total; 0 already stored; ${ total } uploaded`,
                '',
                'The content is staged. It goes live when the server starts with',
                'BUILD_ID=v7.0.0_rc.1.',
                '',
            ].join('\n'),
            output.chunks.join(''),
        );
    }, TIMEOUT);

    // The compiler names a source file as git names it, so a file git
    // ignores is found. `.git/info/exclude` ignores it without a change to
    // the tree.
    it('refuses a content file git ignores, before any request', async () => {
        const server = makeServer({ runningBuildId: null });
        const ignoredFile = path.join(projectDirectory, 'static-assets', 'ignored-by-git.css');

        await fsp.appendFile(path.join(projectDirectory, '.git', 'info', 'exclude'), '\nstatic-assets/ignored-by-git.css\n');
        await fsp.writeFile(ignoredFile, 'body { color: red; }\n');

        let error = null;

        try {
            await publish(server, { buildId: 'build-1' });
        } catch (caught) {
            error = caught;
        } finally {
            await fsp.rm(ignoredFile);
        }

        assertEqual('WorkingTreeDirty', error?.code);
        assertEqual(
            JSON.stringify([ { status: '!!', path: 'static-assets/ignored-by-git.css' } ]),
            JSON.stringify(error.data.entries),
        );
        assertMatches('\n  static-assets/ignored-by-git.css\n', error.message);
        assertEqual(0, server.calls.length);
    }, TIMEOUT);
});

// A recording fetch with a canned answer for each request the pipeline
// makes, shaped as a server built from this repository's core answers. It
// stores nothing: every object is new to it, and a build is what the test
// says it is.
function makeServer({ runningBuildId, builds = {} }) {
    const BASE = '/publishing-api/v1/';

    const respond = (url, init) => {
        const route = url.pathname.slice(BASE.length);
        const { method } = init;

        if (method === 'GET' && route === '') {
            return makeResponse(200, {
                data: {
                    type: 'PublishingApi',
                    id: 'v1',
                    attributes: {
                        runningBuildId,
                        buildAssignmentProtocolVersion: CORE_BUILD_ASSIGNMENT_PROTOCOL_VERSION,
                        contentContractVersion: CONTENT_CONTRACT_VERSION,
                        addressingFormat: FORMAT,
                        limits: {
                            maxObjectBytes: MAX_OBJECT_BYTES,
                            maxObjectStatusIds: MAX_OBJECT_STATUS_IDS,
                            maxManifestEntries: MAX_MANIFEST_ENTRIES,
                        },
                    },
                },
            });
        }

        if (method === 'GET' && route.startsWith('builds/')) {
            const buildId = decodeURIComponent(route.slice('builds/'.length));

            if (!builds[buildId]) {
                return makeResponse(404, {
                    errors: [ { status: '404', code: 'BuildNotFound', title: 'NotFoundError', detail: `Build "${ buildId }" was not found.` } ],
                });
            }

            return makeResponse(200, { data: { type: 'Build', id: buildId, attributes: builds[buildId] } });
        }

        if (method === 'POST' && route === 'objects/status') {
            return makeResponse(200, { data: [] });
        }

        if (method === 'PUT' && route.startsWith('objects/')) {
            return makeResponse(201, {
                data: { type: 'Object', id: route.slice('objects/'.length), attributes: { size: init.body.byteLength } },
            });
        }

        if (method === 'POST' && route === 'releases') {
            return makeResponse(201, {
                data: { type: 'Release', id: RELEASE_ID, attributes: { contractVersion: CONTENT_CONTRACT_VERSION } },
            });
        }

        if (method === 'PUT' && route.startsWith('builds/')) {
            const { attributes } = JSON.parse(init.body).data;

            return makeResponse(200, {
                data: {
                    type: 'Build',
                    id: decodeURIComponent(route.slice('builds/'.length)),
                    attributes: {
                        releaseId: attributes.releaseId,
                        assignedAt: '2026-12-03T10:00:00.000Z',
                        assignmentId: NEXT_ASSIGNMENT_ID,
                        code: attributes.code ?? null,
                        liveSourceRevision: attributes.sourceRevision,
                    },
                },
            });
        }

        throw new Error(`The pipeline made a request this test has no answer for: ${ method } ${ url.pathname }`);
    };

    const server = async (url, init) => {
        server.calls.push({ url, init });
        return respond(url, init);
    };

    server.calls = [];

    // The parsed JSON bodies of the requests to one route.
    server.bodiesOf = (method, pathname) => {
        return server.calls
            .filter(({ url, init }) => init.method === method && url.pathname === pathname)
            .map(({ init }) => JSON.parse(init.body));
    };

    return server;
}

function makeResponse(status, document) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: {
            get() {
                return null;
            },
        },
        async text() {
            return JSON.stringify(document);
        },
    };
}

function describeProblems(problems) {
    return problems.map(({ source, message }) => `${ source }: ${ message }`).join('\n');
}

function toBytes(body) {
    return isString(body) ? new TextEncoder().encode(body) : new Uint8Array(body);
}

function isSameBytes(expected, actual) {
    return expected.byteLength === actual.byteLength && expected.every((byte, index) => byte === actual[index]);
}
