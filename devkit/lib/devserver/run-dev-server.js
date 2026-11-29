import path from 'node:path';
import process from 'node:process';
import defaultFileSystem from '../file-system.js';
import { AppProcess } from './app-process.js';
import { DevServer } from './dev-server.js';
import { createRestartRule } from './restart-rule.js';
import { parseEnvFile } from '../env-file.js';
import { wrapText } from '../text-wrap.js';
import UsageError from '../usage-error.js';


/**
 * Runs the project's node-server.js behind the devserver until SIGINT or
 * SIGTERM stops it.
 * @param {Object} args
 * @param {string} args.projectDirectory - Application directory holding node-server.js
 * @param {number} args.port - Devserver port
 * @param {string} args.environment - Application environment
 * @param {string} [args.dotenv] - Absolute dotenv path passed to node-server.js
 * @param {string} args.label - Log prefix label, such as "kixx-dev dev"
 * @param {string} args.missingServerHint - Sentence following the missing node-server.js message
 * @param {Object} args.tooling - What the project tooling loader resolved; the restart rule is built from it
 * @param {Object} [args.output] - Stream for devserver log lines
 * @param {Object} [args.stdout] - Stream for app server stdout
 * @param {Object} [args.stderr] - Stream for app server stderr
 * @param {Object} [args.signals] - Signal emitter, defaults to `process`
 * @param {Object} [args.fileSystem] - File system adapter
 * @param {Function} [args.createDevServer] - Devserver factory
 * @returns {Promise<{port: number, environment: string}>} What the devserver listened on; resolves after a
 *   signal-driven stop
 * @throws {UsageError} When node-server.js is missing
 */
export default async function runDevServer(args) {
    const {
        port,
        environment,
        dotenv,
        label,
        missingServerHint,
        tooling,
        output = process.stdout,
        stdout = process.stdout,
        stderr = process.stderr,
        signals = process,
        fileSystem = defaultFileSystem,
        createDevServer = createDefaultDevServer,
    } = args ?? {};

    const serverScript = path.join(args.projectDirectory, 'node-server.js');

    if (!await fileSystem.isFile(serverScript)) {
        throw new UsageError(`No app server found at ${ serverScript }. ${ missingServerHint }`);
    }

    // Watcher paths are relative to the real path, so resolve symlinks
    // before the watcher starts.
    const projectDirectory = await fileSystem.realpath(args.projectDirectory);

    const log = (message) => {
        output.write(`${ wrapText(`[${ label }] ${ message }`) }\n`);
    };

    // Code restarts the app; content, tests, and docs don't. The project's
    // own Kixx says which is which.
    // The app writes its stores under its data directory, so a write there
    // must not restart it.
    const dataDirectory = await findDataDirectory({ projectDirectory, environment, dotenv, fileSystem });
    const ignoredDirectories = dataDirectory ? [ dataDirectory ] : [];

    const { isRestartTrigger, onRestartTrigger } = await createRestartRule({
        projectDirectory,
        tooling,
        log,
        ignoredDirectories,
    });

    const devServer = createDevServer({
        projectDirectory,
        port,
        environment,
        dotenv,
        log,
        isRestartTrigger,
        onRestartTrigger,
        stdout,
        stderr,
    });

    await devServer.start();

    log(
        `listening on http://localhost:${ devServer.port } ` +
        `(environment ${ environment }, app ${ projectDirectory }); press Ctrl-C to stop`,
    );

    await waitForShutdown({ devServer, signals, log });

    // The port the server bound, which differs from the one asked for when
    // that was 0.
    return { port: devServer.port, environment };
}


/**
 * Finds the app's DATA_DIRECTORY as node-server.js will: from the process
 * environment, else from the dotenv file it reads. Relative paths resolve
 * against the project directory, the child's working directory.
 *
 * The devserver never fails over this: an unreadable dotenv file is the app
 * server's to report.
 *
 * @returns {Promise<string|null>} The POSIX path relative to the project
 *   directory, or null when it is unset, the project root, or outside it
 */
async function findDataDirectory({ projectDirectory, environment, dotenv, fileSystem }) {
    let value = process.env.DATA_DIRECTORY;

    if (!value) {
        const dotenvFile = dotenv || path.join(projectDirectory, `.env.${ environment }`);

        try {
            const values = parseEnvFile(await fileSystem.readFile(dotenvFile), dotenvFile, { reservedNames: [] });
            value = values.DATA_DIRECTORY;
        } catch {
            return null;
        }
    }

    if (!value) {
        return null;
    }

    let directory = path.resolve(projectDirectory, value);

    // Watcher paths are relative to the real path.
    try {
        directory = await fileSystem.realpath(directory);
    } catch {
        // Not created yet; the app creates it.
    }

    const relative = path.relative(projectDirectory, directory);

    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        return null;
    }

    return relative.split(path.sep).join('/');
}

function waitForShutdown({ devServer, signals, log }) {
    return new Promise((resolve, reject) => {
        let isStopping = false;

        const removeListeners = () => {
            signals.off('SIGINT', onSignal);
            signals.off('SIGTERM', onSignal);
        };

        // Listeners stay installed while stopping, so a second Ctrl-C is
        // absorbed instead of killing the devserver mid-shutdown. The
        // child already got the terminal's SIGINT directly.
        function onSignal() {
            if (isStopping) {
                return;
            }

            isStopping = true;
            log('stopping');

            devServer.stop().then(() => {
                removeListeners();
                resolve();
            }, (cause) => {
                removeListeners();
                reject(cause);
            });
        }

        signals.on('SIGINT', onSignal);
        signals.on('SIGTERM', onSignal);
    });
}

function createDefaultDevServer(options) {
    const { projectDirectory, port, environment, dotenv, log, isRestartTrigger, onRestartTrigger, stdout, stderr } = options;

    const appProcess = new AppProcess({ projectDirectory, environment, dotenv, stdout, stderr, log });

    return new DevServer({ projectDirectory, port, appProcess, log, isRestartTrigger, onRestartTrigger });
}
