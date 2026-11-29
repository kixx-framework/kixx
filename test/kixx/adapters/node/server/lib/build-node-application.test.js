import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';

import { buildNodeApplication } from '../../../../../../kixx/adapters/node/server/lib/build-node-application.js';
import { startNodeServer } from '../../../../../../kixx/adapters/node/server/lib/node-server.js';
import ServerRequest from '../../../../../../kixx/adapters/node/server-request/lib/server-request.js';
import * as fixtureRegistry from '../../../../../fixtures/project/node-registry.generated.js';
import * as fixtureApp from '../../../../../fixtures/project/app/app.js';
import { PROJECT_DIRECTORY, SECRET_VALUES } from '../../../../../fixtures/fixture-project-boot.js';


const BASE_DIRECTORY = path.join(path.sep, 'project');
const CONFIG_FILEPATH = path.join(BASE_DIRECTORY, 'node-config.jsonc');

// Every fake process environment holds this value. No log entry and no error
// message may ever repeat it.
const SECRET_VALUE = 'a-secret-value-nothing-may-print';

const SOURCE_CONFIG = {
    name: 'build-node-application-test',
    environments: {
        test: {
            LOGGER: { level: 'DEBUG' },
            GREETING: { text: 'hello from the project' },
        },
        staging: {
            LOGGER: { level: 'DEBUG' },
        },
    },
};


// A LoggerWriter class that keeps every entry it is given in `entries`.
function makeLoggerWriter(entries) {
    return class CapturingLoggerWriter {
        write(_name, _levelCode, level, message, info, error) {
            entries.push({ level, message, info, error });
        }
    };
}

// Serves the given files from memory. Every other file doesn't exist.
function makeReadFile(files) {
    return function readFile(filepath) {
        if (Object.hasOwn(files, filepath)) {
            const content = files[filepath];

            if (content instanceof Error) {
                throw content;
            }
            return content;
        }

        const error = new Error(`no such file: ${ filepath }`);
        error.code = 'ENOENT';
        throw error;
    };
}

// A lifecycle module that records each hook it is given in `events`, and
// registers a service whose close() does the same.
function makeRecordingPlugin(name, events) {
    return {
        register(context) {
            events.push(`register:${ name }`);
            context.registerService(`${ name }Service`, {
                close() {
                    events.push(`close:${ name }Service`);
                },
            });
        },
        initialize() {
            events.push(`initialize:${ name }`);
        },
        start() {
            events.push(`start:${ name }`);
        },
        stop() {
            events.push(`stop:${ name }`);
        },
    };
}

// Builds the options for buildNodeApplication(), with the fakes a test may
// want to look at afterwards beside them.
function makeBuildOptions(options) {
    const {
        registry,
        app = {},
        argv = [ '--environment', 'test' ],
        processEnv = { SESSION_SECRET: SECRET_VALUE },
        sourceConfig = SOURCE_CONFIG,
        files = {},
    } = options ?? {};

    const logEntries = [];
    const events = [];

    const allFiles = { ...files };
    if (sourceConfig) {
        allFiles[CONFIG_FILEPATH] = JSON.stringify(sourceConfig);
    }

    const buildOptions = {
        registry: Object.assign({
            LoggerWriter: makeLoggerWriter(logEntries),
            plugins: new Map([ [ 'recorder', makeRecordingPlugin('recorder', events) ] ]),
            configDefaults: {},
            secrets: { required: [ 'SESSION_SECRET' ], optional: [], requiredOutsideDevelopment: [] },
        }, registry),
        app,
        baseDirectory: BASE_DIRECTORY,
        argv,
        processEnv,
        readFile: makeReadFile(allFiles),
    };

    return { buildOptions, logEntries, events };
}

// Builds an application, hands it to the test, and closes it.
async function withApplication(options, fn) {
    const { buildOptions, logEntries, events } = makeBuildOptions(options);
    const application = await buildNodeApplication(buildOptions);

    try {
        await fn({ application, logEntries, events });
    } finally {
        await application.stop();
        await application.appContext.close();
        assertNoSecretValue(logEntries);
    }
}

function assertNoSecretValue(value) {
    assertFalsy(util.inspect(value, { depth: 8 }).includes(SECRET_VALUE), 'a secret value was printed');
}

async function catchRejection(promise) {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    return null;
}

// What startNodeServer() rejects with for the same registry, app, arguments,
// environment, and files. It never gets as far as listening in these tests.
async function catchServerRejection(buildOptions) {
    const { argv, processEnv, ...rest } = buildOptions;
    const handlers = [];

    const caught = await catchRejection(startNodeServer({
        ...rest,
        registry: { ...buildOptions.registry, ServerRequest },
        virtualHosts: [ {
            hostname: 'localhost',
            routes: [ { pattern: '/', targets: [ { name: 'get', methods: [ 'GET' ], requestHandlers: [ () => {} ] } ] } ],
        } ],
        hostname: '127.0.0.1',
        process: {
            argv: [ 'node', 'node-server.js', ...argv ],
            env: processEnv,
            exit() {},
            on(name) {
                handlers.push(name);
            },
        },
    }));

    assert(caught, 'expected startNodeServer() to reject');
    assertEqual(0, handlers.length);

    return caught;
}


describe('buildNodeApplication', ({ describe }) => {

    describe('a booted application', ({ it }) => {
        it('resolves the application, its environment, its config, and the port', async () => {
            await withApplication(null, ({ application }) => {
                assertEqual(
                    'appContext,config,env,environment,logger,port,servesWorkingTree,start,stop',
                    Object.keys(application).sort().join(','),
                );

                assertEqual('function', typeof application.start);
                assertEqual('function', typeof application.stop);
                assertEqual('function', typeof application.logger.info);
                assertEqual('function', typeof application.appContext.createRequestContext);

                assertEqual('test', application.environment);
                assertEqual(2026, application.port);
                assertEqual(false, application.servesWorkingTree);

                assertEqual(SECRET_VALUE, application.env.SESSION_SECRET);
                assertEqual('hello from the project', application.config.env.GREETING.text);
                assertEqual('test', application.config.environment);
                assertEqual(application.config, application.appContext.config);
            });
        });

        it('registers and initializes the lifecycle modules, and starts and stops none', async () => {
            await withApplication(null, ({ events }) => {
                assertEqual('register:recorder,initialize:recorder', events.join(','));
            });
        });

        it('leaves stop() and close() to its caller', async () => {
            const { buildOptions, events } = makeBuildOptions();

            const application = await buildNodeApplication(buildOptions);
            await application.start({ onUnexpectedError() {} });
            await application.stop();
            await application.appContext.close();

            assertEqual(
                'register:recorder,initialize:recorder,start:recorder,stop:recorder,close:recorderService',
                events.join(','),
            );
        });

        it('gives the application the registry\'s config defaults under the project\'s config', async () => {
            const options = {
                registry: {
                    configDefaults: { GREETING: { text: 'a default', punctuation: '!' } },
                },
            };

            await withApplication(options, ({ application }) => {
                const greeting = application.config.env.GREETING;

                assertEqual('hello from the project', greeting.text);
                assertEqual('!', greeting.punctuation);
            });
        });

        it('reads no global: the arguments and the environment are the ones passed in', async () => {
            const options = {
                argv: [ '--environment', 'staging', '--port', '8123' ],
                processEnv: { SESSION_SECRET: SECRET_VALUE, ONLY_HERE: 'yes' },
            };

            await withApplication(options, ({ application }) => {
                assertEqual('staging', application.environment);
                assertEqual(8123, application.port);
                assertEqual('yes', application.env.ONLY_HERE);
                assertEqual(undefined, application.env.PATH);
            });
        });
    });

    describe('environment selection', ({ it }) => {
        it('selects --environment over NODE_ENV', async () => {
            const options = {
                argv: [ '-e', 'test' ],
                processEnv: { SESSION_SECRET: SECRET_VALUE, NODE_ENV: 'staging' },
            };

            await withApplication(options, ({ application }) => {
                assertEqual('test', application.environment);
            });
        });

        it('reads NODE_ENV when --environment is absent', async () => {
            const options = {
                argv: [],
                processEnv: { SESSION_SECRET: SECRET_VALUE, NODE_ENV: 'staging' },
            };

            await withApplication(options, ({ application }) => {
                assertEqual('staging', application.environment);
            });
        });

        it('selects development when neither --environment nor NODE_ENV is given', async () => {
            const options = {
                argv: [],
                sourceConfig: {
                    name: 'build-node-application-test',
                    environments: {
                        development: { LOGGER: { level: 'DEBUG' }, CONTENT_STORE: { workingTree: false } },
                    },
                },
            };

            await withApplication(options, ({ application }) => {
                assertEqual('development', application.environment);
                assertEqual(false, application.servesWorkingTree);
            });
        });

        it('reads the environment\'s dotenv file from the project root', async () => {
            const options = {
                files: { [path.join(BASE_DIRECTORY, '.env.test')]: 'FROM_DOTENV=project\nPORT=3001\n' },
            };

            await withApplication(options, ({ application }) => {
                assertEqual('project', application.env.FROM_DOTENV);
                assertEqual(3001, application.port);
            });
        });

        it('reads the file --dotenv names in place of the environment\'s', async () => {
            const dotenvFile = path.join(path.sep, 'elsewhere', 'custom.env');

            const options = {
                argv: [ '--environment', 'test', '--dotenv', dotenvFile ],
                files: {
                    [path.join(BASE_DIRECTORY, '.env.test')]: 'FROM_DOTENV=project\n',
                    [dotenvFile]: 'FROM_DOTENV=custom\n',
                    [`${ dotenvFile }.secrets`]: 'FROM_SECRETS=custom-secrets\n',
                },
            };

            await withApplication(options, ({ application }) => {
                assertEqual('custom', application.env.FROM_DOTENV);
                assertEqual('custom-secrets', application.env.FROM_SECRETS);
            });
        });

        it('resolves the port from --port, else PORT, else 2026', async () => {
            const withPort = { SESSION_SECRET: SECRET_VALUE, PORT: '4000' };

            await withApplication({ argv: [ '-e', 'test', '-p', '5000' ], processEnv: withPort }, ({ application }) => {
                assertEqual(5000, application.port);
            });

            await withApplication({ processEnv: withPort }, ({ application }) => {
                assertEqual(4000, application.port);
            });

            await withApplication(null, ({ application }) => {
                assertEqual(2026, application.port);
            });
        });
    });

    describe('working-tree content', ({ before, after, it }) => {
        let dataDirectory;

        before(async () => {
            dataDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-build-node-application-'));
        });

        after(async () => {
            await fsp.rm(dataDirectory, { recursive: true, force: true });
        });

        // Boots the fixture project from its committed files, with its stores
        // in a temporary directory.
        async function withFixtureApplication(environment, fn) {
            const application = await buildNodeApplication({
                registry: fixtureRegistry,
                app: fixtureApp,
                baseDirectory: PROJECT_DIRECTORY,
                argv: [ '--environment', environment ],
                processEnv: {
                    DATA_DIRECTORY: dataDirectory,
                    BUILD_ID: 'fixture-build',
                    DEPLOY_KEY_HASH: SECRET_VALUES.DEPLOY_KEY_HASH,
                    FIXTURE_APP_SECRET: SECRET_VALUES.FIXTURE_APP_SECRET,
                    PANEL_SIGNING_SECRET: SECRET_VALUES.PANEL_SIGNING_SECRET,
                },
            });

            try {
                await fn(application);
            } finally {
                await application.stop();
                await application.appContext.close();
            }
        }

        it('serves the working tree in development, and can render a page from it', async () => {
            await withFixtureApplication('development', async (application) => {
                assertEqual('development', application.environment);
                assertEqual(true, application.servesWorkingTree);

                const context = application.appContext.createRequestContext(application.env);

                const result = await application.appContext.getService('HyperviewService').renderPage(context, {
                    url: new URL('http://localhost/'),
                    props: {},
                    baseTemplateId: 'default.html',
                    allowJsonResponse: false,
                });

                assertEqual('hypertext', result.type);
                assertMatches('<html', result.hypertext);
            });
        });

        it('does not serve the working tree in another environment', async () => {
            await withFixtureApplication('test', (application) => {
                assertEqual('test', application.environment);
                assertEqual(false, application.servesWorkingTree);
            });
        });

        it('closes the application before it rejects when the working tree can\'t be installed', async () => {
            const { buildOptions, events } = makeBuildOptions({
                argv: [ '--environment', 'development' ],
                sourceConfig: {
                    name: 'build-node-application-test',
                    environments: { development: { LOGGER: { level: 'DEBUG' } } },
                },
            });

            // Working-tree content is on by default in development, and
            // this registry has no contentRoots export.
            const caught = await catchRejection(buildNodeApplication(buildOptions));

            assert(caught, 'expected a rejection');
            assertEqual('AssertionError', caught.name);
            assertMatches('contentRoots', caught.message);
            assertEqual('register:recorder,initialize:recorder,close:recorderService', events.join(','));

            const expected = await catchServerRejection(makeBuildOptions({
                argv: [ '--environment', 'development' ],
                sourceConfig: {
                    name: 'build-node-application-test',
                    environments: { development: { LOGGER: { level: 'DEBUG' } } },
                },
            }).buildOptions);

            assertEqual(expected.name, caught.name);
            assertEqual(expected.message, caught.message);
        });

        it('closes the application before it rejects when a lifecycle hook throws', async () => {
            const { buildOptions, events } = makeBuildOptions({
                app: {
                    initialize() {
                        throw new Error('app initialize failed');
                    },
                },
            });

            const caught = await catchRejection(buildNodeApplication(buildOptions));

            assert(caught, 'expected a rejection');
            assertEqual('app initialize failed', caught.message);
            assertEqual('register:recorder,initialize:recorder,close:recorderService', events.join(','));
        });
    });

    describe('failures, each the one startNodeServer() rejects with', ({ it }) => {

        // Rejects both ways from options built twice, so neither run sees
        // what the other left behind.
        async function catchBoth(options) {
            const { buildOptions, events, logEntries } = makeBuildOptions(options);

            const caught = await catchRejection(buildNodeApplication(buildOptions));
            const expected = await catchServerRejection(makeBuildOptions(options).buildOptions);

            assert(caught, 'expected a rejection');
            assertEqual(expected.name, caught.name);
            assertEqual(expected.code, caught.code);
            assertEqual(expected.message, caught.message);
            assertNoSecretValue(caught);
            assertNoSecretValue(logEntries);

            return { caught, events };
        }

        it('rejects when a declared secret is missing', async () => {
            const { caught, events } = await catchBoth({
                processEnv: { SESSION_SECRET: SECRET_VALUE, EMPTY_SECRET: '' },
                registry: {
                    secrets: {
                        required: [ 'SESSION_SECRET', 'ZEBRA_SECRET', 'EMPTY_SECRET' ],
                        optional: [ 'OPTIONAL_SECRET' ],
                        requiredOutsideDevelopment: [],
                    },
                },
            });

            assertEqual('OperationalError', caught.name);
            assertEqual(
                'Missing required environment secrets: EMPTY_SECRET, ZEBRA_SECRET. '
                + 'Every declared secret is listed in example.env.secrets.',
                caught.message,
            );

            // Nothing was built.
            assertEqual(0, events.length);
        });

        it('rejects when the config has no section for the environment', async () => {
            const { caught, events } = await catchBoth({ argv: [ '-e', 'production' ] });

            assertEqual('OperationalError', caught.name);
            assertMatches('production', caught.message);
            assertEqual(0, events.length);
        });

        it('rejects when the config file is missing', async () => {
            const { caught } = await catchBoth({ sourceConfig: null });

            assertEqual('OperationalError', caught.name);
            assertEqual(`Unable to read config file from ${ CONFIG_FILEPATH }`, caught.message);
        });

        it('rejects when a dotenv file can\'t be read', async () => {
            const dotenvFile = path.join(BASE_DIRECTORY, '.env.test');
            const cause = new Error('permission denied');
            cause.code = 'EACCES';

            const { caught, events } = await catchBoth({ files: { [dotenvFile]: cause } });

            assertEqual('OperationalError', caught.name);
            assertEqual(`Unable to read dotenv file from ${ dotenvFile }`, caught.message);
            assertEqual(0, events.length);
        });

        it('rejects when --port is not a valid port', async () => {
            for (const port of [ 'abc', '65536', '-1', '80.5' ]) {
                // eslint-disable-next-line no-await-in-loop
                const { caught, events } = await catchBoth({ argv: [ '--environment', 'test', `--port=${ port }` ] });

                assertEqual('OperationalError', caught.name);
                assertEqual('The server port must be a valid integer from 0 to 65535', caught.message);

                // The port is resolved before the boot.
                assertEqual(0, events.length);
            }
        });

        it('rejects when PORT is not a valid port and --port is absent', async () => {
            const { caught } = await catchBoth({ processEnv: { SESSION_SECRET: SECRET_VALUE, PORT: '70000' } });

            assertEqual('OperationalError', caught.name);
            assertEqual('The server port must be a valid integer from 0 to 65535', caught.message);
        });

        it('rejects a missing registry, base directory, argument list, or environment', async () => {
            const { buildOptions } = makeBuildOptions();

            for (const name of [ 'registry', 'baseDirectory', 'argv', 'processEnv' ]) {
                // eslint-disable-next-line no-await-in-loop
                const caught = await catchRejection(buildNodeApplication({ ...buildOptions, [name]: undefined }));

                assert(caught, `expected a rejection without ${ name }`);
                assertEqual('AssertionError', caught.name);
                assertMatches(name, caught.message);
            }
        });
    });
});
