/**
 * One deploy with everything it talks to, for tests of `runDeploy()`: a
 * project in a memory file system, stand-ins for git, the bundler, and the
 * project's tooling, the fake Cloudflare account, and the fake Publishing
 * API site. Each records what it was asked in `events`, in order, as
 * `git.<function>`, `compile`, `bundle`, `cf.<method>`, `site.<method>`, and
 * `wait`.
 *
 * The site runs the build the account's Worker serves, as a deployed Kixx
 * app does: an upload to the account changes what the site answers.
 *
 * With no options the Worker serves "build-1", staged from another commit
 * with other code, so the deploy is a `code` deploy that succeeds.
 */

import BundleError from '../../lib/bundler/bundle-error.js';
import { CommitNotPushedError, GitFetchFailedError, WorkingTreeDirtyError } from '../../lib/git/errors.js';
import { CLOUDFLARE_CONFIG_TEXT, CLOUDFLARE_TOOLING } from './cloudflare-project.js';
import createFakeCloudflareAccount from './fake-cloudflare-account.js';
import createFakePublishingSite from './fake-publishing-site.js';
import createMemoryFileSystem from './memory-file-system.js';


export const PROJECT = '/work/my-site';
export const WORKER = 'my-site';
export const ORIGIN = 'https://www.example.com';
export const ORIGIN_URL = 'https://git.example.com/site.git';

export const HEAD = 'a'.repeat(40);
export const LIVE = 'b'.repeat(40);
export const FINGERPRINT = `kxfp1:${ '1'.repeat(64) }`;
export const OTHER_FINGERPRINT = `kxfp1:${ '2'.repeat(64) }`;

export const RUNNING_BUILD_ID = 'build-1';
export const NEW_BUILD_ID = '2026-12-09T17-03-11Z-abc123';

// Sentinels: no result, progress line, error, or file may hold one.
export const TOKEN = `sentinel-token-${ Math.random().toString(16).slice(2) }`;
export const DEPLOY_KEY = `sentinel-deploy-key-${ Math.random().toString(16).slice(2) }`;

export const MANIFEST = [
    '# @required-outside-development',
    'DEPLOY_KEY_HASH=',
    '# @optional',
    'API_KEY=',
    '',
].join('\n');

/** `cloudflare-config.jsonc` with every id recorded, as provisioning leaves it. */
export const CONFIG_TEXT = CLOUDFLARE_CONFIG_TEXT
    .replace('replace-with-key-value-namespace-id', 'kv-key-value-id')
    .replace('replace-with-content-namespace-id', 'kv-content-id');

const CLOUDFLARE_WRITES = Object.freeze([
    'createKVNamespace',
    'patchScriptSecrets',
    'uploadScript',
    'enableScriptSubdomain',
    'attachWorkerDomain',
]);

/**
 * @param {Object} [options]
 * @param {'running'|'placeholder'|'none'} [options.worker='running'] - What the account holds: a Worker serving
 *     `RUNNING_BUILD_ID`, the placeholder (no `BUILD_ID`), or no Worker
 * @param {string[]} [options.workerSecrets] - The Worker's secret names
 * @param {Object<string, Object>} [options.builds] - The site's build pointers
 * @param {Object<string, number>} [options.protocolVersions] - Running build id to protocol
 * @param {function(Object): (string|null|undefined)} [options.readRunningBuildId] - Replaces "what the Worker serves";
 *     given the default reader's answer
 * @param {Object<string, string>} [options.files] - More project files, by absolute path; a null value removes one
 * @param {string} [options.configText] - Replaces `cloudflare-config.jsonc`
 * @param {Object} [options.account] - More options for the fake account
 * @param {Object} [options.siteFailures]
 * @param {boolean} [options.dirty] @param {boolean} [options.pushed] @param {boolean|'fetch-failed'} [options.contained]
 * @param {Array<Object>} [options.problems] - Content problems
 * @param {boolean} [options.bundleFails]
 * @param {Object} [options.args] - Merged over the arguments of `runDeploy()`
 * @returns {Object}
 */
export function makeDeployScenario(options) {
    const {
        worker = 'running',
        workerSecrets = [ 'API_KEY', 'DEPLOY_KEY_HASH' ],
        builds = { [RUNNING_BUILD_ID]: makePointer() },
        protocolVersions = {},
        readRunningBuildId,
        files = {},
        configText = CONFIG_TEXT,
        account: accountOptions = {},
        siteFailures = {},
        dirty = false,
        pushed = true,
        contained = true,
        problems = [],
        bundleFails = false,
        args: overrides = {},
    } = options ?? {};

    const events = [];
    const progress = [];
    const waits = [];

    const account = createFakeCloudflareAccount({
        ...makeAccountOptions(worker, workerSecrets),
        ...accountOptions,
    });

    // One log for every collaborator, so a test can assert the order.
    for (const [ name, method ] of Object.entries(account)) {
        if (typeof method === 'function' && name !== 'callsTo' && name !== 'wasSecretTextSent') {
            account[name] = (...methodArgs) => {
                events.push(`cf.${ name }`);
                return method(...methodArgs);
            };
        }
    }

    const readServedBuildId = () => {
        const script = account.state.scripts.get(WORKER);
        const versionId = script?.deployments[0]?.versions[0]?.version_id;
        const binding = script?.versionRecords.get(versionId)?.bindings.find(({ name }) => name === 'BUILD_ID');

        return binding ? binding.text : undefined;
    };

    const site = createFakePublishingSite({
        origin: ORIGIN,
        readRunningBuildId: readRunningBuildId ? () => readRunningBuildId(readServedBuildId()) : readServedBuildId,
        builds,
        protocolVersions,
        storedIds: [ 'hash-css' ],
        events,
        failures: siteFailures,
    });

    const fileEntries = {
        [`${ PROJECT }/cloudflare-config.jsonc`]: configText,
        [`${ PROJECT }/example.env.secrets`]: MANIFEST,
        ...files,
    };

    const fileSystem = createMemoryFileSystem(Object.fromEntries(
        Object.entries(fileEntries).filter(([ , text ]) => text !== null),
    ));

    const compilation = makeCompilation(problems);
    const git = makeGit({ events, dirty, pushed, contained });

    const args = {
        projectDirectory: PROJECT,
        environment: 'production',
        tooling: makeTooling({ events, compilation }),
        config: { app: { environments: { production: { branch: 'main', origin: ORIGIN } } } },
        secrets: {},
        secretsFilepaths: [ `${ PROJECT }/.kixx/secrets.json` ],
        env: { CLOUDFLARE_API_TOKEN: TOKEN, KIXX_DEPLOY_KEY: DEPLOY_KEY },
        git,
        createCloudflareClient: () => account,
        createPublishingClient: () => site.createClient(),
        fileSystem,
        async bundleModules() {
            events.push('bundle');

            if (bundleFails) {
                throw new BundleError([
                    { importer: './app/app.js', specifier: './missing.js', line: 3, column: 0, message: 'Module not found' },
                ]);
            }

            return {
                entry: './cloudflare-server.js',
                modules: new Map([
                    [ './cloudflare-server.js', { name: './cloudflare-server.js', source: 'export default {};\n' } ],
                    [ './app/app.js', { name: './app/app.js', source: 'export const app = 1;\n' } ],
                ]),
            };
        },
        now: () => new Date('2026-12-09T17:03:11.000Z'),
        generateUniqueId: () => 'abc123',
        async wait(milliseconds) {
            events.push('wait');
            waits.push(milliseconds);
        },
        onProgress: (message) => progress.push(message),
        stderr: { write() {} },
        ...overrides,
    };

    return {
        args,
        events,
        progress,
        waits,
        account,
        site,
        git,
        fileSystem,
        compilation,

        /** The Cloudflare writes and the Publishing API writes, in order. */
        writes() {
            return events.filter((event) => {
                return CLOUDFLARE_WRITES.some((name) => event === `cf.${ name }`) || site.writes().includes(event);
            });
        },

        /** The record of the version the Worker serves. */
        servedVersion() {
            const script = account.state.scripts.get(WORKER);

            return script.versionRecords.get(script.deployments[0].versions[0].version_id);
        },

        /** Everything a run printed or returned, as one string, for a sentinel search. */
        everythingSaid(result, error) {
            return JSON.stringify({
                progress,
                result: result ?? null,
                error: error ? { message: error.message, data: error.data ?? null, cause: error.cause?.message ?? null } : null,
            });
        },
    };
}

/**
 * A build pointer of the site, as the running build has by default: staged
 * from another commit, with other code, serving content from a commit the
 * checked-out one contains.
 * @param {Object} [overrides]
 * @returns {Object}
 */
export function makePointer(overrides) {
    return {
        releaseId: 'release-live',
        assignmentId: 'assignment-0',
        code: { revision: LIVE, fingerprint: OTHER_FINGERPRINT },
        liveSourceRevision: LIVE,
        ...overrides,
    };
}

export async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }

    return null;
}

function makeAccountOptions(worker, workerSecrets) {
    if (worker === 'none') {
        return {};
    }

    const running = worker === 'running';

    const bindings = running
        ? [
            { type: 'plain_text', name: 'BUILD_ID', text: RUNNING_BUILD_ID },
            { type: 'plain_text', name: 'ENVIRONMENT', text: 'production' },
            { type: 'plain_text', name: 'BRANCH', text: 'main' },
        ]
        : [];

    return {
        scripts: {
            [WORKER]: {
                versions: [ { id: 'v1', bindings } ],
                deployments: [ { id: 'd1', versions: [ { version_id: 'v1', percentage: 100 } ] } ],
                secrets: workerSecrets,
                workersDev: true,
            },
        },
        durableObjectNamespaces: running
            ? [ {
                id: 'do-1',
                class: 'ContentAddressableIndexStore',
                name: `${ WORKER }_ContentAddressableIndexStore`,
                script: WORKER,
                use_sqlite: true,
            } ]
            : [],
    };
}

function makeCompilation(problems) {
    const objects = [
        { type: 'StaticAsset', pathname: 'site.css', payload: 'payload', hash: 'hash-css', size: 4, sourceFiles: [ 'static-assets/site.css' ] },
        { type: 'PageTemplate', pathname: '/page.html', payload: 'payload', hash: 'hash-page', size: 12, sourceFiles: [ 'pages/page.html' ] },
    ];

    return {
        objects,
        release: problems.length > 0 ? null : { manifest: { entries: objects.map(({ hash }) => hash) } },
        report: {
            problems,
            pages: problems.filter(({ page }) => page).map((problem) => ({ pathname: problem.page, problems: [ problem ] })),
            unmatchedFiles: [],
        },
        graph: { pages: [ { pathname: '/' } ] },
    };
}

// The project's own modules: the Cloudflare stand-ins of
// `cloudflare-project.js`, and what a publish takes from core.
function makeTooling({ events, compilation }) {
    const entries = [ 'app/app.js', 'pages/page.html', 'static-assets/site.css' ].map((filepath) => {
        return { path: filepath, mode: '100644', oid: '3'.repeat(40) };
    });

    return Object.freeze({
        ...CLOUDFLARE_TOOLING,
        tooling: {
            ...CLOUDFLARE_TOOLING.tooling,
            CONTENT_CONTRACT_VERSION: 2,
            ADDRESSING_FORMAT: 4,
            async compileProjectContent() {
                events.push('compile');
                return compilation;
            },
            parseGitLsTree: () => entries,
            listPluginContentRoots: () => [],
            computeCodeFingerprint: async () => FINGERPRINT,
            isValidGitObjectId: (value) => /^[0-9a-f]{40}$/.test(value),
            serializeContentObject: (object) => `bytes of ${ object.hash }`,
        },
        createFileSystemContentSource: (directory) => ({ sourceRoot: directory }),
        loadBuildId: async () => ({
            isValidBuildId: (value) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(value) && !value.includes('..'),
        }),
        // Core's rule: a required secret the Worker lacks is missing, and a
        // secret the manifest doesn't declare is extra.
        loadSecretNames: async () => ({
            compareSecretNames: ({ manifest, liveNames }) => {
                const declared = [ ...manifest.required, ...manifest.optional, ...manifest.requiredOutsideDevelopment ];

                return {
                    missing: [ ...manifest.required, ...manifest.requiredOutsideDevelopment ]
                        .filter((name) => !liveNames.includes(name))
                        .sort(),
                    extra: liveNames.filter((name) => !declared.includes(name)).sort(),
                };
            },
        }),
    });
}

// The functions of lib/git/repository.js.
function makeGit({ events, dirty, pushed, contained }) {
    const calls = { containsCommit: [] };

    return {
        calls,

        async describeRepository() {
            events.push('git.describeRepository');
            return { head: HEAD, isShallow: false, originUrl: ORIGIN_URL };
        },

        async assertCleanWorkingTree() {
            events.push('git.assertCleanWorkingTree');

            if (dirty) {
                throw new WorkingTreeDirtyError('The working tree has 1 change that is not committed.', {
                    data: { entries: [ { status: ' M', path: 'pages/page.html' } ] },
                });
            }
        },

        async listTree() {
            events.push('git.listTree');
            return new Uint8Array();
        },

        async assertPushed() {
            events.push('git.assertPushed');

            if (!pushed) {
                throw new CommitNotPushedError('The commit is not on the branch "main".', {
                    data: { branch: 'main', head: HEAD, reason: 'not-contained' },
                });
            }

            return { fetched: false };
        },

        async containsCommit(args) {
            events.push('git.containsCommit');
            calls.containsCommit.push(args);

            if (contained === 'fetch-failed') {
                throw new GitFetchFailedError('git could not fetch the branch "main".');
            }

            return { contained, fetched: false };
        },
    };
}
