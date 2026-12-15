import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import {
    writeUploadPackRequest,
    readUploadPackResponse,
    selectUploadPackCapabilities,
} from '../../../../../../plugins/studio/lib/git/protocol/upload-pack.js';
import { FLUSH_PKT, encodePktLine, createPktLineReader } from '../../../../../../plugins/studio/lib/git/protocol/pkt-line.js';
import { concatBytes, decodeUtf8, encodeUtf8 } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';


const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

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

function readerFor(parts) {
    return createPktLineReader(chunked(concatBytes(parts.map((part) => (typeof part === 'string' ? encodePktLine(part) : part))), 5));
}

function sideBand(channel, bytes) {
    return encodePktLine(concatBytes([ new Uint8Array([ channel ]), bytes ]));
}


describe('git/protocol/upload-pack', ({ describe }) => {
    describe('writeUploadPackRequest', ({ it }) => {
        it('writes wants, shallows, deepen, flush, haves and done', () => {
            const body = writeUploadPackRequest({
                wants: [ A, B ],
                haves: [ C ],
                shallows: [ C ],
                depth: 1,
                capabilities: [ 'side-band-64k', 'ofs-delta' ],
            });

            const expected = [
                `004awant ${ A } side-band-64k ofs-delta\n`,
                `0032want ${ B }\n`,
                `0035shallow ${ C }\n`,
                '000ddeepen 1\n',
                '0000',
                `0032have ${ C }\n`,
                '0009done\n',
            ].join('');
            assertEqual(expected, decodeUtf8(body));
        });

        it('omits deepen, shallows and haves when not given', () => {
            const body = decodeUtf8(writeUploadPackRequest({ wants: [ A ] }));
            assertEqual(`0032want ${ A }\n00000009done\n`, body);
        });
    });

    describe('readUploadPackResponse', ({ it }) => {
        it('reads shallow-info, NAK and the side-band pack', async () => {
            const reader = readerFor([
                `shallow ${ A }\n`,
                `unshallow ${ B }\n`,
                FLUSH_PKT,
                'NAK\n',
                sideBand(2, encodeUtf8('progress')),
                sideBand(1, encodeUtf8('PACK')),
                sideBand(1, encodeUtf8('rest')),
                FLUSH_PKT,
            ]);

            const result = await readUploadPackResponse(reader, { isDeepen: true });
            const chunks = [];
            for await (const chunk of result.packStream) {
                chunks.push(decodeUtf8(chunk));
            }

            assertEqual(A, result.shallows.join(','));
            assertEqual(B, result.unshallows.join(','));
            assertEqual('PACKrest', chunks.join(''));
        });

        it('accepts a single ACK without shallow-info', async () => {
            const result = await readUploadPackResponse(readerFor([ `ACK ${ A }\n`, sideBand(1, encodeUtf8('x')) ]));
            assertEqual(0, result.shallows.length);
        });

        it('rejects ERR, unexpected lines and a missing ACK/NAK', async () => {
            const cases = [
                [ [ 'ERR upload-pack: not our ref\n' ], {}, 'remote-error' ],
                [ [ `ACK ${ A } continue\n` ], {}, 'unexpected-line' ],
                [ [ 'hello\n' ], {}, 'unexpected-line' ],
                [ [ FLUSH_PKT ], {}, 'unexpected-line' ],
                [ [], {}, 'unexpected-line' ],
                [ [ `bogus ${ A }\n`, FLUSH_PKT, 'NAK\n' ], { isDeepen: true }, 'unexpected-line' ],
                [ [ 'ERR denied\n' ], { isDeepen: true }, 'remote-error' ],
            ];

            for (const [ parts, options, reason ] of cases) {
                const caught = await catchAsyncError(() => readUploadPackResponse(readerFor(parts), options));
                assert(caught, `expected ${ reason }`);
                assertEqual('ProtocolError', caught.code);
                assertEqual(reason, caught.data.reason);
            }
        });
    });

    describe('selectUploadPackCapabilities', ({ it }) => {
        it('requests only implemented, advertised capabilities', () => {
            const advertised = new Map([
                [ 'multi_ack', true ], [ 'thin-pack', true ], [ 'side-band-64k', true ], [ 'ofs-delta', true ],
                [ 'shallow', true ], [ 'no-progress', true ], [ 'include-tag', true ], [ 'agent', 'git/2.54' ],
            ]);

            assertEqual(
                'side-band-64k shallow ofs-delta no-progress agent=lean-git-core',
                selectUploadPackCapabilities(advertised).join(' '),
            );
        });

        it('accepts an advertisement without ofs-delta and does not request it', () => {
            const advertised = new Map([ [ 'side-band-64k', true ], [ 'shallow', true ], [ 'agent', 'git/2.54' ] ]);

            assertEqual('side-band-64k shallow agent=lean-git-core', selectUploadPackCapabilities(advertised).join(' '));
        });

        it('throws Unsupported when a required capability is missing', async () => {
            for (const missing of [ 'side-band-64k', 'shallow' ]) {
                const advertised = new Map([ [ 'side-band-64k', true ], [ 'ofs-delta', true ], [ 'shallow', true ] ]);
                advertised.delete(missing);

                const caught = await catchAsyncError(() => selectUploadPackCapabilities(advertised));
                assertEqual('Unsupported', caught.code);
                assertEqual('missing-capability', caught.data.reason);
            }
        });
    });
});
