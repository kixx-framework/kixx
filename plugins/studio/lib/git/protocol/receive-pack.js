/**
 * receive-pack (push) request writing and report-status parsing.
 * @module git/protocol/receive-pack
 */

import { GitError } from '../errors.js';
import { concatBytes, decodeUtf8 } from '../bytes/bytes.js';
import { FLUSH_PKT, createPktLineReader, decodePktLineText, encodePktLine } from './pkt-line.js';
import { demultiplexSideBand } from './sideband.js';


const AGENT = 'lean-git-core';
const REQUIRED_CAPABILITIES = [ 'report-status', 'side-band-64k' ];
const OPTIONAL_CAPABILITIES = [ 'quiet' ];


/**
 * @typedef {Object} ReportStatus
 * @property {string} unpackStatus - `'ok'`, or the server's unpack error text
 * @property {Map<string, { isOk: boolean, reason: (string|null) }>} refStatuses -
 *   Per-ref result; `reason` is the `ng` text, or `null` for `ok`
 * @property {string} remoteMessage - Side-band channel-2 text (for example
 *   hook output), trimmed; empty when none was sent
 */

/**
 * Selects the receive-pack capabilities to request from an advertisement:
 * the required ones, `quiet` when advertised, and our agent.
 * @param {Map<string, (string|true)>} advertised
 * @returns {string[]}
 * @throws {GitError} `Unsupported` (`reason: 'missing-capability'`) when
 *   `report-status` or `side-band-64k` is not advertised
 */
export function selectReceivePackCapabilities(advertised) {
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
 * Builds a receive-pack request that updates one ref: the command line with
 * capabilities after a NUL, a flush, then the pack.
 * @param {Object} options
 * @param {string} options.oldOid - The value the server must currently hold
 * @param {string} options.newOid
 * @param {string} options.ref - Full ref name, such as `refs/heads/main`
 * @param {string[]} options.capabilities
 * @param {Uint8Array} options.pack
 * @returns {Uint8Array}
 */
export function writeReceivePackRequest(options) {
    const {
        oldOid,
        newOid,
        ref,
        capabilities,
        pack,
    } = options ?? {};

    // No trailing newline: git's send-pack omits it, and the capability list
    // is the last field on the line.
    const command = encodePktLine(`${ oldOid } ${ newOid } ${ ref }\0${ capabilities.join(' ') }`);
    return concatBytes([ command, FLUSH_PKT, pack ]);
}

/**
 * Reads a `report-status` response sent inside side-band channel 1: the
 * nested pkt-lines `unpack ok|<error>`, then one `ok <ref>` or
 * `ng <ref> <reason>` per ref, then a flush. Reads the response to its end
 * so trailing remote messages are collected too.
 * @param {import('./pkt-line.js').PktLineReader} reader - Positioned at the
 *   start of the response
 * @returns {Promise<ReportStatus>}
 * @throws {GitError} `ProtocolError` with `reason: 'bad-report-status'` for a
 *   malformed or incomplete report, or `reason: 'remote-error'` for a
 *   side-band channel-3 message; any pkt-line reader error
 */
export async function readReportStatus(reader) {
    const messageParts = [];
    const statusReader = createPktLineReader(demultiplexSideBand(reader, {
        onProgress(bytes) {
            messageParts.push(bytes);
        },
    }));

    const unpackLine = await readStatusLine(statusReader);
    if (unpackLine === null || !unpackLine.startsWith('unpack ')) {
        throw badReport(`Expected an unpack status, got ${ JSON.stringify(unpackLine) }`);
    }
    const unpackStatus = unpackLine.slice('unpack '.length);

    const refStatuses = new Map();
    for (;;) {
        const line = await readStatusLine(statusReader);
        if (line === null) {
            break;
        }

        const okMatch = /^ok (\S+)$/.exec(line);
        const ngMatch = /^ng (\S+) (.*)$/.exec(line);
        if (okMatch) {
            refStatuses.set(okMatch[1], { isOk: true, reason: null });
        } else if (ngMatch) {
            refStatuses.set(ngMatch[1], { isOk: false, reason: ngMatch[2] });
        } else {
            throw badReport(`Unexpected report-status line: ${ JSON.stringify(line.slice(0, 80)) }`);
        }
    }

    // Drain the rest so channel-2 text sent after the report (for example
    // post-receive hook output) is kept, and the body is fully consumed.
    let packet = await statusReader.read();
    while (packet.type !== 'end') {
        packet = await statusReader.read();
    }

    const remoteMessage = decodeUtf8(concatBytes(messageParts)).trim();
    return { unpackStatus, refStatuses, remoteMessage };
}


// Returns the text of the next data line, or null at the report's flush.
async function readStatusLine(statusReader) {
    const packet = await statusReader.read();

    if (packet.type === 'flush') {
        return null;
    }
    if (packet.type === 'end') {
        throw badReport('report-status ended without a flush');
    }
    return decodePktLineText(packet.payload);
}

function badReport(message) {
    return new GitError('ProtocolError', message, { data: { reason: 'bad-report-status' } });
}
