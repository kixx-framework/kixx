/**
 * A local git smart-HTTP server: `git-http-backend` run as CGI behind
 * `node:http`. Tests start it in-process on a random port; it can also run
 * standalone:
 *
 *     node tools/git-server.js --root <dir> [--port N] [--host H]
 *
 * Every bare repository under the root is served at `<url>/<name>.git`, with
 * pushes enabled and strict object checking on receive.
 * @module tools/git-server
 */

import process from 'node:process';
import { Buffer } from 'node:buffer';
import http from 'node:http';
import util from 'node:util';
import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';


const USAGE = 'Usage: node tools/git-server.js --root <dir> [--port N] [--host H]';

const execFileAsync = util.promisify(execFile);

// Server-level config passed through the environment, so every served repo
// accepts pushes without per-repo config, and the server validates every
// pushed object strictly (our strongest oracle for pushes).
const SERVER_CONFIG = [
    [ 'http.receivepack', 'true' ],
    [ 'receive.fsckObjects', 'true' ],
];


/**
 * Starts a git smart-HTTP server.
 * @param {Object} options
 * @param {string} options.root - Directory containing the bare repositories to serve
 * @param {number} [options.port=0] - Port to listen on; 0 picks a random free port
 * @param {string} [options.host='127.0.0.1'] - Interface to bind
 * @returns {Promise<{ url: string, port: number, close: function(): Promise<void> }>}
 *   `url` is the base URL, such as `http://127.0.0.1:PORT`. `close()` stops
 *   accepting requests, drops idle keep-alive connections, and resolves once
 *   the server has stopped.
 * @throws {Error} When `root` is missing or `git --exec-path` fails
 */
export async function startGitServer(options) {
    const {
        root,
        port = 0,
        host = '127.0.0.1',
    } = options ?? {};

    if (typeof root !== 'string' || root.length === 0) {
        throw new Error('startGitServer() requires options.root');
    }

    const { stdout } = await execFileAsync('git', [ '--exec-path' ]);
    const backendPath = path.join(stdout.trim(), 'git-http-backend');
    const projectRoot = path.resolve(root);

    const server = http.createServer((req, res) => {
        // A bad request (such as a malformed percent-escape) must fail only
        // that request, never the whole server.
        try {
            handleRequest({ req, res, backendPath, projectRoot });
        } catch (error) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end(`${ error.message }\n`);
        }
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.off('error', reject);
            resolve();
        });
    });

    const actualPort = server.address().port;

    function close() {
        return new Promise((resolve, reject) => {
            server.close((error) => {
                if (error) {
                    reject(error);
                } else {
                    resolve();
                }
            });
            // Real git clients hold keep-alive connections open, which would
            // otherwise keep close() from ever completing.
            server.closeAllConnections();
        });
    }

    return {
        url: `http://${ host }:${ actualPort }`,
        port: actualPort,
        close,
    };
}


function handleRequest({ req, res, backendPath, projectRoot }) {
    const requestUrl = new URL(req.url, 'http://localhost');

    const child = spawn(backendPath, [], {
        env: buildCgiEnvironment({ req, requestUrl, projectRoot }),
        stdio: [ 'pipe', 'pipe', 'pipe' ],
    });

    const stderrChunks = [];
    let headerBytes = Buffer.alloc(0);
    let hasSentHeaders = false;
    let hasFailed = false;

    function fail(message) {
        if (hasFailed) {
            return;
        }
        hasFailed = true;

        if (hasSentHeaders) {
            // Too late for a status code; cutting the body short is the only
            // signal left to the client.
            res.destroy();
            return;
        }

        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(message);
    }

    // The backend may exit before reading the whole body (for example on a
    // 404), which surfaces as EPIPE here. The response still comes from stdout.
    child.stdin.on('error', () => {});
    req.on('error', () => child.kill());
    req.pipe(child.stdin);

    child.on('error', (error) => fail(`Failed to run git-http-backend: ${ error.message }\n`));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    child.stdout.on('data', (chunk) => {
        if (hasFailed) {
            return;
        }

        if (hasSentHeaders) {
            writeBody(chunk);
            return;
        }

        headerBytes = Buffer.concat([ headerBytes, chunk ]);
        const parsed = parseCgiHeaders(headerBytes);
        if (!parsed) {
            return;
        }

        res.statusCode = parsed.status;
        if (parsed.statusMessage) {
            res.statusMessage = parsed.statusMessage;
        }
        for (const [ name, value ] of parsed.headers) {
            res.appendHeader(name, value);
        }
        hasSentHeaders = true;

        if (parsed.body.length > 0) {
            writeBody(parsed.body);
        }
    });

    function writeBody(chunk) {
        // Stream with backpressure instead of buffering whole packs.
        if (!res.write(chunk)) {
            child.stdout.pause();
            res.once('drain', () => child.stdout.resume());
        }
    }

    child.on('close', (exitCode) => {
        if (hasFailed) {
            return;
        }

        if (!hasSentHeaders) {
            const stderr = Buffer.concat(stderrChunks).toString('utf8');
            fail(`git-http-backend exited with code ${ exitCode } before sending headers\n${ stderr }`);
            return;
        }

        res.end();
    });
}

function buildCgiEnvironment({ req, requestUrl, projectRoot }) {
    const env = {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: '1',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        REQUEST_METHOD: req.method,
        PATH_INFO: decodeURIComponent(requestUrl.pathname),
        QUERY_STRING: requestUrl.search.slice(1),
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        REMOTE_ADDR: req.socket.remoteAddress ?? '',
        SERVER_PROTOCOL: `HTTP/${ req.httpVersion }`,
    };

    // Without CONTENT_LENGTH the backend reads the body to EOF, which is what
    // a chunked request (real git's large pushes) needs.
    if (req.headers['content-length'] !== undefined) {
        env.CONTENT_LENGTH = req.headers['content-length'];
    }

    // Real git gzips large request bodies; the backend inflates them itself.
    if (req.headers['content-encoding'] !== undefined) {
        env.HTTP_CONTENT_ENCODING = req.headers['content-encoding'];
    }

    env.GIT_CONFIG_COUNT = String(SERVER_CONFIG.length);
    SERVER_CONFIG.forEach(([ key, value ], index) => {
        env[`GIT_CONFIG_KEY_${ index }`] = key;
        env[`GIT_CONFIG_VALUE_${ index }`] = value;
    });

    return env;
}

function parseCgiHeaders(bytes) {
    const crlfIndex = bytes.indexOf('\r\n\r\n');
    const lfIndex = bytes.indexOf('\n\n');

    let end;
    let separatorLength;
    if (crlfIndex !== -1 && (lfIndex === -1 || crlfIndex < lfIndex)) {
        end = crlfIndex;
        separatorLength = 4;
    } else if (lfIndex !== -1) {
        end = lfIndex;
        separatorLength = 2;
    } else {
        return null;
    }

    let status = 200;
    let statusMessage = '';
    const headers = [];

    for (const line of bytes.subarray(0, end).toString('latin1').split(/\r?\n/)) {
        const colonIndex = line.indexOf(':');
        if (colonIndex === -1) {
            continue;
        }

        const name = line.slice(0, colonIndex).trim();
        const value = line.slice(colonIndex + 1).trim();

        // CGI reports the HTTP status as a pseudo-header (RFC 3875 6.3.3).
        if (name.toLowerCase() === 'status') {
            const match = /^(\d{3})\s*(.*)$/.exec(value);
            if (match) {
                status = Number.parseInt(match[1], 10);
                statusMessage = match[2];
            }
        } else {
            headers.push([ name, value ]);
        }
    }

    return {
        status,
        statusMessage,
        headers,
        body: bytes.subarray(end + separatorLength),
    };
}

async function main() {
    let args;
    try {
        args = util.parseArgs({
            args: process.argv.slice(2),
            strict: true,
            options: {
                root: { type: 'string' },
                port: { type: 'string', default: '0' },
                host: { type: 'string', default: '127.0.0.1' },
            },
        });
    } catch (error) {
        process.stderr.write(`${ error.message }\n${ USAGE }\n`);
        process.exit(1);
    }

    const { root, port, host } = args.values;
    if (!root) {
        process.stderr.write(`--root is required\n${ USAGE }\n`);
        process.exit(1);
    }

    const server = await startGitServer({ root, port: Number.parseInt(port, 10), host });
    process.stdout.write(`${ server.url }\n`);

    async function shutdown() {
        await server.close();
        process.exit(0);
    }

    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
}


// Run only as the entry script, so importing this module starts nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        process.stderr.write(`${ error.stack }\n`);
        process.exit(1);
    });
}
