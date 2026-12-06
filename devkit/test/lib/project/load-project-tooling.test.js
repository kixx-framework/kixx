import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import { getExitCodeForError } from '../../../lib/exit-codes.js';
import loadProjectTooling, { REQUIRED_TOOLING_EXPORTS } from '../../../lib/project/load-project-tooling.js';
import { withTemporaryDirectory } from '../../helpers/temporary-project.js';


const TOOLING = 'kixx/tooling/mod.js';
const PROJECT_FILE_SYSTEM = 'kixx/adapters/node/tooling/lib/project-file-system.js';
const CONTENT_SOURCE = 'kixx/adapters/node/content-compiler/lib/file-system-content-source.js';

const VIRTUAL_HOSTS = 'virtual-hosts.js';
const NODE_REGISTRY = 'node-registry.generated.js';
const APP = 'app/app.js';
const BUILD_APPLICATION = 'kixx/adapters/node/server/lib/build-node-application.js';
const DEPLOY_KEY = 'kixx/deploy-key/mod.js';
const BUILD_ID = 'kixx/utils/build-id.js';
const READ_CONFIG = 'kixx/config/read-config.js';
const SECRETS_MANIFEST = 'kixx/config/secrets-manifest.js';

// What loadProjectTooling() imports for every command.
const MODULE_PATHS = [ TOOLING, PROJECT_FILE_SYSTEM, CONTENT_SOURCE ];

// What loadApplication() imports, in order.
const APPLICATION_MODULE_PATHS = [ NODE_REGISTRY, APP, BUILD_APPLICATION ];

// All eleven modules the loader may import.
const ALL_MODULE_PATHS = [
    ...MODULE_PATHS,
    VIRTUAL_HOSTS,
    ...APPLICATION_MODULE_PATHS,
    DEPLOY_KEY,
    BUILD_ID,
    READ_CONFIG,
    SECRETS_MANIFEST,
];

function noop() {}

// Every module the loader may import, as a project exports it.
function makeModules() {
    return {
        [TOOLING]: Object.fromEntries(REQUIRED_TOOLING_EXPORTS.map((name) => [ name, noop ])),
        [PROJECT_FILE_SYSTEM]: { createProjectFileSystem: noop },
        [CONTENT_SOURCE]: { createFileSystemContentSource: noop },
        [VIRTUAL_HOSTS]: { default: [ { hostname: '*', routes: [] } ] },
        [NODE_REGISTRY]: { plugins: new Map() },
        [APP]: { register: noop },
        [BUILD_APPLICATION]: { buildNodeApplication: noop },
        [DEPLOY_KEY]: { generateDeployKey: noop, verifyDeployKey: noop },
        [BUILD_ID]: { isValidBuildId: noop, validateBuildId: noop },
        [READ_CONFIG]: { readConfig: noop },
        [SECRETS_MANIFEST]: { compareSecretNames: noop, parseSecretsManifest: noop },
    };
}

// Writes an empty file for each module path, so the loader finds them. The
// fake importer supplies what each one exports.
async function writeModuleFiles(directory, modulePaths) {
    for (const modulePath of modulePaths) {
        const filepath = path.join(directory, ...modulePath.split('/'));

        await fsp.mkdir(path.dirname(filepath), { recursive: true });
        await fsp.writeFile(filepath, '');
    }
}

function makeImporter(directory, modules) {
    const urls = [];

    const importModule = async (url) => {
        urls.push(url);

        for (const modulePath of ALL_MODULE_PATHS) {
            if (url === pathToFileURL(path.join(directory, ...modulePath.split('/'))).href) {
                return modules[modulePath];
            }
        }

        throw new Error(`unexpected import of ${ url }`);
    };

    return { importModule, urls };
}

async function catchRejection(promise) {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    return null;
}


describe('loadProjectTooling()', ({ it }) => {

    it('imports the project\'s three core modules by file URL, and nothing else', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, MODULE_PATHS);

            const { importModule, urls } = makeImporter(directory, makeModules());

            await loadProjectTooling(directory, { importModule });

            assertEqual(3, urls.length);

            for (const [ index, modulePath ] of MODULE_PATHS.entries()) {
                assertMatches(/^file:\/\//, urls[index]);
                assert(urls[index].endsWith(`/${ modulePath }`), `imports ${ modulePath }`);
            }
        });
    });

    it('resolves the tooling namespace and the two factories, frozen', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, MODULE_PATHS);

            const modules = makeModules();
            const { importModule } = makeImporter(directory, modules);
            const loaded = await loadProjectTooling(directory, { importModule });

            assertEqual(
                'tooling,createProjectFileSystem,createFileSystemContentSource,loadVirtualHosts,loadApplication,loadDeployKey,'
                + 'loadBuildId,loadConfigReader,loadSecretNames',
                Object.keys(loaded).join(','),
            );
            assertEqual(modules[TOOLING], loaded.tooling);
            assertEqual(modules[PROJECT_FILE_SYSTEM].createProjectFileSystem, loaded.createProjectFileSystem);
            assertEqual(modules[CONTENT_SOURCE].createFileSystemContentSource, loaded.createFileSystemContentSource);
            assert(Object.isFrozen(loaded), 'frozen');
        });
    });

    it('rejects with UnsupportedProjectVersion, naming the file, when a module is missing', async () => {
        for (const missing of MODULE_PATHS) {
            // eslint-disable-next-line no-await-in-loop
            await withTemporaryDirectory(async (directory) => {
                await writeModuleFiles(directory, MODULE_PATHS.filter((modulePath) => modulePath !== missing));

                const { importModule } = makeImporter(directory, makeModules());
                const error = await catchRejection(loadProjectTooling(directory, { importModule }));

                assert(error, `expected a rejection without ${ missing }`);
                assertEqual('UnsupportedProjectVersion', error.code);
                assertEqual(3, getExitCodeForError(error));
                assertMatches(missing, error.message);
                assertMatches(path.join(directory, ...missing.split('/')), error.message);
            });
        }
    });

    it('rejects with UnsupportedProjectVersion when the tooling lacks an export the devkit calls', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, MODULE_PATHS);

            const modules = makeModules();
            delete modules[TOOLING][REQUIRED_TOOLING_EXPORTS[0]];

            const { importModule } = makeImporter(directory, modules);
            const error = await catchRejection(loadProjectTooling(directory, { importModule }));

            assert(error, 'expected a rejection');
            assertEqual('UnsupportedProjectVersion', error.code);
            assertMatches(TOOLING, error.message);
            assertMatches(`${ REQUIRED_TOOLING_EXPORTS[0] }()`, error.message);
        });
    });

    it('rejects with UnsupportedProjectVersion when an adapter module lacks its factory', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, MODULE_PATHS);

            const modules = makeModules();
            modules[CONTENT_SOURCE] = {};

            const { importModule } = makeImporter(directory, modules);
            const error = await catchRejection(loadProjectTooling(directory, { importModule }));

            assert(error, 'expected a rejection');
            assertEqual('UnsupportedProjectVersion', error.code);
            assertMatches('createFileSystemContentSource()', error.message);
        });
    });

    it('lets a module that fails to load reject as it is', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, MODULE_PATHS);

            const failure = new SyntaxError('Unexpected token');
            const error = await catchRejection(loadProjectTooling(directory, {
                importModule: async () => {
                    throw failure;
                },
            }));

            assertEqual(failure, error);
            assertEqual(1, getExitCodeForError(error));
        });
    });

    it('imports no app module until a lazy loader is called', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS);

            const { importModule, urls } = makeImporter(directory, makeModules());
            const loaded = await loadProjectTooling(directory, { importModule });

            assertEqual(3, urls.length);
            assertEqual('function', typeof loaded.loadVirtualHosts);
            assertEqual('function', typeof loaded.loadApplication);
            assertEqual('function', typeof loaded.loadDeployKey);
            assertEqual('function', typeof loaded.loadBuildId);
            assertEqual(3, urls.length);
        });
    });

    it('needs no app file to load the tooling', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, MODULE_PATHS);

            const { importModule } = makeImporter(directory, makeModules());
            const loaded = await loadProjectTooling(directory, { importModule });

            assert(Object.isFrozen(loaded), 'loaded');
        });
    });

    it('loadVirtualHosts() imports only virtual-hosts.js, by file URL, and resolves its default export', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS);

            const modules = makeModules();
            const { importModule, urls } = makeImporter(directory, modules);
            const loaded = await loadProjectTooling(directory, { importModule });

            const virtualHosts = await loaded.loadVirtualHosts();

            assertEqual(modules[VIRTUAL_HOSTS].default, virtualHosts);
            assertEqual(4, urls.length);
            assertMatches(/^file:\/\//, urls[3]);
            assert(urls[3].endsWith(`/${ VIRTUAL_HOSTS }`), 'imports virtual-hosts.js');
        });
    });

    it('loadApplication() imports only the registry, the app, and core\'s build step, by file URL', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS);

            const modules = makeModules();
            const { importModule, urls } = makeImporter(directory, modules);
            const loaded = await loadProjectTooling(directory, { importModule });

            const application = await loaded.loadApplication();

            assertEqual('registry,app,buildNodeApplication', Object.keys(application).join(','));
            assert(Object.isFrozen(application), 'frozen');
            assertEqual(modules[NODE_REGISTRY], application.registry);
            assertEqual(modules[APP], application.app);
            assertEqual(modules[BUILD_APPLICATION].buildNodeApplication, application.buildNodeApplication);

            assertEqual(6, urls.length);

            for (const [ index, modulePath ] of APPLICATION_MODULE_PATHS.entries()) {
                assertMatches(/^file:\/\//, urls[3 + index]);
                assert(urls[3 + index].endsWith(`/${ modulePath }`), `imports ${ modulePath }`);
            }
        });
    });

    it('rejects with a UsageError naming the file when virtual-hosts.js or app/app.js is missing', async () => {
        const cases = [
            { missing: VIRTUAL_HOSTS, call: (loaded) => loaded.loadVirtualHosts() },
            { missing: APP, call: (loaded) => loaded.loadApplication() },
        ];

        for (const { missing, call } of cases) {
            // eslint-disable-next-line no-await-in-loop
            await withTemporaryDirectory(async (directory) => {
                await writeModuleFiles(directory, ALL_MODULE_PATHS.filter((modulePath) => modulePath !== missing));

                const { importModule } = makeImporter(directory, makeModules());
                const loaded = await loadProjectTooling(directory, { importModule });
                const error = await catchRejection(call(loaded));

                assert(error, `expected a rejection without ${ missing }`);
                assertEqual('UsageError', error.code);
                assertEqual(2, getExitCodeForError(error));
                assertMatches(missing, error.message);
                assertMatches(path.join(directory, ...missing.split('/')), error.message);
            });
        }
    });

    it('rejects with a UsageError that says to run generate when the registry is missing', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS.filter((modulePath) => modulePath !== NODE_REGISTRY));

            const { importModule, urls } = makeImporter(directory, makeModules());
            const loaded = await loadProjectTooling(directory, { importModule });
            const error = await catchRejection(loaded.loadApplication());

            assert(error, 'expected a rejection');
            assertEqual('UsageError', error.code);
            assertEqual(2, getExitCodeForError(error));
            assertMatches(NODE_REGISTRY, error.message);
            assertMatches('kixx-dev generate', error.message);

            // Nothing of the app was imported.
            assertEqual(3, urls.length);
        });
    });

    it('rejects with UnsupportedProjectVersion when core has no build step', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS.filter((modulePath) => modulePath !== BUILD_APPLICATION));

            const { importModule } = makeImporter(directory, makeModules());
            const loaded = await loadProjectTooling(directory, { importModule });
            const error = await catchRejection(loaded.loadApplication());

            assert(error, 'expected a rejection');
            assertEqual('UnsupportedProjectVersion', error.code);
            assertEqual(3, getExitCodeForError(error));
            assertMatches(BUILD_APPLICATION, error.message);
        });
    });

    it('rejects with UnsupportedProjectVersion when the build step lacks buildNodeApplication()', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS);

            const modules = makeModules();
            modules[BUILD_APPLICATION] = {};

            const { importModule } = makeImporter(directory, modules);
            const loaded = await loadProjectTooling(directory, { importModule });
            const error = await catchRejection(loaded.loadApplication());

            assert(error, 'expected a rejection');
            assertEqual('UnsupportedProjectVersion', error.code);
            assertMatches('buildNodeApplication()', error.message);
        });
    });

    it('loadDeployKey() imports only core\'s deploy key module, by file URL, and resolves generateDeployKey() alone', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS);

            const modules = makeModules();
            const { importModule, urls } = makeImporter(directory, modules);
            const loaded = await loadProjectTooling(directory, { importModule });

            const deployKey = await loaded.loadDeployKey();

            assertEqual('generateDeployKey', Object.keys(deployKey).join(','));
            assert(Object.isFrozen(deployKey), 'frozen');
            assertEqual(modules[DEPLOY_KEY].generateDeployKey, deployKey.generateDeployKey);

            assertEqual(4, urls.length);
            assertMatches(/^file:\/\//, urls[3]);
            assert(urls[3].endsWith(`/${ DEPLOY_KEY }`), 'imports kixx/deploy-key/mod.js');
        });
    });

    it('imports the deploy key module for loadDeployKey() alone', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS);

            const { importModule, urls } = makeImporter(directory, makeModules());
            const loaded = await loadProjectTooling(directory, { importModule });

            await loaded.loadVirtualHosts();
            await loaded.loadApplication();

            await loaded.loadBuildId();

            assertEqual(8, urls.length);
            assert(!urls.some((url) => url.endsWith(`/${ DEPLOY_KEY }`)), 'another loader imported kixx/deploy-key/mod.js');
        });
    });

    it('needs no deploy key module to load the tooling or the app', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS.filter((modulePath) => modulePath !== DEPLOY_KEY));

            const { importModule } = makeImporter(directory, makeModules());
            const loaded = await loadProjectTooling(directory, { importModule });

            await loaded.loadVirtualHosts();
            await loaded.loadApplication();

            const error = await catchRejection(loaded.loadDeployKey());

            assert(error, 'expected a rejection');
            assertEqual('UnsupportedProjectVersion', error.code);
            assertEqual(3, getExitCodeForError(error));
            assertMatches(DEPLOY_KEY, error.message);
            assertMatches(path.join(directory, ...DEPLOY_KEY.split('/')), error.message);
        });
    });

    it('rejects with UnsupportedProjectVersion when the deploy key module lacks generateDeployKey()', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS);

            const modules = makeModules();
            modules[DEPLOY_KEY] = { verifyDeployKey: noop };

            const { importModule } = makeImporter(directory, modules);
            const loaded = await loadProjectTooling(directory, { importModule });
            const error = await catchRejection(loaded.loadDeployKey());

            assert(error, 'expected a rejection');
            assertEqual('UnsupportedProjectVersion', error.code);
            assertEqual(3, getExitCodeForError(error));
            assertMatches(DEPLOY_KEY, error.message);
            assertMatches('generateDeployKey()', error.message);
        });
    });

    it('loadBuildId() imports only core\'s build id module, by file URL, and resolves isValidBuildId() alone', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS);

            const modules = makeModules();
            const { importModule, urls } = makeImporter(directory, modules);
            const loaded = await loadProjectTooling(directory, { importModule });

            const buildId = await loaded.loadBuildId();

            assertEqual('isValidBuildId', Object.keys(buildId).join(','));
            assert(Object.isFrozen(buildId), 'frozen');
            assertEqual(modules[BUILD_ID].isValidBuildId, buildId.isValidBuildId);

            assertEqual(4, urls.length);
            assertMatches(/^file:\/\//, urls[3]);
            assert(urls[3].endsWith(`/${ BUILD_ID }`), 'imports kixx/utils/build-id.js');
        });
    });

    it('imports the build id module for loadBuildId() alone', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS);

            const { importModule, urls } = makeImporter(directory, makeModules());
            const loaded = await loadProjectTooling(directory, { importModule });

            await loaded.loadVirtualHosts();
            await loaded.loadApplication();
            await loaded.loadDeployKey();

            assertEqual(8, urls.length);
            assert(!urls.some((url) => url.endsWith(`/${ BUILD_ID }`)), 'another loader imported kixx/utils/build-id.js');
        });
    });

    it('needs no build id module to load the tooling, the app, or the deploy key module', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS.filter((modulePath) => modulePath !== BUILD_ID));

            const { importModule } = makeImporter(directory, makeModules());
            const loaded = await loadProjectTooling(directory, { importModule });

            await loaded.loadVirtualHosts();
            await loaded.loadApplication();
            await loaded.loadDeployKey();

            const error = await catchRejection(loaded.loadBuildId());

            assert(error, 'expected a rejection');
            assertEqual('UnsupportedProjectVersion', error.code);
            assertEqual(3, getExitCodeForError(error));
            assertMatches(BUILD_ID, error.message);
            assertMatches(path.join(directory, ...BUILD_ID.split('/')), error.message);
        });
    });

    it('rejects with UnsupportedProjectVersion when the build id module lacks isValidBuildId()', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS);

            const modules = makeModules();
            modules[BUILD_ID] = { validateBuildId: noop };

            const { importModule } = makeImporter(directory, modules);
            const loaded = await loadProjectTooling(directory, { importModule });
            const error = await catchRejection(loaded.loadBuildId());

            assert(error, 'expected a rejection');
            assertEqual('UnsupportedProjectVersion', error.code);
            assertEqual(3, getExitCodeForError(error));
            assertMatches(BUILD_ID, error.message);
            assertMatches('isValidBuildId()', error.message);
        });
    });

    for (const [ loaderName, modulePath, exportName ] of [
        [ 'loadConfigReader', READ_CONFIG, 'readConfig' ],
        [ 'loadSecretNames', SECRETS_MANIFEST, 'compareSecretNames' ],
    ]) {
        it(`${ loaderName }() imports only ${ modulePath }, and resolves ${ exportName }() alone`, async () => {
            await withTemporaryDirectory(async (directory) => {
                await writeModuleFiles(directory, ALL_MODULE_PATHS);

                const modules = makeModules();
                const { importModule, urls } = makeImporter(directory, modules);
                const loaded = await loadProjectTooling(directory, { importModule });

                const result = await loaded[loaderName]();

                assertEqual(exportName, Object.keys(result).join(','));
                assert(Object.isFrozen(result), 'frozen');
                assertEqual(modules[modulePath][exportName], result[exportName]);
                assertEqual(4, urls.length);
                assert(urls[3].endsWith(`/${ modulePath }`), `imports ${ modulePath }`);
            });
        });

        it(`${ loaderName }() refuses a project without ${ modulePath } with exit 3`, async () => {
            await withTemporaryDirectory(async (directory) => {
                await writeModuleFiles(directory, ALL_MODULE_PATHS.filter((entry) => entry !== modulePath));

                const { importModule } = makeImporter(directory, makeModules());
                const loaded = await loadProjectTooling(directory, { importModule });
                const error = await catchRejection(loaded[loaderName]());

                assertEqual('UnsupportedProjectVersion', error?.code);
                assertEqual(3, getExitCodeForError(error));
                assertMatches(modulePath, error.message);
            });
        });

        it(`${ loaderName }() refuses a module without ${ exportName }() with exit 3`, async () => {
            await withTemporaryDirectory(async (directory) => {
                await writeModuleFiles(directory, ALL_MODULE_PATHS);

                const modules = makeModules();
                modules[modulePath] = {};

                const { importModule } = makeImporter(directory, modules);
                const loaded = await loadProjectTooling(directory, { importModule });
                const error = await catchRejection(loaded[loaderName]());

                assertEqual('UnsupportedProjectVersion', error?.code);
                assertEqual(3, getExitCodeForError(error));
                assertMatches(`${ exportName }()`, error.message);
            });
        });
    }

    it('lets an app module that fails to load reject as it is', async () => {
        await withTemporaryDirectory(async (directory) => {
            await writeModuleFiles(directory, ALL_MODULE_PATHS);

            const failure = new SyntaxError('Unexpected token');
            const modules = makeModules();
            const { importModule: importKnown } = makeImporter(directory, modules);

            const importModule = async (url) => {
                if (url.endsWith(`/${ VIRTUAL_HOSTS }`) || url.endsWith(`/${ APP }`)) {
                    throw failure;
                }
                return await importKnown(url);
            };

            const loaded = await loadProjectTooling(directory, { importModule });

            for (const call of [ () => loaded.loadVirtualHosts(), () => loaded.loadApplication() ]) {
                // eslint-disable-next-line no-await-in-loop
                const error = await catchRejection(call());

                assertEqual(failure, error);
                assertEqual(1, getExitCodeForError(error));
            }
        });
    });

    it('imports real app modules with the default importer', async () => {
        await withTemporaryDirectory(async (directory) => {
            const sources = {
                [TOOLING]: REQUIRED_TOOLING_EXPORTS.map((name) => `export function ${ name }() {}\n`).join(''),
                [PROJECT_FILE_SYSTEM]: 'export function createProjectFileSystem() {}\n',
                [CONTENT_SOURCE]: 'export function createFileSystemContentSource() {}\n',
                [VIRTUAL_HOSTS]: 'export default [ { hostname: \'*\' } ];\n',
                [NODE_REGISTRY]: 'export const plugins = new Map();\n',
                [APP]: 'export function register() {}\n',
                [BUILD_APPLICATION]: 'export function buildNodeApplication() { return \'built\'; }\n',
            };

            for (const [ modulePath, source ] of Object.entries(sources)) {
                const filepath = path.join(directory, ...modulePath.split('/'));

                await fsp.mkdir(path.dirname(filepath), { recursive: true });
                await fsp.writeFile(filepath, source);
            }

            const loaded = await loadProjectTooling(directory);
            const virtualHosts = await loaded.loadVirtualHosts();
            const application = await loaded.loadApplication();

            assertEqual('*', virtualHosts[0].hostname);
            assertEqual(0, application.registry.plugins.size);
            assertEqual('function', typeof application.app.register);
            assertEqual('built', application.buildNodeApplication());
        });
    });

    it('imports real modules with the default importer', async () => {
        await withTemporaryDirectory(async (directory) => {
            const sources = {
                // Every export the loader requires, each returning its own name.
                [TOOLING]: REQUIRED_TOOLING_EXPORTS
                    .map((name) => `export function ${ name }() { return '${ name }'; }\n`)
                    .join(''),
                [PROJECT_FILE_SYSTEM]: 'export function createProjectFileSystem() {}\n',
                [CONTENT_SOURCE]: 'export function createFileSystemContentSource() {}\n',
            };

            for (const [ modulePath, source ] of Object.entries(sources)) {
                const filepath = path.join(directory, ...modulePath.split('/'));

                await fsp.mkdir(path.dirname(filepath), { recursive: true });
                await fsp.writeFile(filepath, source);
            }

            const loaded = await loadProjectTooling(directory);

            assertEqual('writeProjectFiles', loaded.tooling.writeProjectFiles());
            assertEqual('parseSecretsManifest', loaded.tooling.parseSecretsManifest());
        });
    });
});
