// Publishes content to a running app through its Publishing API, over HTTP,
// as a client outside development must (protocol 4). It is not a test file:
// the runner collects only `*.test.js`.
//
// The deploy key is a secret. It is sent only in the Authorization header,
// and no error made here holds it.
//
// A publish to a build that exists names the commit the build already
// serves, unless the caller names one. So a run against a host the operator
// published to with `kixx-dev` leaves its live commit where it was, and the
// operator's next publish still passes its "contains the live commit" check.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isNonEmptyString } from 'kixx-assert';

import { compileContent, serializeContentObject } from '../../../kixx/tooling/mod.js';
import { createMemoryContentSource, listContentDirectories } from '../../../kixx/content-compiler/mod.js';
import { createFileSystemContentSource } from '../../../kixx/adapters/node/content-compiler/lib/file-system-content-source.js';
import { getBaseUrl, getDeployKey } from './target.js';


const PROTOCOL_VERSION = 4;
const CONTENT_CONTRACT_VERSION = 2;
const ADDRESSING_FORMAT = 4;

const JSON_API = 'application/vnd.api+json';

// Made up, and well formed: a server can't see git, so it checks only the
// form of a commit id and a code fingerprint. They are what a build this
// helper stages itself gets, and what a Release's provenance names.
export const DEFAULT_SOURCE_REVISION = '5131300000000000000000000000000000000000';
export const DEFAULT_CODE_FINGERPRINT = `kxfp1:${ '51313'.padEnd(64, '0') }`;

// The test app's content is the 2027 Theme's, its own /about page, the admin
// plugin's, and the two pages of its test-only plugin. No plugin adds a
// template helper to core's.
const THEME_DIRECTORY = fileURLToPath(new URL('../../../themes/2027', import.meta.url));
const TEST_APP_DIRECTORY = fileURLToPath(new URL('../..', import.meta.url));

// Where each plugin with content is in this repository. In the built test app
// it is at plugins/<name>/.
const PLUGIN_DIRECTORIES = Object.freeze({
    admin: fileURLToPath(new URL('../../../plugins/admin', import.meta.url)),
    'integration-probe': fileURLToPath(new URL('../../integration-probe', import.meta.url)),
});

// As the built test app's registries export it (`contentRoots`).
export const PLUGIN_CONTENT_ROOTS = Object.freeze([
    Object.freeze({
        plugin: 'admin',
        pagesDirectory: 'plugins/admin/pages',
        templatesDirectory: 'plugins/admin/templates',
        staticAssetsDirectory: 'plugins/admin/static-assets',
    }),
    Object.freeze({ plugin: 'integration-probe', pagesDirectory: 'plugins/integration-probe/pages' }),
    Object.freeze({ plugin: 'integration-probe', pagesDirectory: 'plugins/integration-probe/panel/pages' }),
]);
const CORE_MANIFEST_FILE = fileURLToPath(new URL('../../../kixx/plugin.json', import.meta.url));

let testAppContent = null;
let published = null;


/**
 * Reads the test app's content: every content file of the theme, the test
 * app's own pages, and its plugins' content, by its path from the project root
 * of the built test app. Read once for the run.
 *
 * @returns {Promise<Object<string, Uint8Array>>} A new object on each call, so a caller may add files to it
 */
export async function readTestAppContent() {
    testAppContent ??= readContent();

    return { ...await testAppContent };
}

/**
 * Publishes the test app's content, with any extra files, to the build the
 * integration target runs, and assigns it. The target and the deploy key
 * come from the environment (see target.js), unless a test names a server
 * it started itself.
 *
 * Every test's Release holds the theme's files, so the theme's pages
 * render whichever Release was assigned last.
 *
 * @param {Object<string, Uint8Array|string>} [extraFiles] - Content files to add, by their path from the project root
 * @param {Object} [target] - Another test app to publish to
 * @param {string} [target.baseUrl] - Its origin
 * @param {string|null} [target.deployKey] - Its deploy key
 * @returns {Promise<{ releaseId: string, buildId: string, assignmentId: string, intent: string, uploaded: number }>}
 */
export async function publishTestAppContent(extraFiles = {}, target = {}) {
    return publishContent(await describeTestAppPublish(extraFiles, target));
}

/**
 * Stores a Release of the test app's content, with any extra files, and
 * assigns it to no build: the running build keeps serving what it served.
 * A test that makes its own build writes assigns the Release itself.
 *
 * @param {Object<string, Uint8Array|string>} [extraFiles] - Content files to add, by their path from the project root
 * @param {Object} [target] - Another test app to publish to, as for `publishTestAppContent()`
 * @returns {Promise<{ releaseId: string, uploaded: number }>}
 */
export async function stageRelease(extraFiles = {}, target = {}) {
    const { baseUrl, deployKey, ...content } = await describeTestAppPublish(extraFiles, target);

    const api = createApiClient({ baseUrl, deployKey, sendRequest: globalThis.fetch });
    const compilation = await compile(content);
    const discovery = await negotiate(api);
    const uploaded = await uploadMissingObjects(api, compilation, discovery);
    const releaseId = await createRelease(api, compilation, { sourceRevision: DEFAULT_SOURCE_REVISION });

    return { releaseId, uploaded };
}

/**
 * Publishes the test app's content once for the run. Every test file is
 * imported into one process, so they share the one publish through this
 * module, and none depends on another having run first.
 *
 * It only makes sure the build has been staged and serves the theme's
 * pages. A test that needs a particular Release assigned publishes it.
 *
 * @returns {Promise<{ releaseId: string, buildId: string, assignmentId: string, intent: string, uploaded: number }>}
 */
export function ensurePublished() {
    published ??= publishTestAppContent();

    return published;
}


/**
 * The commit an assignment names. The caller's, when it gave one. Otherwise
 * the commit the build already serves, so the publish leaves the live commit
 * where it was: its `liveSourceRevision`, or the commit of its code. A build
 * that doesn't exist yet, or records neither, gets the made-up default.
 *
 * @param {string} [sourceRevision] - The commit the caller named
 * @param {Object|null} build - The Build resource's attributes, or null for a build never assigned
 * @returns {string}
 */
export function chooseSourceRevision(sourceRevision, build) {
    if (isNonEmptyString(sourceRevision)) {
        return sourceRevision;
    }

    for (const revision of [ build?.liveSourceRevision, build?.code?.revision ]) {
        if (isNonEmptyString(revision)) {
            return revision;
        }
    }

    return DEFAULT_SOURCE_REVISION;
}

/**
 * Compiles content files and publishes them to the build the target runs:
 * negotiates the protocol, uploads the objects the store lacks, creates the
 * Release, and assigns it. The first assignment to a build pre-stages it
 * with code; later ones are content-only publishes.
 *
 * @param {Object} options
 * @param {string} options.baseUrl - The target's origin, for example http://127.0.0.1:2026
 * @param {string|null} options.deployKey - Sent as a bearer token. Null sends none, which only an open development server accepts.
 * @param {Object<string, Uint8Array|string>} options.files - Content files by their path from the project root
 * @param {Array<Object>} [options.pluginContentRoots] - The `contentRoots` export of the project's registry
 * @param {string[]} [options.templateHelpers] - The `templateHelpers` export of the project's registry
 * @param {string} [options.sourceRevision] - The commit the content comes from. Without one, see `chooseSourceRevision()`.
 * @param {string} [options.codeFingerprint] - The code fingerprint of that commit, used when the build is first staged
 * @param {Function} [options.fetch] - Defaults to the global fetch
 * @returns {Promise<{ releaseId: string, buildId: string, assignmentId: string, intent: string, uploaded: number }>}
 * @throws {Error} When the content has problems, the target speaks another protocol, or a request is refused
 */
export async function publishContent(options) {
    const {
        baseUrl,
        deployKey,
        files,
        pluginContentRoots = [],
        templateHelpers = [],
        sourceRevision,
        codeFingerprint = DEFAULT_CODE_FINGERPRINT,
        fetch: sendRequest = globalThis.fetch,
    } = options;

    const api = createApiClient({ baseUrl, deployKey, sendRequest });
    const compilation = await compile({ files, pluginContentRoots, templateHelpers });

    // 1. Discovery, before any write.
    const discovery = await negotiate(api);
    const buildId = discovery.runningBuildId;

    if (typeof buildId !== 'string' || buildId === '') {
        throw new Error('The target runs with no build id, so there is no build to publish to.');
    }

    // 2. Upload the objects the store lacks.
    const uploaded = await uploadMissingObjects(api, compilation, discovery);

    // 3. Create the Release. It is assigned to no build yet.
    const releaseId = await createRelease(api, compilation, {
        sourceRevision: sourceRevision ?? DEFAULT_SOURCE_REVISION,
        intendedForBuildId: buildId,
    });

    // 4. Assign it to the running build. A build never assigned is
    // pre-staged with its code; after that, content-only publishes must name
    // the fingerprint the build was staged with.
    const current = await api.request('GET', `/builds/${ encodeURIComponent(buildId) }`, undefined, [ 404 ]);
    const revision = chooseSourceRevision(sourceRevision, current?.data.attributes ?? null);

    const attributes = current === null
        ? {
            intent: 'prestage',
            releaseId,
            expectedAssignmentId: null,
            sourceRevision: revision,
            code: { revision, fingerprint: codeFingerprint },
        }
        : {
            intent: 'publish',
            releaseId,
            expectedAssignmentId: current.data.attributes.assignmentId,
            sourceRevision: revision,
            codeFingerprint: current.data.attributes.code?.fingerprint ?? codeFingerprint,
        };

    const build = await api.request(
        'PUT',
        `/builds/${ encodeURIComponent(buildId) }`,
        resource('Build', attributes, buildId),
    );

    return {
        releaseId,
        buildId,
        assignmentId: build.data.attributes.assignmentId,
        intent: attributes.intent,
        uploaded,
    };
}

// What `publishContent()` takes to publish the test app's content.
async function describeTestAppPublish(extraFiles, target) {
    const { baseUrl = getBaseUrl(), deployKey = getDeployKey() } = target;
    const { templateHelpers } = JSON.parse(fs.readFileSync(CORE_MANIFEST_FILE, 'utf8'));

    return {
        baseUrl,
        deployKey,
        files: { ...await readTestAppContent(), ...extraFiles },
        pluginContentRoots: PLUGIN_CONTENT_ROOTS,
        templateHelpers,
    };
}

async function compile({ files, pluginContentRoots, templateHelpers }) {
    const compilation = await compileContent({
        source: createMemoryContentSource(files),
        pluginContentRoots,
        templateHelpers,
    });

    if (!compilation.release) {
        const problems = compilation.report.problems.map(({ code, filepath }) => `${ code } ${ filepath }`);
        throw new Error(`The content didn't compile into a Release: ${ problems.join('; ') }`);
    }

    return compilation;
}

// Resolves the discovery attributes, or stops unless every version is one
// this client speaks.
async function negotiate(api) {
    const discovery = (await api.request('GET', '/')).data.attributes;

    if (
        discovery.buildAssignmentProtocolVersion !== PROTOCOL_VERSION
        || discovery.contentContractVersion !== CONTENT_CONTRACT_VERSION
        || discovery.addressingFormat !== ADDRESSING_FORMAT
    ) {
        throw new Error(
            'The target speaks another Publishing API protocol: '
            + `protocol ${ discovery.buildAssignmentProtocolVersion }, `
            + `contract ${ discovery.contentContractVersion }, `
            + `addressing ${ discovery.addressingFormat }.`,
        );
    }

    return discovery;
}

// Resolves how many objects it uploaded.
async function uploadMissingObjects(api, compilation, discovery) {
    const stored = new Set();
    const hashes = [ ...new Set(compilation.objects.map(({ hash }) => hash)) ];

    for (let index = 0; index < hashes.length; index += discovery.limits.maxObjectStatusIds) {
        const objectIds = hashes.slice(index, index + discovery.limits.maxObjectStatusIds);
        const status = await api.request('POST', '/objects/status', resource('ObjectStatus', { objectIds }));

        for (const { id } of status.data) {
            stored.add(id);
        }
    }

    let uploaded = 0;

    for (const object of compilation.objects) {
        if (!stored.has(object.hash)) {
            await api.putObject(object.hash, toBytes(serializeContentObject(object)));
            stored.add(object.hash);
            uploaded += 1;
        }
    }

    return uploaded;
}

// Resolves the Release's id. Publishing content the store holds as a
// Release returns that Release, with its first provenance.
async function createRelease(api, compilation, provenance) {
    const release = await api.request('POST', '/releases', resource('Release', {
        manifest: compilation.release.manifest,
        provenance,
    }));

    return release.data.id;
}

// An object is stored as text or as bytes.
function toBytes(value) {
    return typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
}

function resource(type, attributes, id) {
    return { data: { type, ...(id === undefined ? {} : { id }), attributes } };
}

function createApiClient({ baseUrl, deployKey, sendRequest }) {
    const root = `${ baseUrl.replace(/\/$/, '') }/publishing-api/v1`;
    const authorization = deployKey ? { authorization: `Bearer ${ deployKey }` } : {};

    // Resolves the response document, or null for a status the caller
    // allows. The error names the request and the server's error codes,
    // never a header.
    async function send(method, pathname, init, allowedStatuses = []) {
        const response = await sendRequest(`${ root }${ pathname }`, {
            method,
            ...init,
            headers: { ...authorization, ...init.headers },
        });

        if (allowedStatuses.includes(response.status)) {
            await response.arrayBuffer();
            return null;
        }

        const text = await response.text();

        if (!response.ok) {
            throw new Error(`${ method } ${ pathname } answered ${ response.status }: ${ describeErrors(text) }`);
        }

        return JSON.parse(text);
    }

    return {
        request(method, pathname, document, allowedStatuses) {
            if (document === undefined) {
                return send(method, pathname, { headers: {} }, allowedStatuses);
            }

            return send(method, pathname, {
                headers: { 'content-type': JSON_API },
                body: JSON.stringify(document),
            }, allowedStatuses);
        },

        // Raw bytes, with no envelope. The server refuses an upload without
        // a Content-Length; fetch() sends one for a byte array.
        putObject(objectId, bytes) {
            return send('PUT', `/objects/${ objectId }`, {
                headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.byteLength) },
                body: bytes,
            });
        },
    };
}

function describeErrors(text) {
    try {
        const { errors } = JSON.parse(text);
        return errors.map(({ code, detail, source }) => [ code, detail, source ].filter(Boolean).join(' ')).join('; ');
    } catch {
        return 'no error document';
    }
}

async function readContent() {
    const files = {};

    await readDirectories(files, THEME_DIRECTORY, listContentDirectories([]), '');

    // Overlaid on the theme's pages in the built test app.
    await readDirectories(files, TEST_APP_DIRECTORY, [ 'pages' ], '');

    for (const { plugin, ...roots } of PLUGIN_CONTENT_ROOTS) {
        const prefix = `plugins/${ plugin }/`;
        const directories = Object.values(roots).map((directory) => directory.slice(prefix.length));

        // eslint-disable-next-line no-await-in-loop
        await readDirectories(files, PLUGIN_DIRECTORIES[plugin], directories, prefix);
    }

    return files;
}

async function readDirectories(files, root, directories, prefix) {
    const source = createFileSystemContentSource(root);

    for (const directory of directories) {
        const { entries } = await source.listFiles(directory);

        for (const entry of entries) {
            const filepath = `${ directory }/${ entry.path }`;
            files[`${ prefix }${ filepath }`] = new Uint8Array(await source.readFile(filepath));
        }
    }
}
