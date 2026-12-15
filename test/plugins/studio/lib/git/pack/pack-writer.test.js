import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { writePack } from '../../../../../../plugins/studio/lib/git/pack/pack-writer.js';
import { unpackPack } from '../../../../../../plugins/studio/lib/git/pack/pack-reader.js';
import { writeCommit } from '../../../../../../plugins/studio/lib/git/object/commit-builder.js';
import { serializeTree } from '../../../../../../plugins/studio/lib/git/object/tree.js';
import { createMemoryObjectStore } from '../../../../../../plugins/studio/lib/git/stores/memory-stores.js';
import { encodeUtf8, toHex } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';
import { makeScratchDirectory, runGit } from '../../../helpers/git-fixtures.js';


const IDENTITY = { name: 'Pack Writer', email: 'pack@example.com', timestamp: 1700000000, timezone: '+0000' };

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

// Seeded LCG so the fixture (and any failure) reproduces.
function createRandom(seed) {
    let state = seed;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state >>> 24;
    };
}

// A self-contained object graph covering every type and entry sizes whose
// varint headers need one, two, three and four bytes.
async function buildObjectGraph(objects) {
    const random = createRandom(7);
    const sizes = [ 0, 1, 15, 16, 2047, 2048, 70000, 300000 ];
    const entries = [];

    for (const size of sizes) {
        const data = Uint8Array.from({ length: size }, () => random());
        entries.push({ mode: '100644', name: `blob-${ size }`, oid: await objects.write('blob', data) });
    }

    const subtree = await objects.write('tree', serializeTree([ entries[1] ]));
    entries.push({ mode: '40000', name: 'dir', oid: subtree });
    const tree = await objects.write('tree', serializeTree(entries));

    const commit = await writeCommit(objects, { tree, parents: [], author: IDENTITY, message: 'Root' });

    const tagText = `object ${ commit }\ntype commit\ntag v1\ntagger Pack Writer <pack@example.com> 1700000000 +0000\n\nRelease\n`;
    const tag = await objects.write('tag', encodeUtf8(tagText));

    return [ ...entries.slice(0, -1).map((entry) => entry.oid), subtree, tree, commit, tag ];
}

async function indexPackStrict(gitDir, scratch, pack, name) {
    const packPath = path.join(scratch, `${ name }.pack`);
    await fsp.writeFile(packPath, pack);
    await runGit([ '--git-dir', gitDir, 'index-pack', '--strict', '-o', path.join(scratch, `${ name }.idx`), packPath ]);

    const { stdout } = await runGit([ '--git-dir', gitDir, 'verify-pack', '-v', path.join(scratch, `${ name }.idx`) ]);
    return new TextDecoder().decode(stdout);
}

async function* singleChunk(bytes) {
    yield bytes;
}

async function assertRoundTrip(objects, oids, pack) {
    const target = createMemoryObjectStore();
    const { objectCount } = await unpackPack(target, singleChunk(pack));

    assertEqual(oids.length, objectCount);
    for (const oid of oids) {
        const expected = await objects.read(oid);
        const actual = await target.read(oid);
        assert(actual, `missing ${ oid }`);
        assertEqual(expected.type, actual.type);
        assertEqual(toHex(expected.data), toHex(actual.data));
    }
}


describe('git/pack/pack-writer', ({ before, after, it }) => {
    let scratch;
    let gitDir;
    let objects;
    let oids;

    before(async () => {
        scratch = await makeScratchDirectory('pack-writer-');
        gitDir = path.join(scratch, 'repo.git');
        await runGit([ 'init', '-q', '--bare', '-b', 'main', gitDir ]);

        objects = createMemoryObjectStore();
        oids = await buildObjectGraph(objects);
    }, { timeout: 10000 });

    after(async () => {
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    it('writes an empty pack that git accepts and our reader unpacks', async () => {
        const pack = await writePack(objects, []);

        await indexPackStrict(gitDir, scratch, pack, 'empty');
        await assertRoundTrip(objects, [], pack);
    }, { timeout: 10000 });

    it('writes a one-object pack that git accepts and our reader unpacks', async () => {
        const blobOid = oids[2];
        const pack = await writePack(objects, [ blobOid ]);

        const listing = await indexPackStrict(gitDir, scratch, pack, 'one');
        assert(listing.includes(`${ blobOid } blob`), listing);
        await assertRoundTrip(objects, [ blobOid ], pack);
    }, { timeout: 10000 });

    it('writes every object type without deltas, accepted by index-pack --strict', async () => {
        const pack = await writePack(objects, oids);

        const listing = await indexPackStrict(gitDir, scratch, pack, 'many');
        for (const type of [ 'blob', 'tree', 'commit', 'tag' ]) {
            assert(new RegExp(`^[0-9a-f]{40} ${ type } `, 'm').test(listing), `no ${ type } in ${ listing }`);
        }
        assertEqual(false, /chain length/.test(listing), 'expected no deltas');
        await assertRoundTrip(objects, oids, pack);
    }, { timeout: 10000 });

    it('throws NotFound for a missing object', async () => {
        const missing = '0123456789012345678901234567890123456789';
        const caught = await catchAsyncError(() => writePack(objects, [ oids[0], missing ]));

        assert(caught, 'expected an error');
        assertEqual('GitError', caught.name);
        assertEqual('NotFound', caught.code);
        assertEqual(missing, caught.data.oid);
    });
});
