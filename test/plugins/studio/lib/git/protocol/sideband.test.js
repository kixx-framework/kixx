import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';
import { demultiplexSideBand } from '../../../../../../plugins/studio/lib/git/protocol/sideband.js';
import { FLUSH_PKT, encodePktLine, createPktLineReader, decodePktLineText } from '../../../../../../plugins/studio/lib/git/protocol/pkt-line.js';
import { concatBytes, decodeUtf8, encodeUtf8 } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';


async function* chunked(bytes, size) {
    for (let start = 0; start < bytes.length; start += size) {
        yield bytes.slice(start, start + size);
    }
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function sideBand(channel, text) {
    return encodePktLine(concatBytes([ new Uint8Array([ channel ]), encodeUtf8(text) ]));
}

async function collect(generator) {
    const parts = [];
    for await (const bytes of generator) {
        parts.push(decodeUtf8(bytes));
    }
    return parts;
}


describe('git/protocol/sideband', ({ it }) => {
    it('yields channel-1 bytes in order after leading plain pkt-lines', async () => {
        const stream = concatBytes([
            encodePktLine('NAK\n'),
            sideBand(1, 'PACK'),
            sideBand(2, 'Counting objects\r'),
            sideBand(1, 'data'),
            FLUSH_PKT,
            encodePktLine('after\n'),
        ]);
        const reader = createPktLineReader(chunked(stream, 3));

        assertEqual('NAK', decodePktLineText((await reader.read()).payload));
        assertEqual('PACK,data', (await collect(demultiplexSideBand(reader))).join(','));

        // Stops at the flush and leaves the rest for the caller.
        assertEqual('after', decodePktLineText((await reader.read()).payload));
    });

    it('passes channel-2 payloads to onProgress when given', async () => {
        const stream = concatBytes([ sideBand(2, 'remote: '), sideBand(1, 'x'), sideBand(2, 'denied\n') ]);
        const progress = [];
        const reader = createPktLineReader(chunked(stream, 3));

        const data = await collect(demultiplexSideBand(reader, { onProgress: (bytes) => progress.push(decodeUtf8(bytes)) }));

        assertEqual('x', data.join(','));
        assertEqual('remote: denied\n', progress.join(''));
    });

    it('stops at the end of the stream', async () => {
        const reader = createPktLineReader(chunked(sideBand(1, 'x'), 2));
        assertEqual('x', (await collect(demultiplexSideBand(reader))).join(','));
    });

    it('throws ProtocolError with the server text for channel 3', async () => {
        const stream = concatBytes([ sideBand(1, 'ok'), sideBand(3, 'disk full\n') ]);
        const reader = createPktLineReader(chunked(stream, 4));

        const caught = await catchAsyncError(() => collect(demultiplexSideBand(reader)));

        assertEqual('GitError', caught.name);
        assertEqual('ProtocolError', caught.code);
        assertEqual('remote-error', caught.data.reason);
        assertEqual('disk full', caught.data.message);
        assertMatches('disk full', caught.message);
    });

    it('throws ProtocolError for an unknown channel or empty packet', async () => {
        for (const packet of [ sideBand(4, 'x'), encodePktLine('') ]) {
            const reader = createPktLineReader(chunked(packet, 64));
            const caught = await catchAsyncError(() => collect(demultiplexSideBand(reader)));

            assertEqual('ProtocolError', caught.code);
            assertEqual('bad-sideband', caught.data.reason);
        }
    });
});
