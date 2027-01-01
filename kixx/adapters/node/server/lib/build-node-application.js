import path from 'node:path';
import util from 'node:util';
import {
    assert,
    assertArray,
    assertNonEmptyString,
    isNonEmptyString,
    isObjectNotNull,
} from '../../../../assertions/mod.js';
import { OperationalError } from '../../../../errors/mod.js';
import { readConfig } from '../../../../config/read-config.js';
import { bootApplication } from '../../../../context/boot-application.js';
import { installWorkingTreeContent } from '../../content-compiler/lib/install-working-tree-content.js';
import {
    resolveDotenvFilepath,
    readEnvironment,
    readSourceConfigFile,
    createResolveFilepath,
} from './node-environment.js';


const DEFAULT_PORT = '2026';


/**
 * @typedef {Object} NodeApplication
 * @property {import('../../../../context/application-context.js').default} appContext
 * @property {import('../../../../logger/logger.js').default} logger
 * @property {Function} start - Runs the lifecycle modules' start() hooks. Not called here.
 * @property {Function} stop - Runs the lifecycle modules' stop() hooks. Not called here.
 * @property {Object} env - The environment read from the dotenv files and the process environment; pass it to `appContext.createRequestContext()`
 * @property {Object} config - The config of the selected environment
 * @property {string} environment - The selected environment's name
 * @property {number} port - The port a server would listen on
 * @property {boolean} servesWorkingTree - Whether the project's working tree was installed as the content every request renders
 */


/**
 * Boots the application without serving it: the first half of
 * startNodeServer(). A server calls it and then listens. A command line tool
 * calls it to use the booted application in its own process, then calls
 * `stop()` and `appContext.close()` itself.
 *
 * In order: the arguments are parsed (`--environment`/`-e`, `--port`/`-p`,
 * `--dotenv`), the environment is read from the dotenv files and
 * `processEnv`, `node-config.jsonc` is read with the registry's defaults under
 * the selected environment's section, the port is resolved, every declared
 * secret is checked, and each lifecycle module is registered and initialized.
 * In development the project's working tree is then compiled and installed
 * as the content every request renders (see installWorkingTreeContent()).
 *
 * It opens no port, calls neither `start()` nor `stop()`, registers no signal
 * handler, and reads no global: the arguments and the process environment are
 * passed in. When it rejects, it has closed what it opened.
 *
 * The environment is `--environment`, else `NODE_ENV`, else `development`. The
 * port is `--port`, else `PORT`, else 2026.
 *
 * @param {Object} options
 * @param {import('./node-server.js').NodeServerRegistry} options.registry - The exports of the project's Node.js registry module
 * @param {Object} options.app - The application's own lifecycle hooks
 * @param {string} options.baseDirectory - The project root: the directory holding `node-config.jsonc`, the `.env.<environment>` files, and the content directories
 * @param {Array<string>} options.argv - The arguments after the script name (`process.argv.slice(2)` for a server)
 * @param {Object} options.processEnv - The process environment (`process.env` for a server)
 * @param {(filepath: string) => string} [options.readFile] - UTF-8 file reader for the dotenv and config files, defaulting to `fs.readFileSync`
 * @returns {Promise<NodeApplication>}
 * @throws {OperationalError} When the port is invalid, a dotenv or config file can't be read, the config has no
 *     section for the environment, or a declared secret is missing
 */
export async function buildNodeApplication(options) {
    const {
        registry,
        app,
        baseDirectory,
        argv,
        processEnv,
        readFile,
    } = options ?? {};

    assert(isObjectNotNull(registry), 'buildNodeApplication: options.registry must be a registry module');
    assertNonEmptyString(baseDirectory, 'buildNodeApplication: options.baseDirectory');
    assertArray(argv, 'buildNodeApplication: options.argv');
    assert(isObjectNotNull(processEnv), 'buildNodeApplication: options.processEnv must be an object');

    // Parse CLI options.
    const { values: cliOptions } = util.parseArgs({
        args: argv,
        options: {
            environment: { type: 'string', short: 'e' },
            port: { type: 'string', short: 'p' },
            dotenv: { type: 'string' },
        },
        strict: false,
        allowPositionals: true,
    });

    // The environment selects a section of the config file's `environments` map;
    // default to development when --environment or NODE_ENV is not provided.
    let environment = isNonEmptyString(cliOptions.environment)
        ? cliOptions.environment
        : processEnv.NODE_ENV;

    if (!environment) {
        environment = 'development';
    }

    const dotenvFile = resolveDotenvFilepath({
        baseDirectory,
        environment,
        dotenv: cliOptions.dotenv,
    });

    const env = readEnvironment({
        dotenvFile,
        processEnv,
        readFile,
    });

    const resolveFilepath = createResolveFilepath({
        baseDirectory,
        dataDirectory: env.DATA_DIRECTORY,
    });

    const sourceConfig = readSourceConfigFile(path.join(baseDirectory, 'node-config.jsonc'), readFile);

    const config = readConfig(sourceConfig, environment, {
        resolveFilepath,
        defaults: registry.configDefaults,
    });

    // The server port defaults to 2026, can be set with PORT, and is overridable by --port.
    let portValue = DEFAULT_PORT;
    if (isNonEmptyString(env.PORT)) {
        portValue = env.PORT;
    }
    if (isNonEmptyString(cliOptions.port)) {
        portValue = cliOptions.port;
    }
    const port = parsePort(portValue);

    if (port === null) {
        throw new OperationalError(
            'The server port must be a valid integer from 0 to 65535',
        );
    }

    let failedContext = null;
    let booted;

    try {
        booted = bootApplication({
            env,
            config,
            LoggerWriter: registry.LoggerWriter,
            plugins: registry.plugins,
            app,
            secrets: registry.secrets,
            templateHelpers: registry.templateHelpers,
            // A registry generated before one of these existed has no such export.
            migrations: registry.migrations ?? [],
            jobs: registry.jobs ?? [],
            permissions: registry.permissions ?? [],
            adminPanel: registry.adminPanel ?? { navigation: [] },
            onBootError(appContext) {
                failedContext = appContext;
            },
        });
    } catch (cause) {
        // Close what the hooks opened before one of them threw.
        if (failedContext) {
            await failedContext.close();
        }
        throw cause;
    }

    const { appContext, logger, start, stop } = booted;

    let servesWorkingTree;

    // The project root is baseDirectory, never config.resolveFilepath(),
    // which DATA_DIRECTORY redirects.
    try {
        servesWorkingTree = await installWorkingTreeContent({ appContext, registry, baseDirectory });
    } catch (cause) {
        await appContext.close();
        throw cause;
    }

    return {
        appContext,
        logger,
        start,
        stop,
        env,
        config,
        environment,
        port,
        servesWorkingTree,
    };
}

function parsePort(value) {
    if (!isNonEmptyString(value) || !/^\d+$/.test(value)) {
        return null;
    }

    const parsedPort = Number.parseInt(value, 10);
    if (parsedPort < 0 || parsedPort > 65535) {
        return null;
    }

    return parsedPort;
}
