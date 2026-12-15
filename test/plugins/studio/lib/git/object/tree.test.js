import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import {
    MODES,
    isTreeMode,
    isGitlinkMode,
    parseTree,
    serializeTree,
    compareTreeEntries,
} from '../../../../../../plugins/studio/lib/git/object/tree.js';
import { hashObject } from '../../../../../../plugins/studio/lib/git/object/object.js';
import { concatBytes, encodeUtf8, fromHex, toHex } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';
import { makeScratchDirectory, runGit, readAllObjects, fsckStrict } from '../../../helpers/git-fixtures.js';


const BLOB_OID = 'ce013625030ba8dba906f756967f9e9ca394464a';

function toText(bytes) {
    return Buffer.from(bytes).toString('utf8');
}

async function gitWriteBlob(gitDir, content) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'hash-object', '-w', '--stdin' ], { input: content });
    return toText(stdout).trim();
}

function rawEntry(mode, nameBytes, oid) {
    return concatBytes([ encodeUtf8(`${ mode } `), nameBytes, new Uint8Array([ 0 ]), fromHex(oid) ]);
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function assertGitError(code, reason, fn) {
    const caught = catchError(fn);
    assert(caught, `expected a ${ code } error`);
    assertEqual('GitError', caught.name);
    assertEqual(code, caught.code);
    if (reason) {
        assertEqual(reason, caught.data.reason);
    }
}


describe('git/object/tree', ({ before, after, it, describe }) => {
    let scratch;

    before(async () => {
        scratch = await makeScratchDirectory('tree-');
    });

    after(async () => {
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    it('exposes mode helpers', () => {
        assertEqual('40000', MODES.TREE);
        assert(isTreeMode('40000'));
        assertEqual(false, isTreeMode('160000'));
        assert(isGitlinkMode('160000'));
        assertEqual(false, isGitlinkMode('100644'));
    });

    describe('sort order against git mktree', ({ it }) => {
        it('produces the same oid and passes fsck --strict', async () => {
            const gitDir = path.join(scratch, 'mktree.git');
            await runGit([ 'init', '-q', '--bare', '-b', 'main', gitDir ]);

            const blobOid = await gitWriteBlob(gitDir, 'x\n');
            const subtreeOid = toText((await runGit(
                [ '--git-dir', gitDir, 'mktree' ],
                { input: `100644 blob ${ blobOid }\tinner.txt\n` },
            )).stdout).trim();

            // `foo` (directory) sorts as `foo/`, after `foo-bar` and
            // `foo.txt` but before `foo0`. U+FF5A sorts before the astral
            // name in UTF-8 bytes but after it in UTF-16 code units.
            const entries = [
                { mode: '40000', name: 'foo', oid: subtreeOid },
                { mode: '100644', name: 'foo.txt', oid: blobOid },
                { mode: '100644', name: 'foo-bar', oid: blobOid },
                { mode: '100644', name: 'foo0', oid: blobOid },
                { mode: '100644', name: 'ñame', oid: blobOid },
                { mode: '100644', name: '\u{1F600}.txt', oid: blobOid },
                { mode: '100644', name: 'ｚ', oid: blobOid },
            ];

            const mktreeInput = entries
                .map(({ mode, name, oid }) => `${ mode === '40000' ? '040000 tree' : `${ mode } blob` } ${ oid }\t${ name }\n`)
                .join('');
            const expectedOid = toText((await runGit([ '--git-dir', gitDir, 'mktree' ], { input: mktreeInput })).stdout).trim();

            const bytes = serializeTree(entries);
            assertEqual(expectedOid, await hashObject('tree', bytes));

            const names = parseTree(bytes).map((entry) => entry.name);
            assertEqual([ 'foo-bar', 'foo.txt', 'foo', 'foo0', 'ñame', 'ｚ', '\u{1F600}.txt' ].join(','), names.join(','));

            const writtenOid = toText((await runGit(
                [ '--git-dir', gitDir, 'hash-object', '-w', '-t', 'tree', '--stdin' ],
                { input: bytes },
            )).stdout).trim();
            assertEqual(expectedOid, writtenOid);
            await fsckStrict(gitDir);
        });
    });

    describe('round trip of real-git trees', ({ before, it }) => {
        let trees;

        before(async () => {
            const workDir = path.join(scratch, 'modes');
            await runGit([ 'init', '-q', '-b', 'main', workDir ]);
            await fsp.mkdir(path.join(workDir, 'dir', 'deeper'), { recursive: true });
            await fsp.writeFile(path.join(workDir, 'a.txt'), 'a\n');
            await fsp.writeFile(path.join(workDir, 'dir', 'b.txt'), 'b\n');
            await fsp.writeFile(path.join(workDir, 'dir', 'deeper', 'c.txt'), 'c\n');
            await fsp.writeFile(path.join(workDir, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
            await fsp.symlink('a.txt', path.join(workDir, 'link'));
            await runGit([ 'add', '-A' ], { cwd: workDir });
            await runGit([ 'update-index', '--add', '--cacheinfo', `160000,${ BLOB_OID },sub` ], { cwd: workDir });
            await runGit([ 'commit', '-q', '-m', 'Modes' ], { cwd: workDir });

            const objects = await readAllObjects(path.join(workDir, '.git'));
            trees = objects.filter((object) => object.type === 'tree');
        });

        it('reproduces every tree byte for byte', () => {
            assert(trees.length >= 3);
            for (const tree of trees) {
                assertEqual(toHex(tree.data), toHex(serializeTree(parseTree(tree.data))), tree.oid);
            }
        });

        it('parses every mode the fixture contains', () => {
            const modes = new Set(trees.flatMap((tree) => parseTree(tree.data).map((entry) => entry.mode)));
            assertEqual('100644,100755,120000,160000,40000', [ ...modes ].sort().join(','));
        });
    });

    describe('parseTree() rejects malformed input', ({ it }) => {
        it('rejects an unknown or zero-padded mode', () => {
            assertGitError('ParseError', 'invalid-tree', () => parseTree(rawEntry('100664', encodeUtf8('a'), BLOB_OID)));
            assertGitError('ParseError', 'invalid-tree', () => parseTree(rawEntry('040000', encodeUtf8('a'), BLOB_OID)));
        });

        it('rejects an empty name and a name containing a slash', () => {
            assertGitError('ParseError', 'invalid-tree', () => parseTree(rawEntry('100644', new Uint8Array(0), BLOB_OID)));
            assertGitError('ParseError', 'invalid-tree', () => parseTree(rawEntry('100644', encodeUtf8('a/b'), BLOB_OID)));
        });

        it('rejects a truncated oid and missing terminators', () => {
            const entry = rawEntry('100644', encodeUtf8('a'), BLOB_OID);
            assertGitError('ParseError', 'invalid-tree', () => parseTree(entry.subarray(0, entry.length - 1)));
            assertGitError('ParseError', 'invalid-tree', () => parseTree(encodeUtf8('100644 a')));
            assertGitError('ParseError', 'invalid-tree', () => parseTree(encodeUtf8('100644')));
        });

        it('rejects a non-UTF-8 name as Unsupported', () => {
            assertGitError('Unsupported', 'non-utf8-name', () => parseTree(rawEntry('100644', new Uint8Array([ 0xff, 0x61 ]), BLOB_OID)));
        });

        it('parses empty content as no entries', () => {
            assertEqual(0, parseTree(new Uint8Array(0)).length);
        });
    });

    describe('serializeTree() validation', ({ it }) => {
        it('rejects a blob and a tree with the same name', () => {
            assertGitError('InvalidArgument', null, () => serializeTree([
                { mode: '100644', name: 'a', oid: BLOB_OID },
                { mode: '40000', name: 'a', oid: BLOB_OID },
            ]));
        });

        it('rejects invalid names, modes and oids', () => {
            assertGitError('InvalidArgument', null, () => serializeTree([ { mode: '100644', name: 'a/b', oid: BLOB_OID } ]));
            assertGitError('InvalidArgument', null, () => serializeTree([ { mode: '100644', name: '', oid: BLOB_OID } ]));
            assertGitError('InvalidArgument', null, () => serializeTree([ { mode: '040000', name: 'a', oid: BLOB_OID } ]));
            assertGitError('InvalidArgument', null, () => serializeTree([ { mode: '100644', name: 'a', oid: 'abc' } ]));
        });

        it('does not mutate the input array', () => {
            const entries = [
                { mode: '100644', name: 'b', oid: BLOB_OID },
                { mode: '100644', name: 'a', oid: BLOB_OID },
            ];
            serializeTree(entries);
            assertEqual('b', entries[0].name);
        });
    });

    describe('compareTreeEntries()', ({ it }) => {
        it('compares a directory as if its name ends in a slash', () => {
            const directory = { mode: '40000', name: 'foo' };
            assert(compareTreeEntries({ mode: '100644', name: 'foo.txt' }, directory) < 0);
            assert(compareTreeEntries(directory, { mode: '100644', name: 'foo0' }) < 0);
            assert(compareTreeEntries({ mode: '100644', name: 'foo' }, { mode: '100644', name: 'foo.txt' }) < 0);
        });

        it('treats gitlinks as non-directories', () => {
            assert(compareTreeEntries({ mode: '160000', name: 'foo' }, { mode: '100644', name: 'foo.txt' }) < 0);
        });
    });
}, { timeout: 20000 });
