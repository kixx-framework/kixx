import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { unpackPack } from '../../../../../../plugins/studio/lib/git/pack/pack-reader.js';
import { createMemoryObjectStore } from '../../../../../../plugins/studio/lib/git/stores/memory-stores.js';
import { inflate } from '../../../../../../plugins/studio/lib/git/bytes/inflate.js';
import { toHex, encodeUtf8 } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';
import { makeScratchDirectory, runGit, readAllObjects, catFile } from '../../../helpers/git-fixtures.js';


const FILE_NAMES = [ 'alpha.txt', 'beta/bravo.txt', 'beta/gamma/charlie.txt' ];
const REVISIONS = 40;

function toText(bytes) {
    return Buffer.from(bytes).toString('utf8');
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function assertParseError(reason, caught) {
    assert(caught, `expected a ParseError (${ reason })`);
    assertEqual('GitError', caught.name);
    assertEqual('ParseError', caught.code);
    if (reason) {
        assertEqual(reason, caught.data.reason);
    }
}

// Seeded LCG so the fixture (and any failure) reproduces.
function createRandom(seed) {
    let state = seed;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0x100000000;
    };
}

async function* chunked(bytes, size) {
    for (let start = 0; start < bytes.length; start += size) {
        yield bytes.subarray(start, start + size);
    }
}

// Many similar revisions of a few files, so git produces long delta chains.
function buildFastImportStream() {
    const random = createRandom(42);
    const files = FILE_NAMES.map((_, fileIndex) => Array.from({ length: 150 }, (__, line) => `file ${ fileIndex } line ${ line } ${ Math.floor(random() * 1e6) }`));
    const parts = [];

    for (let revision = 1; revision <= REVISIONS; revision += 1) {
        const message = `Revision ${ revision }\n`;
        parts.push(`commit refs/heads/main\nmark :${ revision }\n`);
        parts.push(`committer Fixture <fixture@example.com> ${ 1700000000 + revision } +0000\n`);
        parts.push(`data ${ Buffer.byteLength(message) }\n${ message }`);
        if (revision > 1) {
            parts.push(`from :${ revision - 1 }\n`);
        }

        files.forEach((lines, fileIndex) => {
            for (let edit = 0; edit < 3; edit += 1) {
                lines[Math.floor(random() * lines.length)] = `edited r${ revision } ${ Math.floor(random() * 1e6) }`;
            }
            const content = `${ lines.join('\n') }\n`;
            parts.push(`M 100644 inline ${ FILE_NAMES[fileIndex] }\ndata ${ Buffer.byteLength(content) }\n${ content }`);
        });
        parts.push('\n');
    }

    return parts.join('');
}

// Walks pack entry headers (test-only) to count types and check fixtures.
function countEntryTypes(pack) {
    const counts = new Map();
    const objectCount = pack.readUInt32BE(8);
    let offset = 12;

    for (let index = 0; index < objectCount; index += 1) {
        let byte = pack[offset];
        offset += 1;
        const type = (byte >> 4) & 7;
        while (byte & 0x80) {
            byte = pack[offset];
            offset += 1;
        }
        if (type === 6) {
            do {
                byte = pack[offset];
                offset += 1;
            } while (byte & 0x80);
        } else if (type === 7) {
            offset += 20;
        }
        offset += inflate(new Uint8Array(pack.buffer, pack.byteOffset + offset)).bytesRead;
        counts.set(type, (counts.get(type) ?? 0) + 1);
    }

    return counts;
}

function encodeEntryHeader(type, size) {
    const bytes = [];
    let byte = (type << 4) | (size & 0x0f);
    let rest = Math.floor(size / 16);
    while (rest > 0) {
        bytes.push(byte | 0x80);
        byte = rest & 0x7f;
        rest = Math.floor(rest / 128);
    }
    bytes.push(byte);
    return Buffer.from(bytes);
}

// Builds a pack from raw entry byte arrays (header, extras, compressed data).
function buildPack(entries, options) {
    const { version = 2 } = options ?? {};
    const header = Buffer.alloc(12);
    header.write('PACK', 0, 'latin1');
    header.writeUInt32BE(version, 4);
    header.writeUInt32BE(entries.length, 8);

    const body = Buffer.concat([ header, ...entries ]);
    const trailer = createHash('sha1').update(body).digest();
    return new Uint8Array(Buffer.concat([ body, trailer ]));
}

function blobEntry(content, declaredSize) {
    const data = Buffer.from(content);
    return Buffer.concat([ encodeEntryHeader(3, declaredSize ?? data.length), zlib.deflateSync(data) ]);
}


describe('git/pack/pack-reader', ({ before, after, it, describe }) => {
    let scratch;
    let gitDir;
    let ofsPack;
    let refPack;
    let allObjects;

    before(async () => {
        scratch = await makeScratchDirectory('pack-reader-');
        gitDir = path.join(scratch, 'repo.git');
        await runGit([ 'init', '-q', '--bare', '-b', 'main', gitDir ]);
        await runGit([ '--git-dir', gitDir, 'fast-import', '--quiet' ], { input: buildFastImportStream() });

        // --no-reuse-object: fast-import stored the blobs whole, and reusing
        // them would yield a pack with no deltas at all.
        const packArgs = [ '--git-dir', gitDir, 'pack-objects', '--stdout', '--revs', '--no-reuse-object', '--depth=50', '--window=50' ];
        ofsPack = Buffer.from((await runGit([ ...packArgs, '--delta-base-offset' ], { input: 'main\n' })).stdout);
        refPack = Buffer.from((await runGit(packArgs, { input: 'main\n' })).stdout);

        allObjects = await readAllObjects(gitDir);
    }, { timeout: 20000 });

    after(async () => {
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    it('uses a fixture with OFS_DELTA entries and chains deeper than 1', async () => {
        const counts = countEntryTypes(ofsPack);
        assert((counts.get(6) ?? 0) > 10, 'expected OFS_DELTA entries');
        assertEqual(undefined, counts.get(7));
        assert((countEntryTypes(refPack).get(7) ?? 0) > 10, 'expected REF_DELTA entries');

        const packFile = path.join(scratch, 'fixture.pack');
        await fsp.writeFile(packFile, ofsPack);
        await runGit([ '--git-dir', gitDir, 'index-pack', packFile ]);
        const { stdout } = await runGit([ '--git-dir', gitDir, 'verify-pack', '-v', packFile.replace(/\.pack$/, '.idx') ]);
        const chainLengths = Array.from(toText(stdout).matchAll(/chain length = (\d+)/g), (match) => Number(match[1]));
        assert(Math.max(...chainLengths) > 1, 'expected a delta chain deeper than 1');
    }, { timeout: 10000 });

    describe('unpacks every object', ({ it }) => {
        async function assertUnpacksFully(pack, chunkSize) {
            const objects = createMemoryObjectStore();
            const result = await unpackPack(objects, chunked(new Uint8Array(pack), chunkSize));

            const { stdout } = await runGit([ '--git-dir', gitDir, 'rev-list', '--objects', '--all' ]);
            const oids = toText(stdout).trim().split('\n').map((line) => line.slice(0, 40));

            assertEqual(oids.length, result.objectCount);
            assertEqual(toHex(pack.subarray(pack.length - 20)), result.checksum);
            for (const oid of oids) {
                assert(await objects.has(oid), `missing ${ oid }`);
            }
            for (const { oid, type, data } of allObjects) {
                const stored = await objects.read(oid);
                assertEqual(type, stored.type, oid);
                assertEqual(toHex(data), toHex(stored.data), oid);
            }
        }

        function assertOfsPackUnpacksFully(chunkSize) {
            return assertUnpacksFully(ofsPack, chunkSize);
        }

        for (const chunkSize of [ 1, 7, 65536, Number.MAX_SAFE_INTEGER ]) {
            it(`from OFS_DELTA pack chunks of ${ chunkSize } bytes`, () => assertOfsPackUnpacksFully(chunkSize), { timeout: 20000 });
        }

        it('from a REF_DELTA pack', () => assertUnpacksFully(refPack, 4096), { timeout: 20000 });

        it('spot-checks objects against git cat-file', async () => {
            const objects = createMemoryObjectStore();
            await unpackPack(objects, chunked(new Uint8Array(ofsPack), 1000));

            for (const rev of [ 'main', 'main^{tree}', 'main:alpha.txt', 'main~20:beta/gamma/charlie.txt' ]) {
                const expected = await catFile(gitDir, rev);
                const stored = await objects.read(expected.oid);
                assertEqual(expected.type, stored.type);
                assertEqual(toHex(expected.data), toHex(stored.data));
            }
        }, { timeout: 10000 });
    });

    describe('handcrafted packs', ({ it }) => {
        it('unpacks an empty pack', async () => {
            const result = await unpackPack(createMemoryObjectStore(), chunked(buildPack([]), 3));
            assertEqual(0, result.objectCount);
        });

        it('rejects a REF_DELTA whose base is nowhere', async () => {
            const delta = Buffer.from([ 0x01, 0x01, 0x01, 0x78 ]);
            const entry = Buffer.concat([ encodeEntryHeader(7, delta.length), Buffer.alloc(20, 0xab), zlib.deflateSync(delta) ]);

            const caught = await catchAsyncError(() => unpackPack(createMemoryObjectStore(), chunked(buildPack([ entry ]), 64)));
            assertParseError('missing-delta-base', caught);
        });

        it('rejects an OFS_DELTA that points before the pack', async () => {
            const delta = Buffer.from([ 0x01, 0x01, 0x01, 0x78 ]);
            const entry = Buffer.concat([ encodeEntryHeader(6, delta.length), Buffer.from([ 0x50 ]), zlib.deflateSync(delta) ]);

            const caught = await catchAsyncError(() => unpackPack(createMemoryObjectStore(), chunked(buildPack([ entry ]), 64)));
            assertParseError('missing-delta-base', caught);
        });

        it('resolves a REF_DELTA against an earlier entry', async () => {
            const baseOid = createHash('sha1').update('blob 5\0hello').digest();
            // base size 5, result size 6: copy 5 bytes from offset 0, insert "!".
            const delta = Buffer.from([ 0x05, 0x06, 0x90, 0x05, 0x01, 0x21 ]);
            const entry = Buffer.concat([ encodeEntryHeader(7, delta.length), baseOid, zlib.deflateSync(delta) ]);
            const objects = createMemoryObjectStore();

            await unpackPack(objects, chunked(buildPack([ blobEntry('hello'), entry ]), 5));

            const oid = createHash('sha1').update('blob 6\0hello!').digest('hex');
            assertEqual('hello!', toText((await objects.read(oid)).data));
        });

        it('rejects a size mismatch', async () => {
            const caught = await catchAsyncError(() => unpackPack(createMemoryObjectStore(), chunked(buildPack([ blobEntry('hello', 4) ]), 64)));
            assertParseError('size-mismatch', caught);
        });

        it('rejects entry types 0 and 5', async () => {
            for (const type of [ 0, 5 ]) {
                const entry = Buffer.concat([ encodeEntryHeader(type, 1), zlib.deflateSync(Buffer.from('x')) ]);
                const caught = await catchAsyncError(() => unpackPack(createMemoryObjectStore(), chunked(buildPack([ entry ]), 64)));
                assertParseError('invalid-entry-type', caught);
            }
        });

        it('rejects a bad magic or version', async () => {
            const badMagic = buildPack([]);
            badMagic[0] = 0x51;
            assertParseError('bad-pack-header', await catchAsyncError(() => unpackPack(createMemoryObjectStore(), chunked(badMagic, 64))));

            const badVersion = buildPack([], { version: 3 });
            assertParseError('bad-pack-header', await catchAsyncError(() => unpackPack(createMemoryObjectStore(), chunked(badVersion, 64))));
        });

        it('accepts a stream of empty chunks around the data', async () => {
            async function* withEmptyChunks() {
                yield new Uint8Array(0);
                for await (const chunk of chunked(buildPack([ blobEntry('abc') ]), 4)) {
                    yield chunk;
                    yield new Uint8Array(0);
                }
            }

            assertEqual(1, (await unpackPack(createMemoryObjectStore(), withEmptyChunks())).objectCount);
        });
    });

    describe('corrupted real packs', ({ it }) => {
        it('rejects a flipped trailer byte', async () => {
            const pack = new Uint8Array(ofsPack);
            pack[pack.length - 1] ^= 0x01;

            assertParseError('pack-checksum', await catchAsyncError(() => unpackPack(createMemoryObjectStore(), chunked(pack, 4096))));
        });

        it('rejects flipped bytes inside entries with a ParseError', async () => {
            for (const fraction of [ 0.1, 0.33, 0.5, 0.77, 0.95 ]) {
                const pack = new Uint8Array(ofsPack);
                pack[Math.floor(12 + ((pack.length - 32) * fraction))] ^= 0x10;

                assertParseError(null, await catchAsyncError(() => unpackPack(createMemoryObjectStore(), chunked(pack, 4096))));
            }
        }, { timeout: 10000 });

        it('rejects a pack cut at several points as truncated', async () => {
            for (const length of [ 0, 5, 12, 13, 100, Math.floor(ofsPack.length / 2), ofsPack.length - 21, ofsPack.length - 20, ofsPack.length - 1 ]) {
                const pack = new Uint8Array(ofsPack.subarray(0, length));
                assertParseError('truncated', await catchAsyncError(() => unpackPack(createMemoryObjectStore(), chunked(pack, 4096))));
            }
        }, { timeout: 10000 });

        it('rejects bytes after the trailer', async () => {
            const pack = new Uint8Array(Buffer.concat([ ofsPack, encodeUtf8('x') ]));
            assertParseError('trailing-data', await catchAsyncError(() => unpackPack(createMemoryObjectStore(), chunked(pack, 4096))));

            async function* extraChunk() {
                yield new Uint8Array(ofsPack);
                yield new Uint8Array(0);
                yield new Uint8Array([ 1 ]);
            }
            assertParseError('trailing-data', await catchAsyncError(() => unpackPack(createMemoryObjectStore(), extraChunk())));
        }, { timeout: 10000 });
    });
});
