import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import util from 'node:util';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';

import { startNodeServer } from '../../../../../../kixx/adapters/node/server/lib/node-server.js';
import ServerRequest from '../../../../../../kixx/adapters/node/server-request/lib/server-request.js';
import { NotFoundError, OperationalError } from '../../../../../../kixx/errors/mod.js';


const BASE_DIRECTORY = path.join(path.sep, 'project');
const CONFIG_FILEPATH = path.join(BASE_DIRECTORY, 'node-config.jsonc');

// Every fake process environment holds this value. No log entry and no error
// message may ever repeat it.
const SECRET_VALUE = 'a-secret-value-nothing-may-print';

const SOURCE_CONFIG = {
    name: 'node-server-test',
    environments: {
        test: {
            LOGGER: { level: 'DEBUG' },
            GREETING: { text: 'hello from the project' },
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

// Stands in for node:process. exit() records its code and returns, and on()
// keeps each handler so a test can deliver a signal by calling it.
function makeProcess(options) {
    const {
        args = [ '--environment', 'test', '--port', '0' ],
        env = { SESSION_SECRET: SECRET_VALUE },
    } = options ?? {};

    const exitCodes = [];
    const handlers = new Map();
    let resolveExited;

    const exited = new Promise((resolve) => {
        resolveExited = resolve;
    });

    return {
        argv: [ 'node', 'node-server.js', ...args ],
        env,
        exit(code) {
            exitCodes.push(code);
            resolveExited(code);
        },
        on(name, handler) {
            handlers.set(name, handler);
        },
        // Resolves with the first exit code.
        exited,
        exitCodes,
        handlers,
    };
}

// Serves the config file from memory. Every other file doesn't exist.
function makeReadFile(sourceConfig) {
    return function readFile(filepath) {
        if (filepath === CONFIG_FILEPATH && sourceConfig) {
            return JSON.stringify(sourceConfig);
        }

        const error = new Error(`no such file: ${ filepath }`);
        error.code = 'ENOENT';
        throw error;
    };
}

function makeTarget(handler) {
    return { name: 'target', methods: [ 'GET', 'HEAD' ], requestHandlers: [ handler ] };
}

function makeRoute(pattern, handler) {
    return { pattern, targets: [ makeTarget(handler) ] };
}

// Builds the options for startNodeServer(), with the fakes a test may want to
// look at afterwards beside them.
function makeStartOptions(options) {
    const {
        // A virtual host must have a route.
        routes = [ makeRoute('/hello', (_context, _request, response) => response.respond(200, null, 'hello')) ],
        registry,
        app = {},
        args,
        env,
        sourceConfig = SOURCE_CONFIG,
    } = options ?? {};

    const logEntries = [];
    const fakeProcess = makeProcess({ args, env });

    const startOptions = {
        registry: Object.assign({
            LoggerWriter: makeLoggerWriter(logEntries),
            ServerRequest,
            plugins: new Map(),
            configDefaults: {},
            secrets: { required: [ 'SESSION_SECRET' ], optional: [], requiredOutsideDevelopment: [] },
        }, registry),
        virtualHosts: [ { hostname: 'localhost', routes } ],
        app,
        baseDirectory: BASE_DIRECTORY,
        process: fakeProcess,
        readFile: makeReadFile(sourceConfig),
        hostname: '127.0.0.1',
    };

    return { startOptions, fakeProcess, logEntries };
}

// Starts a server on a free loopback port. The caller must await close().
async function startTestServer(options) {
    const { startOptions, fakeProcess, logEntries } = makeStartOptions(options);
    const started = await startNodeServer(startOptions);

    // A server that is already on its way out has no address.
    const port = started.server.address()?.port;

    return {
        ...started,
        fakeProcess,
        logEntries,
        port,
        origin: `http://127.0.0.1:${ port }`,

        // Forces a shutdown unless the test already caused one, waits for the
        // exit, and checks that the server is no longer listening.
        async close() {
            started.shutdown('test finished', { force: true });
            await fakeProcess.exited;

            assertFalsy(started.server.listening);
            assertNoSecretValue(logEntries);
        },
    };
}

async function withTestServer(options, fn) {
    const testServer = await startTestServer(options);

    try {
        await fn(testServer);
    } finally {
        await testServer.close();
    }
}

function assertNoSecretValue(value) {
    assertFalsy(util.inspect(value, { depth: 8 }).includes(SECRET_VALUE), 'a secret value was printed');
}

function findLogEntries(logEntries, message) {
    return logEntries.filter((entry) => entry.message === message);
}

// A promise a test settles by hand.
function makeDeferred() {
    let resolve;
    const promise = new Promise((resolver) => {
        resolve = resolver;
    });

    return { promise, resolve };
}

async function catchRejection(promise) {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    return null;
}

// Sends one raw HTTP/1.1 request and resolves with everything the server
// answers before it closes the connection. A raw socket can send what an HTTP
// client would refuse to.
function sendRawRequest(port, text) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1');
        let received = '';

        socket.setEncoding('latin1');
        socket.on('connect', () => socket.write(text));
        socket.on('error', reject);
        socket.on('data', (data) => {
            received += data;
        });
        socket.on('close', () => resolve(received));
    });
}

// Sends one GET on a keep-alive connection of the given agent and resolves
// with the status, headers, and body. fetch() hides the Connection header on
// some runtimes; node:http shows it.
function getWithAgent(agent, url) {
    return new Promise((resolve, reject) => {
        const request = http.get(url, { agent }, (response) => {
            let body = '';

            response.setEncoding('utf8');
            response.on('data', (chunk) => {
                body += chunk;
            });
            response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
            response.on('error', reject);
        });

        request.on('error', reject);
    });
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
        start() {
            events.push(`start:${ name }`);
        },
        stop() {
            events.push(`stop:${ name }`);
        },
    };
}


describe('node server', ({ describe }) => {

    describe('requests', ({ before, after, it }) => {
        let testServer;

        before(async () => {
            const encoder = new TextEncoder();

            testServer = await startTestServer({
                env: {
                    SESSION_SECRET: SECRET_VALUE,
                    TRUST_PROXY: 'true',
                    SITE_LABEL: 'from the process environment',
                },
                registry: {
                    configDefaults: {
                        GREETING: { text: 'the default', punctuation: '!' },
                        VISITS: { store: 'memory' },
                    },
                },
                routes: [
                    makeRoute('/hello', (_context, _request, response) => {
                        return response.respond(201, { 'content-type': 'text/plain; charset=utf-8', 'x-test': 'yes' }, 'hello');
                    }),
                    makeRoute('/cookies', (_context, _request, response) => {
                        response.setCookie('first', '1');
                        response.setCookie('second', '2');
                        return response.respond(200, null, 'ok');
                    }),
                    makeRoute('/web-stream', (_context, _request, response) => {
                        const stream = new ReadableStream({
                            start(controller) {
                                controller.enqueue(encoder.encode('first, '));
                                controller.enqueue(encoder.encode('second'));
                                controller.close();
                            },
                        });

                        return response.respondWithStream(200, stream, { contentType: 'text/plain' });
                    }),
                    makeRoute('/node-stream', (_context, _request, response) => {
                        return response.respondWithStream(200, Readable.from([ 'first, ', 'second' ]), { contentType: 'text/plain' });
                    }),
                    makeRoute('/context', (context, request, response) => {
                        return response.respondWithJSON(200, {
                            environment: context.config.environment,
                            greeting: context.config.env.GREETING,
                            visits: context.config.env.VISITS,
                            siteLabel: context.getEnvString('SITE_LABEL'),
                            ip: request.ip,
                        });
                    }),
                    makeRoute('/not-found', () => {
                        throw new NotFoundError('no such thing');
                    }),
                    makeRoute('/operational', () => {
                        throw new OperationalError('the store is away');
                    }),
                ],
            });
        });

        after(async () => {
            await testServer.close();
        });

        it('answers with the handler\'s status, headers, and body', async () => {
            const response = await fetch(`${ testServer.origin }/hello`);

            assertEqual(201, response.status);
            assertEqual('text/plain; charset=utf-8', response.headers.get('content-type'));
            assertEqual('yes', response.headers.get('x-test'));
            assertEqual('hello', await response.text());
        });

        it('answers a HEAD request with the headers and no body', async () => {
            const response = await fetch(`${ testServer.origin }/hello`, { method: 'HEAD' });

            assertEqual(201, response.status);
            assertEqual('yes', response.headers.get('x-test'));
            assertEqual('', await response.text());
        });

        it('sends two Set-Cookie values as two headers', async () => {
            const response = await fetch(`${ testServer.origin }/cookies`);
            const cookies = response.headers.getSetCookie();

            await response.text();

            assertEqual(2, cookies.length);
            assertMatches(/^first=1/, cookies[0]);
            assertMatches(/^second=2/, cookies[1]);
        });

        it('delivers a ReadableStream body', async () => {
            const response = await fetch(`${ testServer.origin }/web-stream`);

            assertEqual(200, response.status);
            assertEqual('first, second', await response.text());
        });

        it('delivers a Node.js stream body', async () => {
            const response = await fetch(`${ testServer.origin }/node-stream`);

            assertEqual(200, response.status);
            assertEqual('first, second', await response.text());
        });

        it('gives a handler the registry\'s config defaults under the project\'s config', async () => {
            const response = await fetch(`${ testServer.origin }/context`);
            const body = await response.json();

            assertEqual('test', body.environment);
            // The project's value wins; the default beside it stays.
            assertEqual('hello from the project', body.greeting.text);
            assertEqual('!', body.greeting.punctuation);
            // A section the project doesn't mention comes from the defaults.
            assertEqual('memory', body.visits.store);
        });

        it('gives a handler the process environment', async () => {
            const response = await fetch(`${ testServer.origin }/context`);
            const body = await response.json();

            assertEqual('from the process environment', body.siteLabel);
        });

        it('trusts X-Forwarded-For when TRUST_PROXY is set', async () => {
            const response = await fetch(`${ testServer.origin }/context`, {
                headers: { 'x-forwarded-for': '203.0.113.9' },
            });
            const body = await response.json();

            assertEqual('203.0.113.9', body.ip);
        });

        it('lets the router answer an expected HttpError and keeps running', async () => {
            const response = await fetch(`${ testServer.origin }/not-found`);

            await response.text();

            assertEqual(404, response.status);

            const next = await fetch(`${ testServer.origin }/hello`);

            assertEqual('hello', await next.text());
            assertEqual(0, testServer.fakeProcess.exitCodes.length);
            assertEqual(0, testServer.logEntries.filter((entry) => entry.level === 'ERROR').length);
        });

        it('logs an expected error that is not an HttpError and keeps running', async () => {
            const response = await fetch(`${ testServer.origin }/operational`);

            await response.text();

            assertEqual(500, response.status);

            const [ entry ] = findLogEntries(testServer.logEntries, 'operational error while routing request');

            assertEqual('WARN', entry.level);
            assertEqual('the store is away', entry.error.message);
            assertEqual(0, testServer.fakeProcess.exitCodes.length);
        });

        it('answers 400 to a malformed request target and keeps running', async () => {
            const answer = await sendRawRequest(
                testServer.port,
                'GET / HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n',
            );

            assertMatches(/^HTTP\/1\.1 400 /, answer);
            assertMatches(/cache-control: no-store/i, answer);
            assertMatches(/\r\n\r\nBad Request\n$/, answer);

            const [ entry ] = findLogEntries(testServer.logEntries, 'bad request target');

            assertEqual('WARN', entry.level);

            const next = await fetch(`${ testServer.origin }/hello`);

            assertEqual('hello', await next.text());
            assertEqual(0, testServer.fakeProcess.exitCodes.length);
        });

        it('logs no query string and no credentials of a refused request', async () => {
            await sendRawRequest(
                testServer.port,
                'TRACE /refused?invite=a-secret HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
            );
            // The bad port makes both runtimes refuse the URL.
            await sendRawRequest(
                testServer.port,
                'GET http://name:a-secret@localhost:99999/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
            );

            const entries = findLogEntries(testServer.logEntries, 'bad request target').slice(-2);

            assertEqual('TRACE', entries[0].info.method);
            assertEqual('/refused', entries[0].info.pathname);
            assertEqual('GET', entries[1].info.method);
            assertEqual(null, entries[1].info.pathname);
            assertEqual(false, JSON.stringify(testServer.logEntries).includes('a-secret'));
        });

        it('keeps running after a request the Web Request constructor refuses', async () => {
            const trace = await sendRawRequest(
                testServer.port,
                'TRACE /hello HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx',
            );

            assertMatches(/^HTTP\/1\.1 400 /, trace);

            // Deno accepts a URL with a username and Node.js doesn't. Either
            // answer will do.
            const credentials = await sendRawRequest(
                testServer.port,
                'GET http://name:word@localhost/hello HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
            );

            assertMatches(/^HTTP\/1\.1 (201|400) /, credentials);

            const next = await fetch(`${ testServer.origin }/hello`);

            assertEqual('hello', await next.text());
            assertEqual(0, testServer.fakeProcess.exitCodes.length);
        });

        it('logs the address it listens on', () => {
            const [ entry ] = findLogEntries(testServer.logEntries, 'node.js server running');

            assertEqual('127.0.0.1', entry.info.address);
            assertEqual(testServer.port, entry.info.port);
        });

        it('registers a SIGTERM and a SIGINT handler and no other', () => {
            assertEqual('SIGINT,SIGTERM', [ ...testServer.fakeProcess.handlers.keys() ].sort().join(','));
        });
    });

    describe('response streams', ({ it }) => {
        const hello = makeRoute('/hello', (_context, _request, response) => response.respond(200, null, 'hello'));

        // Each makes a body that never ends, and calls onRelease() when it is
        // let go. "stalled" has a read pending when the client leaves.
        const endlessBodies = {
            'a ReadableStream': (onRelease) => new ReadableStream({
                pull(controller) {
                    controller.enqueue(new Uint8Array(65536));
                },
                cancel: onRelease,
            }),
            'a stalled ReadableStream': (onRelease) => new ReadableStream({
                start(controller) {
                    controller.enqueue(new Uint8Array(10));
                },
                cancel: onRelease,
            }),
            'a Node.js stream': (onRelease) => new Readable({
                read() {
                    this.push(new Uint8Array(65536));
                },
                destroy(error, callback) {
                    onRelease();
                    callback(error);
                },
            }),
            'a Node.js stream as a web stream': (onRelease) => Readable.toWeb(new Readable({
                read() {
                    this.push(new Uint8Array(65536));
                },
                destroy(error, callback) {
                    onRelease();
                    callback(error);
                },
            })),
        };

        // The server must take a client that leaves as routine.
        async function assertStillServing({ origin, fakeProcess, logEntries }) {
            const response = await fetch(`${ origin }/hello`);

            assertEqual('hello', await response.text());
            assertEqual(0, logEntries.filter(({ level }) => /error|warn/i.test(level)).length, 'nothing is logged');
            assertEqual(0, fakeProcess.exitCodes.length);
        }

        for (const [ name, makeBody ] of Object.entries(endlessBodies)) {
            it(`releases ${ name } when the client leaves early`, async () => {
                const released = makeDeferred();

                const route = makeRoute('/endless', (_context, _request, response) => {
                    return response.respondWithStream(200, makeBody(released.resolve), { contentType: 'text/plain' });
                });

                await withTestServer({ routes: [ route, hello ] }, async (testServer) => {
                    const request = http.get(`${ testServer.origin }/endless`, { agent: false });
                    request.on('error', () => {});

                    const [ response ] = await once(request, 'response');
                    response.on('error', () => {});
                    await once(response, 'data');
                    request.destroy();

                    await released.promise;
                    await assertStillServing(testServer);
                });
            }, { timeout: 4000 });

            it(`releases ${ name } when the client left before the handler answered`, async () => {
                const entered = makeDeferred();
                const answer = makeDeferred();
                const released = makeDeferred();

                const route = makeRoute('/late', async (_context, _request, response) => {
                    entered.resolve();
                    await answer.promise;
                    return response.respondWithStream(200, makeBody(released.resolve), { contentType: 'text/plain' });
                });

                await withTestServer({ routes: [ route, hello ] }, async (testServer) => {
                    const closed = makeDeferred();
                    testServer.server.once('request', (_request, nodeResponse) => nodeResponse.once('close', closed.resolve));

                    const request = http.get(`${ testServer.origin }/late`, { agent: false });
                    request.on('error', () => {});

                    await entered.promise;
                    request.destroy();
                    await closed.promise;
                    answer.resolve();

                    await released.promise;
                    await assertStillServing(testServer);
                });
            }, { timeout: 4000 });

            it(`releases ${ name } left as the body of a HEAD response`, async () => {
                const released = makeDeferred();

                const route = makeRoute('/endless', (_context, _request, response) => {
                    return response.respondWithStream(200, makeBody(released.resolve), { contentType: 'text/plain' });
                });

                await withTestServer({ routes: [ route, hello ] }, async (testServer) => {
                    const response = await fetch(`${ testServer.origin }/endless`, { method: 'HEAD' });

                    assertEqual(200, response.status);
                    assertEqual('', await response.text());

                    await released.promise;
                    await assertStillServing(testServer);
                });
            }, { timeout: 4000 });
        }

        it('logs a source that fails, ends the response, and keeps running', async () => {
            const cause = new Error('the source failed');

            const route = makeRoute('/failing', (_context, _request, response) => {
                let count = 0;

                return response.respondWithStream(200, new ReadableStream({
                    pull(controller) {
                        count += 1;
                        if (count > 1) {
                            controller.error(cause);
                        } else {
                            controller.enqueue(new Uint8Array(10));
                        }
                    },
                }), { contentType: 'text/plain' });
            });

            await withTestServer({ routes: [ route, hello ] }, async ({ origin, fakeProcess, logEntries }) => {
                const error = await catchRejection(fetch(`${ origin }/failing`).then((response) => response.text()));

                assert(error, 'the client sees the response break off');

                const [ entry ] = findLogEntries(logEntries, 'error streaming response body');

                assertEqual(cause, entry.error);
                assertEqual('hello', await (await fetch(`${ origin }/hello`)).text());
                assertEqual(0, fakeProcess.exitCodes.length);
            });
        }, { timeout: 4000 });

        it('logs a HEAD response\'s stream that can\'t be released, and keeps running', async () => {
            const cause = new Error('the cancel failed');

            const route = makeRoute('/stuck', (_context, _request, response) => {
                return response.respondWithStream(200, new ReadableStream({
                    cancel() {
                        throw cause;
                    },
                }), { contentType: 'text/plain' });
            });

            await withTestServer({ routes: [ route, hello ] }, async ({ origin, fakeProcess, logEntries }) => {
                await (await fetch(`${ origin }/stuck`, { method: 'HEAD' })).text();
                assertEqual('hello', await (await fetch(`${ origin }/hello`)).text());

                const [ entry ] = findLogEntries(logEntries, 'error releasing the body of a HEAD response');

                assertEqual(cause, entry?.error);
                assertEqual(0, fakeProcess.exitCodes.length);
            });
        }, { timeout: 4000 });
    });

    describe('before the server listens', ({ it }) => {
        it('rejects when a declared secret is missing', async () => {
            const events = [];
            let writerCount = 0;

            const { startOptions, fakeProcess } = makeStartOptions({
                env: { SESSION_SECRET: SECRET_VALUE, EMPTY_SECRET: '' },
                registry: {
                    LoggerWriter: class CountingLoggerWriter {
                        constructor() {
                            writerCount += 1;
                        }

                        write() {}
                    },
                    plugins: new Map([ [ 'recorder', makeRecordingPlugin('recorder', events) ] ]),
                    secrets: {
                        required: [ 'SESSION_SECRET', 'ZEBRA_SECRET', 'EMPTY_SECRET' ],
                        optional: [ 'OPTIONAL_SECRET' ],
                        requiredOutsideDevelopment: [],
                    },
                },
            });

            const caught = await catchRejection(startNodeServer(startOptions));

            assert(caught, 'expected a rejection');
            assertEqual('OperationalError', caught.name);
            assertEqual(
                'Missing required environment secrets: EMPTY_SECRET, ZEBRA_SECRET. '
                + 'Every declared secret is listed in example.env.secrets.',
                caught.message,
            );
            assertNoSecretValue(caught);

            // Nothing was built, so nothing can be listening.
            assertEqual(0, writerCount);
            assertEqual(0, events.length);
            assertEqual(0, fakeProcess.handlers.size);
            assertEqual(0, fakeProcess.exitCodes.length);
        });

        it('rejects when --port is not a valid port', async () => {
            for (const port of [ 'abc', '65536', '-1', '80.5' ]) {
                const events = [];

                const { startOptions, fakeProcess } = makeStartOptions({
                    args: [ '--environment', 'test', `--port=${ port }` ],
                    registry: {
                        plugins: new Map([ [ 'recorder', makeRecordingPlugin('recorder', events) ] ]),
                    },
                });

                // eslint-disable-next-line no-await-in-loop
                const caught = await catchRejection(startNodeServer(startOptions));

                assert(caught, `expected a rejection for port ${ port }`);
                assertEqual('OperationalError', caught.name);
                assertEqual('The server port must be a valid integer from 0 to 65535', caught.message);
                assertEqual(0, events.length);
                assertEqual(0, fakeProcess.handlers.size);
            }
        });

        it('rejects when PORT is not a valid port and --port is absent', async () => {
            const { startOptions } = makeStartOptions({
                args: [ '--environment', 'test' ],
                env: { SESSION_SECRET: SECRET_VALUE, PORT: '70000' },
            });

            const caught = await catchRejection(startNodeServer(startOptions));

            assert(caught, 'expected a rejection');
            assertEqual('OperationalError', caught.name);
            assertEqual('The server port must be a valid integer from 0 to 65535', caught.message);
            assertNoSecretValue(caught);
        });

        it('rejects when the config file is missing', async () => {
            const { startOptions, fakeProcess } = makeStartOptions({ sourceConfig: null });

            const caught = await catchRejection(startNodeServer(startOptions));

            assert(caught, 'expected a rejection');
            assertEqual('OperationalError', caught.name);
            assertEqual(`Unable to read config file from ${ CONFIG_FILEPATH }`, caught.message);
            assertEqual(0, fakeProcess.handlers.size);
        });

        it('rejects when the config has no section for the environment', async () => {
            const { startOptions } = makeStartOptions({ args: [ '-e', 'staging', '-p', '0' ] });

            const caught = await catchRejection(startNodeServer(startOptions));

            assert(caught, 'expected a rejection');
            assertEqual('OperationalError', caught.name);
            assertMatches('staging', caught.message);
        });

        it('selects the development environment when neither --environment nor NODE_ENV is given', async () => {
            const { startOptions } = makeStartOptions({ args: [ '--port', '0' ] });

            const caught = await catchRejection(startNodeServer(startOptions));

            // The test config has no development section.
            assert(caught, 'expected a rejection');
            assertEqual('OperationalError', caught.name);
            assertMatches('development', caught.message);
        });

        it('rejects in development when the registry can\'t supply the working tree', async () => {
            const events = [];

            const { startOptions, fakeProcess } = makeStartOptions({
                args: [ '--environment', 'development', '--port', '0' ],
                sourceConfig: { name: 'node-server-test', environments: { development: { LOGGER: { level: 'DEBUG' } } } },
                registry: {
                    plugins: new Map([ [ 'recorder', makeRecordingPlugin('recorder', events) ] ]),
                },
            });

            const caught = await catchRejection(startNodeServer(startOptions));

            // Working-tree content is on by default in development, and
            // this registry has no contentRoots export.
            assert(caught, 'expected a rejection');
            assertEqual('AssertionError', caught.name);
            assertMatches('contentRoots', caught.message);

            // The application was booted, so its services are closed.
            assertEqual('register:recorder,close:recorderService', events.join(','));
            assertEqual(0, fakeProcess.handlers.size);
            assertEqual(0, fakeProcess.exitCodes.length);
        });

        it('starts in development without the working tree when CONTENT_STORE.workingTree is false', async () => {
            const options = {
                args: [ '--environment', 'development', '--port', '0' ],
                sourceConfig: {
                    name: 'node-server-test',
                    environments: {
                        development: { LOGGER: { level: 'DEBUG' }, CONTENT_STORE: { workingTree: false } },
                    },
                },
            };

            await withTestServer(options, async ({ origin }) => {
                const response = await fetch(`${ origin }/hello`);

                assertEqual(200, response.status);
                assertEqual('hello', await response.text());
            });
        });

        it('rejects and exits 1 when the port can\'t be bound', async () => {
            const occupant = http.createServer();

            occupant.listen(0, '127.0.0.1');
            await once(occupant, 'listening');

            try {
                const { startOptions, fakeProcess, logEntries } = makeStartOptions({
                    args: [ '--environment', 'test', '--port', String(occupant.address().port) ],
                });

                const caught = await catchRejection(startNodeServer(startOptions));

                assert(caught, 'expected a rejection');
                assertEqual('EADDRINUSE', caught.code);
                assertEqual('1', fakeProcess.exitCodes.join(','));
                assertEqual(0, fakeProcess.handlers.size);

                const [ entry ] = findLogEntries(logEntries, 'node.js server error event');

                assertEqual('ERROR', entry.level);
                assertEqual(caught, entry.error);
            } finally {
                occupant.close();
                await once(occupant, 'close');
            }
        });
    });

    describe('environment selection', ({ it }) => {
        it('reads NODE_ENV when --environment is absent', async () => {
            const options = {
                args: [ '--port', '0' ],
                env: { SESSION_SECRET: SECRET_VALUE, NODE_ENV: 'test' },
            };

            await withTestServer(options, ({ appContext }) => {
                assertEqual('test', appContext.config.environment);
            });
        });

        it('listens on PORT when --port is absent', async () => {
            const options = {
                args: [ '--environment', 'test' ],
                env: { SESSION_SECRET: SECRET_VALUE, PORT: '0' },
            };

            await withTestServer(options, ({ server }) => {
                assert(server.listening);
            });
        });
    });

    describe('lifecycle hooks', ({ it }) => {
        it('runs start hooks once the server listens, and stop hooks in reverse before services close', async () => {
            const events = [];

            class RecordingLoggerWriter {
                write(_name, _levelCode, _level, message) {
                    if (message === 'node.js server running') {
                        events.push('listening');
                    }
                }
            }

            const options = {
                registry: {
                    LoggerWriter: RecordingLoggerWriter,
                    plugins: new Map([
                        [ 'first', makeRecordingPlugin('first', events) ],
                        [ 'second', makeRecordingPlugin('second', events) ],
                    ]),
                },
                app: {
                    start() {
                        events.push('start:app');
                    },
                    stop() {
                        events.push('stop:app');
                    },
                },
            };

            await withTestServer(options, async ({ shutdown, fakeProcess }) => {
                assertEqual(
                    'register:first,register:second,listening,start:first,start:second,start:app',
                    events.join(','),
                );

                events.length = 0;
                shutdown('test', { force: false });

                assertEqual(0, await fakeProcess.exited);
                assertEqual(
                    'stop:app,stop:second,stop:first,close:secondService,close:firstService',
                    events.join(','),
                );
            });
        });

        it('exits 1 after a plugin reports an unexpected error', async () => {
            const events = [];
            const failure = new Error('the job loop broke');
            let reportUnexpectedError;

            const plugin = makeRecordingPlugin('worker', events);

            plugin.start = (_context, { onUnexpectedError }) => {
                reportUnexpectedError = onUnexpectedError;
            };

            const options = { registry: { plugins: new Map([ [ 'worker', plugin ] ]) } };

            await withTestServer(options, async ({ fakeProcess, logEntries }) => {
                assertEqual(0, fakeProcess.exitCodes.length);

                reportUnexpectedError(failure);

                assertEqual(1, await fakeProcess.exited);
                assertEqual('register:worker,stop:worker,close:workerService', events.join(','));

                const [ entry ] = findLogEntries(logEntries, 'unexpected error reported by a plugin');

                assertEqual('ERROR', entry.level);
                assertEqual(failure, entry.error);

                const [ closing ] = findLogEntries(logEntries, 'closing server');

                assertEqual('fatal plugin error', closing.info.reason);
                assertEqual(false, closing.info.force);
            });
        });

        it('exits 1 when a start hook fails, and still resolves', async () => {
            const events = [];
            const failure = new Error('the job loop would not start');

            const plugin = makeRecordingPlugin('worker', events);

            plugin.start = () => {
                throw failure;
            };

            const options = {
                registry: { plugins: new Map([ [ 'worker', plugin ] ]) },
                app: {
                    start() {
                        events.push('start:app');
                    },
                },
            };

            await withTestServer(options, async ({ fakeProcess, logEntries }) => {
                assertEqual(1, await fakeProcess.exited);

                // The app's start hook never ran; the stop sweep still did.
                assertEqual('register:worker,stop:worker,close:workerService', events.join(','));

                const [ entry ] = findLogEntries(logEntries, 'error starting a plugin');

                assertEqual('ERROR', entry.level);
                assertEqual(failure, entry.error);

                const [ closing ] = findLogEntries(logEntries, 'closing server');

                assertEqual('fatal start error', closing.info.reason);
            });
        });

        it('logs a failing stop hook and still closes services and exits', async () => {
            const events = [];
            const failure = new Error('the job loop would not stop');

            const plugin = makeRecordingPlugin('worker', events);

            plugin.stop = () => {
                throw failure;
            };

            const options = { registry: { plugins: new Map([ [ 'worker', plugin ] ]) } };

            await withTestServer(options, async ({ shutdown, fakeProcess, logEntries }) => {
                shutdown('test', { force: false });

                assertEqual(0, await fakeProcess.exited);
                assertEqual('register:worker,start:worker,close:workerService', events.join(','));

                const [ entry ] = findLogEntries(logEntries, 'error stopping plugin during shutdown');

                assertEqual('worker', entry.info.name);
                assertEqual(failure, entry.error);
            });
        });
    });

    describe('unexpected errors', ({ it }) => {
        it('answers 500 without the error\'s message, then exits 1', async () => {
            const events = [];

            const options = {
                registry: { plugins: new Map([ [ 'recorder', makeRecordingPlugin('recorder', events) ] ]) },
                routes: [
                    makeRoute('/broken', () => {
                        throw new TypeError('an internal detail');
                    }),
                ],
            };

            await withTestServer(options, async ({ origin, fakeProcess, logEntries }) => {
                const response = await fetch(`${ origin }/broken`);

                assertEqual(500, response.status);
                assertEqual('no-store', response.headers.get('cache-control'));
                assertEqual('text/plain; charset=utf-8', response.headers.get('content-type'));
                assertEqual('Internal Server Error\n', await response.text());

                assertEqual(1, await fakeProcess.exited);
                assertEqual('1', fakeProcess.exitCodes.join(','));
                assertEqual('register:recorder,start:recorder,stop:recorder,close:recorderService', events.join(','));

                const [ routing ] = findLogEntries(logEntries, 'unexpected error while routing request');
                const [ handling ] = findLogEntries(logEntries, 'unhandled error while handling request');
                const [ closing ] = findLogEntries(logEntries, 'closing server');

                assertEqual('ERROR', routing.level);
                assertEqual('an internal detail', routing.error.message);
                assertEqual('ERROR', handling.level);
                assertEqual('fatal router error', closing.info.reason);
                assertEqual(false, closing.info.force);
                assertEqual(1, closing.info.exitCode);
            });
        });

        it('answers a HEAD request with 500 and no body', async () => {
            const options = {
                routes: [
                    makeRoute('/broken', () => {
                        throw new TypeError('an internal detail');
                    }),
                ],
            };

            await withTestServer(options, async ({ origin, fakeProcess }) => {
                const response = await fetch(`${ origin }/broken`, { method: 'HEAD' });

                assertEqual(500, response.status);
                assertEqual('no-store', response.headers.get('cache-control'));
                assertEqual('', await response.text());
                assertEqual(1, await fakeProcess.exited);
            });
        });
    });

    describe('signals', ({ it }) => {
        // One request that stays in flight until the test releases it.
        function makeHeldRoute(events) {
            const entered = makeDeferred();
            const release = makeDeferred();

            const route = makeRoute('/held', async (_context, _request, response) => {
                entered.resolve();
                await release.promise;
                events.push('request finished');
                return response.respond(200, null, 'late');
            });

            return { route, entered, release };
        }

        it('drains on SIGTERM: an in-flight request finishes, then the server exits 0', async () => {
            const events = [];
            const held = makeHeldRoute(events);

            const options = {
                registry: { plugins: new Map([ [ 'recorder', makeRecordingPlugin('recorder', events) ] ]) },
                routes: [ held.route, makeRoute('/hello', (_context, _request, response) => response.respond(200, null, 'hello')) ],
            };

            await withTestServer(options, async ({ origin, fakeProcess, logEntries }) => {
                // Leaves an idle keep-alive connection behind, which a drain
                // must close for the server to exit.
                await (await fetch(`${ origin }/hello`)).text();

                const pending = fetch(`${ origin }/held`);

                await held.entered.promise;
                events.length = 0;

                fakeProcess.handlers.get('SIGTERM')();

                // Plugins stop at once, so a slow request doesn't use up the
                // time their running work has to finish (PLUG-2).
                assertEqual('stop:recorder', events.join(','));

                held.release.resolve();

                const response = await pending;

                assertEqual(200, response.status);
                assertEqual('late', await response.text());
                assertEqual(0, await fakeProcess.exited);

                // Services close only after the request is done too.
                assertEqual('stop:recorder,request finished,close:recorderService', events.join(','));

                const [ closing ] = findLogEntries(logEntries, 'closing server');

                assertEqual('SIGTERM', closing.info.reason);
                assertEqual(false, closing.info.force);

                const [ closed ] = findLogEntries(logEntries, 'server closed; exiting');

                assertEqual(0, closed.info.exitCode);
            });
        });

        it('closes services only after a stop hook that outlasts the last request', async () => {
            const events = [];
            const held = makeHeldRoute(events);
            const stopping = makeDeferred();
            const plugin = makeRecordingPlugin('recorder', events);

            plugin.stop = async () => {
                events.push('stopping');
                await stopping.promise;
                events.push('stopped');
            };

            const options = {
                registry: { plugins: new Map([ [ 'recorder', plugin ] ]) },
                routes: [ held.route ],
            };

            await withTestServer(options, async ({ origin, server, fakeProcess }) => {
                const pending = fetch(`${ origin }/held`);

                await held.entered.promise;
                events.length = 0;

                const drained = once(server, 'close');

                fakeProcess.handlers.get('SIGTERM')();
                held.release.resolve();
                await (await pending).text();
                await drained;

                assertEqual('stopping,request finished', events.join(','));
                assertEqual(0, fakeProcess.exitCodes.length);

                stopping.resolve();

                assertEqual(0, await fakeProcess.exited);
                assertEqual('stopping,request finished,stopped,close:recorderService', events.join(','));
            });
        });

        it('keeps services working for a request in flight after the stop hooks ran', async () => {
            const events = [];
            const entered = makeDeferred();
            const release = makeDeferred();

            const route = makeRoute('/held', async (context, _request, response) => {
                entered.resolve();
                await release.promise;
                events.push(`used:${ typeof context.getService('recorderService').close }`);
                return response.respond(200, null, 'late');
            });

            const options = {
                registry: { plugins: new Map([ [ 'recorder', makeRecordingPlugin('recorder', events) ] ]) },
                routes: [ route ],
            };

            await withTestServer(options, async ({ origin, fakeProcess }) => {
                const pending = fetch(`${ origin }/held`);

                await entered.promise;
                events.length = 0;

                fakeProcess.handlers.get('SIGTERM')();
                release.resolve();
                await (await pending).text();
                await fakeProcess.exited;

                assertEqual('stop:recorder,used:function,close:recorderService', events.join(','));
            });
        });

        // S07 OP11: Node.js kept the connection of a request that finished
        // during a drain open until the client let go of it, about three
        // seconds with fetch(), and the exit waited for it.
        it('exits promptly after a drain when the in-flight request is on a keep-alive connection', async () => {
            const events = [];
            const held = makeHeldRoute(events);

            await withTestServer({ routes: [ held.route ] }, async ({ origin, fakeProcess }) => {
                // No `connection` request header: fetch() keeps the connection alive.
                const pending = fetch(`${ origin }/held`);

                await held.entered.promise;

                fakeProcess.handlers.get('SIGTERM')();

                const releasedAt = Date.now();
                held.release.resolve();

                const response = await pending;

                assertEqual(200, response.status);
                assertEqual('late', await response.text());
                assertEqual(0, await fakeProcess.exited);

                const elapsed = Date.now() - releasedAt;

                assert(elapsed < 1500, `the exit came ${ elapsed } ms after the response`);
                assertEqual('0', fakeProcess.exitCodes.join(','));
            });
        }, { timeout: 8000 });

        // Its headers are already sent, so it can't carry Connection: close.
        it('exits promptly after a drain when a response was already streaming', async () => {
            const finish = makeDeferred();

            const route = makeRoute('/stream', (_context, _request, response) => {
                const body = new ReadableStream({
                    async start(controller) {
                        controller.enqueue(new TextEncoder().encode('first, '));
                        await finish.promise;
                        controller.enqueue(new TextEncoder().encode('second'));
                        controller.close();
                    },
                });

                return response.respond(200, null, body);
            });

            await withTestServer({ routes: [ route ] }, async ({ origin, fakeProcess }) => {
                // Resolves once the headers have arrived.
                const response = await fetch(`${ origin }/stream`);

                fakeProcess.handlers.get('SIGTERM')();

                const releasedAt = Date.now();
                finish.resolve();

                assertEqual('first, second', await response.text());
                assertEqual(0, await fakeProcess.exited);

                const elapsed = Date.now() - releasedAt;

                assert(elapsed < 1500, `the exit came ${ elapsed } ms after the response`);
            });
        }, { timeout: 8000 });

        it('answers Connection: close during a drain, and not before one', async () => {
            const held = makeHeldRoute([]);
            const agent = new http.Agent({ keepAlive: true });

            const options = {
                routes: [ held.route, makeRoute('/hello', (_context, _request, response) => response.respond(200, null, 'hello')) ],
            };

            try {
                await withTestServer(options, async ({ origin, fakeProcess }) => {
                    const before = await getWithAgent(agent, `${ origin }/hello`);

                    const pending = getWithAgent(agent, `${ origin }/held`);

                    await held.entered.promise;

                    fakeProcess.handlers.get('SIGTERM')();
                    held.release.resolve();

                    const during = await pending;

                    assertEqual(200, before.status);
                    assert(before.headers.connection !== 'close', 'a response before a drain keeps the connection');
                    assertEqual(200, during.status);
                    assertEqual('late', during.body);
                    assertEqual('close', during.headers.connection);
                    assertEqual(0, await fakeProcess.exited);
                });
            } finally {
                agent.destroy();
            }
        });

        it('forces on SIGINT: an in-flight request is dropped and the server exits 0', async () => {
            const events = [];
            const held = makeHeldRoute(events);

            const options = {
                registry: { plugins: new Map([ [ 'recorder', makeRecordingPlugin('recorder', events) ] ]) },
                routes: [ held.route ],
            };

            await withTestServer(options, async ({ origin, fakeProcess, logEntries }) => {
                const pending = catchRejection(fetch(`${ origin }/held`));

                await held.entered.promise;
                events.length = 0;

                fakeProcess.handlers.get('SIGINT')();

                assertEqual(0, await fakeProcess.exited);
                assert(await pending, 'expected the in-flight request to be dropped');

                // The handler is never released: a real process is gone by now.
                assertEqual('stop:recorder,close:recorderService', events.join(','));

                const [ closing ] = findLogEntries(logEntries, 'closing server');

                assertEqual('SIGINT', closing.info.reason);
                assertEqual(true, closing.info.force);
            });
        });

        it('ignores a second signal while it is shutting down', async () => {
            await withTestServer({}, async ({ fakeProcess, logEntries }) => {
                fakeProcess.handlers.get('SIGTERM')();
                fakeProcess.handlers.get('SIGINT')();

                assertEqual(0, await fakeProcess.exited);
                assertEqual(1, findLogEntries(logEntries, 'closing server').length);
                assertEqual('0', fakeProcess.exitCodes.join(','));
            });
        });
    });
});
