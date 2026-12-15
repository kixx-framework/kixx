import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import {
    MAX_PKT_PAYLOAD,
    FLUSH_PKT,
    encodePktLine,
    decodePktLineText,
    createPktLineReader,
} from '../../../../../../plugins/studio/lib/git/protocol/pkt-line.js';
import { concatBytes, decodeUtf8, encodeUtf8, toHex } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';


function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function* chunked(bytes, size) {
    for (let start = 0; start < bytes.length; start += size) {
        yield bytes.slice(start, start + size);
    }
}

function toReadableStream(bytes, size) {
    let start = 0;
    return new ReadableStream({
        pull(controller) {
            if (start >= bytes.length) {
                controller.close();
                return;
            }
            controller.enqueue(bytes.slice(start, start + size));
            start += size;
        },
    });
}

async function readAll(reader) {
    const packets = [];
    for (;;) {
        const packet = await reader.read();
        if (packet.type === 'end') {
            return packets;
        }
        packets.push(packet.type === 'flush' ? 'flush' : toHex(packet.payload));
    }
}

const LARGE_PAYLOAD = new Uint8Array(MAX_PKT_PAYLOAD).map((_, index) => index % 251);

const FIXTURE = concatBytes([
    encodePktLine('# service=git-upload-pack\n'),
    FLUSH_PKT,
    encodePktLine(''),
    encodePktLine(new Uint8Array([ 1, 0, 255 ])),
    encodePktLine(LARGE_PAYLOAD),
    FLUSH_PKT,
    encodePktLine('done\n'),
]);

const EXPECTED_PACKETS = [
    toHex(encodeUtf8('# service=git-upload-pack\n')),
    'flush',
    '',
    '0100ff',
    toHex(LARGE_PAYLOAD),
    'flush',
    toHex(encodeUtf8('done\n')),
];


describe('git/protocol/pkt-line', ({ describe }) => {
    describe('encodePktLine', ({ it }) => {
        it('prefixes the length including the 4-byte prefix', () => {
            assertEqual('0006a\n', decodeUtf8(encodePktLine('a\n')));
            assertEqual('0004', decodeUtf8(encodePktLine('')));
            assertEqual('0000', decodeUtf8(FLUSH_PKT));
            assertEqual('fff0', decodeUtf8(encodePktLine(LARGE_PAYLOAD).subarray(0, 4)));
        });

        it('rejects a payload over the maximum', () => {
            const caught = catchError(() => encodePktLine(new Uint8Array(MAX_PKT_PAYLOAD + 1)));

            assertEqual('GitError', caught.name);
            assertEqual('InvalidArgument', caught.code);
        });
    });

    describe('decodePktLineText', ({ it }) => {
        it('strips exactly one trailing newline', () => {
            assertEqual('abc', decodePktLineText(encodeUtf8('abc\n')));
            assertEqual('abc\n', decodePktLineText(encodeUtf8('abc\n\n')));
            assertEqual('abc', decodePktLineText(encodeUtf8('abc')));
        });
    });

    describe('createPktLineReader', ({ it }) => {
        for (const size of [ 1, 3, FIXTURE.length ]) {
            it(`returns identical packets from ${ size }-byte chunks`, async () => {
                const packets = await readAll(createPktLineReader(chunked(FIXTURE, size)));
                assertEqual(EXPECTED_PACKETS.join(','), packets.join(','));
            }, { timeout: 5000 });
        }

        it('reads from a ReadableStream', async () => {
            const packets = await readAll(createPktLineReader(toReadableStream(FIXTURE, 5)));
            assertEqual(EXPECTED_PACKETS.join(','), packets.join(','));
        }, { timeout: 5000 });

        it('returns end for an empty stream', async () => {
            const reader = createPktLineReader(chunked(new Uint8Array(0), 1));
            assertEqual('end', (await reader.read()).type);
        });

        it('returns payloads that do not alias source chunks', async () => {
            const chunk = encodePktLine('abc');
            const reader = createPktLineReader(chunked(chunk, chunk.length));
            const { payload } = await reader.read();

            chunk.fill(0);
            assertEqual('abc', decodeUtf8(payload));
        });

        it('rejects malformed length prefixes', async () => {
            for (const prefix of [ '00zz', '0001', '0002', '0003', 'fff1', 'ffff', '-001' ]) {
                const reader = createPktLineReader(chunked(encodeUtf8(`${ prefix }abcdefgh`), 2));
                const caught = await catchAsyncError(() => reader.read());

                assert(caught, `expected an error for ${ prefix }`);
                assertEqual('ProtocolError', caught.code);
                assertEqual('bad-pkt-length', caught.data.reason);
            }
        });

        it('rejects a stream that ends mid-packet or mid-prefix', async () => {
            for (const text of [ '0008ab', '00' ]) {
                const reader = createPktLineReader(chunked(encodeUtf8(text), 1));
                const caught = await catchAsyncError(() => reader.read());

                assertEqual('ProtocolError', caught.code);
                assertEqual('truncated-pkt', caught.data.reason);
            }
        });
    });
});
