/**
 * Smart HTTP (v1) ref discovery.
 * @module git/protocol/discover
 */

import { GitError } from '../errors.js';
import { requestInfoRefs } from './http.js';
import { createPktLineReader, decodePktLineText } from './pkt-line.js';


const ZERO_OID = '0000000000000000000000000000000000000000';
const HEX_OID_PATTERN = /^[0-9a-f]{40}$/;


/**
 * @typedef {Object} RefAdvertisement
 * @property {Map<string, string>} refs - Ref name (including `HEAD` when
 *   advertised) to oid; peeled `^{}` lines are omitted
 * @property {Map<string, (string|true)>} capabilities - `name=value`
 *   capabilities map to the value, bare ones to `true`
 * @property {Map<string, string>} symrefs - From `symref=<from>:<to>`
 *   capabilities, such as `HEAD` to `refs/heads/main`
 * @property {string|null} headOid - The advertised `HEAD` oid, if any
 */

/**
 * Discovers a remote's refs and capabilities for one service.
 * @param {Object} options
 * @param {string} options.url - Repository URL
 * @param {string} options.service - `'git-upload-pack'` or `'git-receive-pack'`
 * @param {HeadersInit} [options.headers] - Sent unchanged with the request
 * @param {Function} [options.fetch=globalThis.fetch]
 * @returns {Promise<RefAdvertisement>} An empty repository yields zero refs
 * @throws {GitError} `ProtocolError` for an `ERR` line, a missing or wrong
 *   `# service=` header, or a malformed ref line; `Unsupported`
 *   (`reason: 'object-format'`) for a non-sha1 object format; any error of
 *   {@link requestInfoRefs}
 */
export async function discoverRefs(options) {
    const { url, service, headers, fetch: fetchOption } = options ?? {};

    const response = await requestInfoRefs({ url, service, headers, fetch: fetchOption });
    const reader = createPktLineReader(response.body);

    const serviceLine = await readTextLine(reader);
    if (serviceLine !== `# service=${ service }`) {
        throw protocolError(`Expected "# service=${ service }", got ${ JSON.stringify(serviceLine) }`);
    }
    if ((await reader.read()).type !== 'flush') {
        throw protocolError('Expected a flush after the service header');
    }

    const refs = new Map();
    const symrefs = new Map();
    let capabilities = new Map();
    let isFirstLine = true;

    for (;;) {
        const line = await readTextLine(reader);
        if (line === null) {
            break;
        }

        let refText = line;
        if (isFirstLine) {
            const nulIndex = line.indexOf('\0');
            if (nulIndex !== -1) {
                refText = line.slice(0, nulIndex);
                capabilities = parseCapabilities(line.slice(nulIndex + 1), symrefs);
            }
            isFirstLine = false;
        }

        const [ oid, name ] = refText.split(' ');
        if (!HEX_OID_PATTERN.test(oid) || !name) {
            throw protocolError(`Malformed ref line: ${ JSON.stringify(line) }`);
        }

        // An empty repository advertises only `<zero-id> capabilities^{}`;
        // peeled tag lines (`^{}`) add nothing the core uses.
        if (name.endsWith('^{}') || oid === ZERO_OID) {
            continue;
        }
        refs.set(name, oid);
    }

    // Drain the rest of the body (normally nothing) so the connection can be
    // reused.
    while ((await reader.read()).type !== 'end') {
        // Discard.
    }

    const objectFormat = capabilities.get('object-format');
    if (objectFormat !== undefined && objectFormat !== 'sha1') {
        throw new GitError('Unsupported', `Unsupported object format: ${ objectFormat }`, {
            data: { reason: 'object-format', objectFormat },
        });
    }

    return { refs, capabilities, symrefs, headOid: refs.get('HEAD') ?? null };
}


// Returns the next text line, or null at a flush or the end of the stream.
async function readTextLine(reader) {
    const packet = await reader.read();
    if (packet.type !== 'data') {
        return null;
    }

    const text = decodePktLineText(packet.payload);
    if (text.startsWith('ERR ')) {
        throw new GitError('ProtocolError', `Remote error: ${ text.slice(4) }`, {
            data: { reason: 'remote-error', message: text.slice(4) },
        });
    }
    return text;
}

function parseCapabilities(text, symrefs) {
    const capabilities = new Map();

    for (const token of text.split(' ')) {
        if (token.length === 0) {
            continue;
        }

        const equalsIndex = token.indexOf('=');
        if (equalsIndex === -1) {
            capabilities.set(token, true);
            continue;
        }

        const name = token.slice(0, equalsIndex);
        const value = token.slice(equalsIndex + 1);
        capabilities.set(name, value);

        if (name === 'symref') {
            const colonIndex = value.indexOf(':');
            if (colonIndex !== -1) {
                symrefs.set(value.slice(0, colonIndex), value.slice(colonIndex + 1));
            }
        }
    }

    return capabilities;
}

function protocolError(message) {
    return new GitError('ProtocolError', message, { data: { reason: 'bad-advertisement' } });
}
