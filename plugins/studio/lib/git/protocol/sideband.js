/**
 * Side-band demultiplexing (`side-band-64k`).
 * @module git/protocol/sideband
 */

import { GitError } from '../errors.js';
import { decodePktLineText } from './pkt-line.js';


const CHANNEL_DATA = 1;
const CHANNEL_PROGRESS = 2;
const CHANNEL_ERROR = 3;


/**
 * Yields channel-1 payloads from side-band pkt-lines until a flush or the end
 * of the stream. Channel 2 (progress and remote messages, such as hook
 * output) is discarded unless `options.onProgress` is given. Consumes from
 * the given reader, so plain pkt-lines read before handing it over are not
 * seen here.
 * @param {import('./pkt-line.js').PktLineReader} reader
 * @param {Object} [options]
 * @param {function(Uint8Array): void} [options.onProgress] - Receives each
 *   channel-2 payload as sent; one message may span several payloads
 * @returns {AsyncGenerator<Uint8Array>} Channel-1 bytes in order
 * @throws {GitError} `ProtocolError` with `reason: 'remote-error'` (and
 *   `data.message`) for channel 3, or `reason: 'bad-sideband'` for an empty
 *   packet or an unknown channel; any pkt-line reader error
 */
export async function* demultiplexSideBand(reader, options) {
    const { onProgress } = options ?? {};

    for (;;) {
        const packet = await reader.read();
        if (packet.type !== 'data') {
            return;
        }

        const { payload } = packet;
        const channel = payload.length > 0 ? payload[0] : null;

        if (channel === CHANNEL_DATA) {
            yield payload.subarray(1);
        } else if (channel === CHANNEL_ERROR) {
            const message = decodePktLineText(payload.subarray(1));
            throw new GitError('ProtocolError', `Remote error: ${ message }`, {
                data: { reason: 'remote-error', message },
            });
        } else if (channel === CHANNEL_PROGRESS) {
            onProgress?.(payload.subarray(1));
        } else {
            throw new GitError('ProtocolError', `Unexpected side-band channel: ${ channel }`, {
                data: { reason: 'bad-sideband', channel },
            });
        }
    }
}
