/**
 * upload-pack (fetch) request writing, response parsing, and the shared
 * download step used by clone and fetch.
 * @module git/protocol/upload-pack
 */

import { GitError } from '../errors.js';
import { concatBytes } from '../bytes/bytes.js';
import { unpackPack } from '../pack/pack-reader.js';
import { postService } from './http.js';
import { FLUSH_PKT, createPktLineReader, decodePktLineText, encodePktLine } from './pkt-line.js';
import { demultiplexSideBand } from './sideband.js';


const SERVICE = 'git-upload-pack';
const AGENT = 'lean-git-core';
const REQUIRED_CAPABILITIES = [ 'side-band-64k', 'shallow' ];
// Without ofs-delta the server sends REF_DELTA entries, which the pack reader
// also resolves; some servers (Cloudflare Artifacts) never advertise it.
const OPTIONAL_CAPABILITIES = [ 'ofs-delta', 'no-progress' ];
const HEX_OID_PATTERN = /^[0-9a-f]{40}$/;


/**
 * Builds the upload-pack request body for one stateless round: wants (with
 * capabilities on the first), shallow lines, an optional `deepen`, a flush,
 * haves, then `done`.
 * @param {Object} options
 * @param {string[]} options.wants - At least one oid
 * @param {string[]} [options.haves=[]]
 * @param {string[]} [options.shallows=[]] - The client's shallow boundary commits
 * @param {number|null} [options.depth=null] - Sends `deepen <depth>` when set
 * @param {string[]} [options.capabilities=[]] - Appended to the first want
 * @returns {Uint8Array}
 */
export function writeUploadPackRequest(options) {
    const {
        wants,
        haves = [],
        shallows = [],
        depth = null,
        capabilities = [],
    } = options ?? {};

    const parts = wants.map((oid, index) => {
        const suffix = index === 0 && capabilities.length > 0 ? ` ${ capabilities.join(' ') }` : '';
        return encodePktLine(`want ${ oid }${ suffix }\n`);
    });

    for (const oid of shallows) {
        parts.push(encodePktLine(`shallow ${ oid }\n`));
    }
    if (depth !== null) {
        parts.push(encodePktLine(`deepen ${ depth }\n`));
    }
    parts.push(FLUSH_PKT);

    for (const oid of haves) {
        parts.push(encodePktLine(`have ${ oid }\n`));
    }
    parts.push(encodePktLine('done\n'));

    return concatBytes(parts);
}

/**
 * Reads an upload-pack response up to the pack: the shallow-info section
 * (only when the request deepened), then exactly one `ACK <oid>` or `NAK`.
 * Without `multi_ack*` and with `done` sent, the server sends exactly one of
 * those before the side-band pack.
 * @param {import('./pkt-line.js').PktLineReader} reader
 * @param {Object} [options]
 * @param {boolean} [options.isDeepen=false] - Whether the request sent `deepen`
 * @returns {Promise<{ shallows: string[], unshallows: string[], packStream: AsyncGenerator<Uint8Array> }>}
 *   `packStream` yields the pack bytes from side-band channel 1
 * @throws {GitError} `ProtocolError` with `reason: 'remote-error'` for an
 *   `ERR` line, or `reason: 'unexpected-line'` for anything else out of place
 */
export async function readUploadPackResponse(reader, options) {
    const { isDeepen = false } = options ?? {};
    const shallows = [];
    const unshallows = [];

    if (isDeepen) {
        for (;;) {
            const packet = await reader.read();
            if (packet.type === 'flush') {
                break;
            }

            const line = readLine(packet);
            const [ keyword, oid ] = line.split(' ');
            if (keyword === 'shallow' && HEX_OID_PATTERN.test(oid)) {
                shallows.push(oid);
            } else if (keyword === 'unshallow' && HEX_OID_PATTERN.test(oid)) {
                unshallows.push(oid);
            } else {
                throw unexpectedLine(line);
            }
        }
    }

    const line = readLine(await reader.read());
    if (line !== 'NAK' && !/^ACK [0-9a-f]{40}$/.test(line)) {
        throw unexpectedLine(line);
    }

    return { shallows, unshallows, packStream: demultiplexSideBand(reader) };
}

/**
 * Selects the upload-pack capabilities to request from an advertisement:
 * the required ones, the optional ones the server advertised, and our agent.
 * @param {Map<string, (string|true)>} advertised
 * @returns {string[]}
 * @throws {GitError} `Unsupported` (`reason: 'missing-capability'`) when
 *   `side-band-64k` or `shallow` is not advertised
 */
export function selectUploadPackCapabilities(advertised) {
    for (const name of REQUIRED_CAPABILITIES) {
        if (!advertised.has(name)) {
            throw new GitError('Unsupported', `Server does not support ${ name }`, {
                data: { reason: 'missing-capability', capability: name },
            });
        }
    }

    const selected = [ ...REQUIRED_CAPABILITIES, ...OPTIONAL_CAPABILITIES.filter((name) => advertised.has(name)) ];
    if (advertised.has('agent')) {
        selected.push(`agent=${ AGENT }`);
    }
    return selected;
}

/**
 * Runs one upload-pack round and streams the returned pack into the object
 * store. Refs are not touched.
 * @param {import('../stores/store-types.js').ObjectStore} objects
 * @param {Object} options
 * @param {string} options.url
 * @param {Map<string, (string|true)>} options.capabilities - As advertised
 * @param {string[]} options.wants
 * @param {string[]} [options.haves=[]]
 * @param {string[]} [options.shallows=[]]
 * @param {number|null} [options.depth=null]
 * @param {HeadersInit} [options.headers]
 * @param {Function} [options.fetch]
 * @returns {Promise<{ objectCount: number, shallows: string[], unshallows: string[] }>}
 * @throws {GitError} Any error of {@link selectUploadPackCapabilities},
 *   {@link readUploadPackResponse}, `postService`, or `unpackPack`
 */
export async function downloadPack(objects, options) {
    const {
        url,
        capabilities,
        wants,
        haves = [],
        shallows = [],
        depth = null,
        headers,
        fetch: fetchOption,
    } = options ?? {};

    const body = writeUploadPackRequest({
        wants,
        haves,
        shallows,
        depth,
        capabilities: selectUploadPackCapabilities(capabilities),
    });

    const response = await postService({ url, service: SERVICE, body, headers, fetch: fetchOption });
    const reader = createPktLineReader(response.body);
    const result = await readUploadPackResponse(reader, { isDeepen: depth !== null });
    const { objectCount } = await unpackPack(objects, result.packStream);

    return { objectCount, shallows: result.shallows, unshallows: result.unshallows };
}


function readLine(packet) {
    if (packet.type !== 'data') {
        throw new GitError('ProtocolError', `Unexpected ${ packet.type } in upload-pack response`, {
            data: { reason: 'unexpected-line' },
        });
    }

    const line = decodePktLineText(packet.payload);
    if (line.startsWith('ERR ')) {
        throw new GitError('ProtocolError', `Remote error: ${ line.slice(4) }`, {
            data: { reason: 'remote-error', message: line.slice(4) },
        });
    }
    return line;
}

function unexpectedLine(line) {
    return new GitError('ProtocolError', `Unexpected upload-pack line: ${ JSON.stringify(line.slice(0, 80)) }`, {
        data: { reason: 'unexpected-line' },
    });
}
