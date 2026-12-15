import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';
import {
    readReportStatus,
    selectReceivePackCapabilities,
    writeReceivePackRequest,
} from '../../../../../../plugins/studio/lib/git/protocol/receive-pack.js';
import { FLUSH_PKT, createPktLineReader, encodePktLine } from '../../../../../../plugins/studio/lib/git/protocol/pkt-line.js';
import { concatBytes, decodeUtf8, encodeUtf8 } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';


const REF = 'refs/heads/main';
const OLD_OID = 'a'.repeat(40);
const NEW_OID = 'b'.repeat(40);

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

function sideBand(channel, bytes) {
    const payload = typeof bytes === 'string' ? encodeUtf8(bytes) : bytes;
    return encodePktLine(concatBytes([ new Uint8Array([ channel ]), payload ]));
}

// Wraps report-status pkt-lines in side-band channel 1, the way receive-pack
// sends them, then ends with the outer flush.
function makeResponse(statusLines, options) {
    const { before = [], after = [] } = options ?? {};
    const report = concatBytes([ ...statusLines.map((line) => encodePktLine(`${ line }\n`)), FLUSH_PKT ]);

    return concatBytes([ ...before, sideBand(1, report), ...after, FLUSH_PKT ]);
}

async function readResponse(bytes, chunkSize) {
    return await readReportStatus(createPktLineReader(chunked(bytes, chunkSize ?? bytes.length)));
}


describe('git/protocol/receive-pack', ({ it, describe }) => {
    describe('readReportStatus', ({ it }) => {
        it('parses unpack ok and ok <ref>, across any chunking', async () => {
            const bytes = makeResponse([ 'unpack ok', `ok ${ REF }` ]);

            for (const size of [ 1, 3, bytes.length ]) {
                const report = await readResponse(bytes, size);

                assertEqual('ok', report.unpackStatus);
                assertEqual(1, report.refStatuses.size);
                assertEqual(true, report.refStatuses.get(REF).isOk);
                assertEqual(null, report.refStatuses.get(REF).reason);
                assertEqual('', report.remoteMessage);
            }
        });

        it('parses ng <ref> fetch first', async () => {
            const report = await readResponse(makeResponse([ 'unpack ok', `ng ${ REF } fetch first` ]));

            assertEqual('ok', report.unpackStatus);
            assertEqual(false, report.refStatuses.get(REF).isOk);
            assertEqual('fetch first', report.refStatuses.get(REF).reason);
        });

        it('reports an unpack error', async () => {
            const report = await readResponse(makeResponse([ 'unpack index-pack abnormal exit', `ng ${ REF } unpacker error` ]));

            assertEqual('index-pack abnormal exit', report.unpackStatus);
            assertEqual('unpacker error', report.refStatuses.get(REF).reason);
        });

        it('collects channel-2 messages before and after the report', async () => {
            const bytes = makeResponse([ 'unpack ok', `ng ${ REF } pre-receive hook declined` ], {
                before: [ sideBand(2, 'denied by '), sideBand(2, 'policy\n') ],
                after: [ sideBand(2, 'bye\n') ],
            });
            const report = await readResponse(bytes, 5);

            assertEqual('denied by policy\nbye', report.remoteMessage);
            assertEqual('pre-receive hook declined', report.refStatuses.get(REF).reason);
        });

        it('throws ProtocolError with the server text for channel 3', async () => {
            const bytes = concatBytes([ sideBand(3, 'fatal: disk full\n'), FLUSH_PKT ]);
            const caught = await catchAsyncError(() => readResponse(bytes));

            assert(caught, 'expected an error');
            assertEqual('GitError', caught.name);
            assertEqual('ProtocolError', caught.code);
            assertEqual('remote-error', caught.data.reason);
            assertMatches('disk full', caught.message);
        });

        it('throws ProtocolError for a malformed or incomplete report', async () => {
            const cases = [
                makeResponse([ `ok ${ REF }` ]),
                makeResponse([ 'unpack ok', 'what is this' ]),
                concatBytes([ sideBand(1, encodePktLine('unpack ok\n')), FLUSH_PKT ]),
            ];

            for (const bytes of cases) {
                const caught = await catchAsyncError(() => readResponse(bytes));

                assert(caught, 'expected an error');
                assertEqual('ProtocolError', caught.code);
                assertEqual('bad-report-status', caught.data.reason);
            }
        });
    });

    it('writes the command with capabilities after a NUL, a flush, then the pack', () => {
        const pack = encodeUtf8('PACKDATA');
        const body = writeReceivePackRequest({
            oldOid: OLD_OID,
            newOid: NEW_OID,
            ref: REF,
            capabilities: [ 'report-status', 'side-band-64k' ],
            pack,
        });

        const command = `${ OLD_OID } ${ NEW_OID } ${ REF }\0report-status side-band-64k`;
        const expected = `${ (command.length + 4).toString(16).padStart(4, '0') }${ command }0000PACKDATA`;
        assertEqual(expected, decodeUtf8(body));
    });

    it('selects required and advertised optional capabilities', () => {
        const advertised = new Map([ [ 'report-status', true ], [ 'side-band-64k', true ], [ 'quiet', true ], [ 'agent', 'git/2.54' ], [ 'atomic', true ] ]);
        assertEqual('report-status side-band-64k quiet agent=lean-git-core', selectReceivePackCapabilities(advertised).join(' '));

        const minimal = new Map([ [ 'report-status', true ], [ 'side-band-64k', true ] ]);
        assertEqual('report-status side-band-64k', selectReceivePackCapabilities(minimal).join(' '));
    });

    it('throws Unsupported when report-status or side-band-64k is missing', () => {
        for (const missing of [ 'report-status', 'side-band-64k' ]) {
            const advertised = new Map([ [ 'report-status', true ], [ 'side-band-64k', true ] ]);
            advertised.delete(missing);

            let caught = null;
            try {
                selectReceivePackCapabilities(advertised);
            } catch (error) {
                caught = error;
            }

            assert(caught, 'expected an error');
            assertEqual('Unsupported', caught.code);
            assertEqual('missing-capability', caught.data.reason);
            assertEqual(missing, caught.data.capability);
        }
    });
});
