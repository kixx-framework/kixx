/**
 * Stands in for what the tooling loader's `loadApplication()` resolves: a
 * registry, an app, and a build step that "boots" an application whose
 * renderer does what the test says. Every call is recorded, and `events`
 * holds the lifecycle calls in the order they happened.
 *
 * @param {Object} [spec]
 * @param {function(Object, Object): *} [spec.render] - Called with the request context and the render options; resolves the hypertext or throws
 * @param {boolean} [spec.servesWorkingTree=true]
 * @param {Object} [spec.config={}] - The booted application's config
 * @param {Error} [spec.buildError] - Thrown by the build step, after it logs
 * @param {Error} [spec.stopError] - Thrown by stop()
 * @param {Error} [spec.closeError] - Thrown by appContext.close()
 * @param {string[]} [spec.logLines] - Lines the app logs while it boots, through the registry's LoggerWriter
 * @returns {{ loadApplication: Function, calls: Object, events: string[], registry: Object, app: Object }}
 */
export default function createFakeApplication(spec) {
    const {
        render = () => '<p>rendered</p>',
        servesWorkingTree = true,
        config = {},
        buildError,
        stopError,
        closeError,
        logLines = [ '{"level":"debug","message":"booting"}\n' ],
    } = spec ?? {};

    const events = [];
    const calls = { loadApplication: 0, buildNodeApplication: [], createRequestContext: [], renderPage: [] };

    // Shaped like core's Node.js LoggerWriter: it writes to the sinks it is
    // given, and to the terminal when it is given none.
    class LoggerWriter {
        constructor(sinks) {
            this.stdout = sinks?.stdout ?? null;
            this.stderr = sinks?.stderr ?? null;
        }
    }

    const registry = { LoggerWriter, plugins: new Map(), secrets: [] };
    const app = { name: 'the app namespace' };
    const env = Object.freeze({ A_SECRET: 'never printed' });

    const appContext = {
        createRequestContext(requestEnv) {
            calls.createRequestContext.push(requestEnv);
            return { isRequestContext: true };
        },
        getService(name) {
            if (name !== 'HyperviewService') {
                throw new Error(`unexpected service ${ name }`);
            }

            return {
                async renderPage(context, options) {
                    events.push('renderPage');
                    calls.renderPage.push({ context, options });
                    return { type: 'hypertext', hypertext: await render(context, options) };
                },
            };
        },
        async close() {
            events.push('close');

            if (closeError) {
                throw closeError;
            }
        },
    };

    async function buildNodeApplication(options) {
        events.push('build');
        calls.buildNodeApplication.push(options);

        // The app logs through the writer it is given, as boot does.
        const writer = new options.registry.LoggerWriter();

        for (const line of logLines) {
            if (!writer.stdout) {
                throw new Error('the app would have logged to the terminal');
            }

            writer.stdout.write(line);
        }

        if (buildError) {
            throw buildError;
        }

        return {
            appContext,
            logger: {},
            async start() {
                events.push('start');
            },
            async stop() {
                events.push('stop');

                if (stopError) {
                    throw stopError;
                }
            },
            env,
            config,
            environment: 'development',
            port: 2026,
            servesWorkingTree,
        };
    }

    async function loadApplication() {
        calls.loadApplication += 1;
        return Object.freeze({ registry, app, buildNodeApplication });
    }

    return { loadApplication, calls, events, registry, app, env };
}

/**
 * Makes an error shaped like one of core's, which the devkit never imports.
 * @param {string} name - Such as `NotFoundError`
 * @param {string} message
 * @param {Object} [properties] - Copied onto the error
 * @returns {Error}
 */
export function makeProjectError(name, message, properties) {
    const error = new Error(message);
    error.name = name;
    return Object.assign(error, properties);
}
