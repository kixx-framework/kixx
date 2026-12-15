import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { writeTreeWithEdits, writeCommit, commitEdits } from '../../../../../../plugins/studio/lib/git/object/commit-builder.js';
import { EMPTY_TREE_OID } from '../../../../../../plugins/studio/lib/git/object/object.js';
import { readCommit, readTree } from '../../../../../../plugins/studio/lib/git/object/read.js';
import { createMemoryObjectStore, createMemoryRefStore } from '../../../../../../plugins/studio/lib/git/stores/memory-stores.js';
import { encodeUtf8 } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';
import { makeScratchDirectory, runGit, readAllObjects, fsckStrict } from '../../../helpers/git-fixtures.js';


const BASE_FILES = {
    'README.md': 'readme\n',
    'src/app.js': 'app\n',
    'src/lib/util.js': 'util\n',
    'docs/only.md': 'only\n',
    'other/keep.txt': 'keep\n',
};

const AUTHOR = { name: 'Ada Author', email: 'ada@example.com', timestamp: 1700000000, timezone: '+0530' };
const COMMITTER = { name: 'Cy Committer', email: 'cy@example.com', timestamp: 1700000100, timezone: '-0700' };
const GITLINK_TARGET = 'd'.repeat(40);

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

function assertGitError(code, reason, caught) {
    assert(caught, `expected a ${ code } error`);
    assertEqual('GitError', caught.name);
    assertEqual(code, caught.code);
    if (reason) {
        assertEqual(reason, caught.data.reason);
    }
}

// Builds a tree with real git from a file map, in a throwaway work tree and
// index that share one object database. `cacheinfo` adds raw index entries.
async function writeGitTree(gitDir, scratch, files, cacheinfo) {
    const workDir = await fsp.mkdtemp(path.join(scratch, 'work-'));
    const env = { GIT_INDEX_FILE: `${ workDir }.index` };

    for (const [ filePath, content ] of Object.entries(files)) {
        const fullPath = path.join(workDir, filePath);
        await fsp.mkdir(path.dirname(fullPath), { recursive: true });
        await fsp.writeFile(fullPath, content);
    }

    const gitArgs = [ '--git-dir', gitDir, '--work-tree', workDir ];
    await runGit([ ...gitArgs, 'add', '-A' ], { cwd: workDir, env });
    for (const entry of cacheinfo ?? []) {
        await runGit([ ...gitArgs, 'update-index', '--add', '--cacheinfo', entry ], { cwd: workDir, env });
    }

    const { stdout } = await runGit([ ...gitArgs, 'write-tree' ], { cwd: workDir, env });
    return toText(stdout).trim();
}

function applyEditsToFiles(files, edits) {
    const result = { ...files };
    for (const edit of edits) {
        if (edit.isDelete) {
            for (const key of Object.keys(result)) {
                if (key === edit.path || key.startsWith(`${ edit.path }/`)) {
                    delete result[key];
                }
            }
        } else {
            result[edit.path] = edit.content;
        }
    }
    return result;
}

async function loadObjects(gitDir) {
    const objects = createMemoryObjectStore();
    for (const { type, data } of await readAllObjects(gitDir)) {
        await objects.write(type, data);
    }
    return objects;
}

// Records every write so the test can hand the objects to real git.
function makeRecordingStore(objects) {
    const written = [];
    return {
        written,
        has: objects.has,
        read: objects.read,
        async write(type, data) {
            const oid = await objects.write(type, data);
            written.push({ oid, type, data });
            return oid;
        },
    };
}

async function findEntry(objects, treeOid, name) {
    return (await readTree(objects, treeOid)).find((entry) => entry.name === name);
}


describe('git/object/commit-builder', ({ before, after, describe }) => {
    let scratch;
    let gitDir;
    let baseTree;

    before(async () => {
        scratch = await makeScratchDirectory('commit-builder-');
        gitDir = path.join(scratch, 'repo.git');
        await runGit([ 'init', '-q', '--bare', '-b', 'main', gitDir ]);
        baseTree = await writeGitTree(gitDir, scratch, BASE_FILES);
    }, { timeout: 10000 });

    after(async () => {
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    describe('writeTreeWithEdits against git write-tree', ({ it }) => {
        const scenarios = {
            'adds a top-level file': [ { path: 'new.txt', content: 'new\n' } ],
            'modifies a nested file': [ { path: 'src/lib/util.js', content: 'util v2\n' } ],
            'deletes the last file in a directory': [ { path: 'docs/only.md', isDelete: true } ],
            'adds a deep new directory': [ { path: 'a/b/c/d.txt', content: 'deep\n' } ],
            'replaces a directory with a file': [
                { path: 'src', isDelete: true },
                { path: 'src', content: 'now a file\n' },
            ],
            'replaces a file with a directory': [
                { path: 'README.md', isDelete: true },
                { path: 'README.md/inner.txt', content: 'inner\n' },
            ],
            'applies a later edit to the same path last': [
                { path: 'src/app.js', content: 'first\n' },
                { path: 'src/app.js', content: 'second\n' },
            ],
            'writes binary content': [ { path: 'bin.dat', content: new Uint8Array([ 0, 255, 1, 254 ]) } ],
        };

        async function assertMatchesGit(edits) {
            const objects = await loadObjects(gitDir);
            const treeOid = await writeTreeWithEdits(objects, baseTree, edits);

            const finalFiles = applyEditsToFiles(BASE_FILES, edits);
            assertEqual(await writeGitTree(gitDir, scratch, finalFiles), treeOid);
        }

        for (const [ name, edits ] of Object.entries(scenarios)) {
            it(name, () => assertMatchesGit(edits), { timeout: 10000 });
        }

        it('builds from null and the empty tree', async () => {
            const objects = createMemoryObjectStore();
            const edits = [ { path: 'x/y.txt', content: 'y\n' } ];
            const expected = await writeGitTree(gitDir, scratch, { 'x/y.txt': 'y\n' });

            assertEqual(expected, await writeTreeWithEdits(objects, null, edits));
            assertEqual(expected, await writeTreeWithEdits(objects, EMPTY_TREE_OID, edits));
        }, { timeout: 10000 });
    });

    describe('writeTreeWithEdits behavior', ({ it }) => {
        it('writes one tree per path segment and keeps unchanged siblings', async () => {
            const objects = createMemoryObjectStore();
            const deepBase = await writeTreeWithEdits(objects, null, [
                { path: 'a/b/c/d/file.txt', content: 'v1\n' },
                { path: 'a/b/sibling/s.txt', content: 's\n' },
                { path: 'a/top.txt', content: 't\n' },
            ]);

            const recording = makeRecordingStore(objects);
            const newRoot = await writeTreeWithEdits(recording, deepBase, [ { path: 'a/b/c/d/file.txt', content: 'v2\n' } ]);

            assertEqual(5, recording.written.filter((object) => object.type === 'tree').length);
            assertEqual(1, recording.written.filter((object) => object.type === 'blob').length);

            const oldB = await findEntry(objects, (await findEntry(objects, deepBase, 'a')).oid, 'b');
            const newB = await findEntry(objects, (await findEntry(objects, newRoot, 'a')).oid, 'b');
            assertEqual((await findEntry(objects, oldB.oid, 'sibling')).oid, (await findEntry(objects, newB.oid, 'sibling')).oid);
        });

        it('returns the base unchanged when nothing changes', async () => {
            const objects = await loadObjects(gitDir);
            const recording = makeRecordingStore(objects);

            const treeOid = await writeTreeWithEdits(recording, baseTree, [ { path: 'missing/file.txt', isDelete: true } ]);

            assertEqual(baseTree, treeOid);
            assertEqual(0, recording.written.length);
        });

        it('prunes to the empty tree and stores it', async () => {
            const objects = await loadObjects(gitDir);
            const edits = Object.keys(BASE_FILES).map((filePath) => ({ path: filePath, isDelete: true }));

            assertEqual(EMPTY_TREE_OID, await writeTreeWithEdits(objects, baseTree, edits));
            assertEqual(true, await objects.has(EMPTY_TREE_OID));
        });

        it('keeps untouched 100755, 120000 and 160000 entries', async () => {
            const blobOid = toText((await runGit([ '--git-dir', gitDir, 'hash-object', '-w', '--stdin' ], { input: 'target\n' })).stdout).trim();
            const modeTree = await writeGitTree(gitDir, scratch, { 'm/run.sh': 'echo\n' }, [
                `100755,${ blobOid },m/exec.sh`,
                `120000,${ blobOid },m/link`,
                `160000,${ GITLINK_TARGET },m/sub`,
            ]);
            const objects = await loadObjects(gitDir);

            const newRoot = await writeTreeWithEdits(objects, modeTree, [ { path: 'm/new.txt', content: 'n\n' } ]);

            const oldM = await readTree(objects, (await findEntry(objects, modeTree, 'm')).oid);
            const newM = await readTree(objects, (await findEntry(objects, newRoot, 'm')).oid);
            for (const name of [ 'exec.sh', 'link', 'sub', 'run.sh' ]) {
                const before = oldM.find((entry) => entry.name === name);
                const afterEntry = newM.find((entry) => entry.name === name);
                assertEqual(`${ before.mode } ${ before.oid }`, `${ afterEntry.mode } ${ afterEntry.oid }`, name);
            }

            const overwritten = await writeTreeWithEdits(objects, modeTree, [ { path: 'm/exec.sh', content: 'x\n' } ]);
            const overwrittenM = await readTree(objects, (await findEntry(objects, overwritten, 'm')).oid);
            assertEqual('100644', overwrittenM.find((entry) => entry.name === 'exec.sh').mode);

            const throughGitlink = await catchAsyncError(() => writeTreeWithEdits(objects, modeTree, [ { path: 'm/sub/x.txt', content: 'x' } ]));
            assertGitError('InvalidArgument', 'gitlink-path', throughGitlink);
        }, { timeout: 10000 });

        it('rejects invalid paths', async () => {
            const objects = createMemoryObjectStore();
            const invalid = [ '', '/a', 'a/', 'a//b', '.', 'a/./b', '..', 'a/../b', '.git', 'a/.GIT/b', '.Git', 'a\0b', null ];

            for (const badPath of invalid) {
                const caught = await catchAsyncError(() => writeTreeWithEdits(objects, null, [ { path: badPath, content: 'x' } ]));
                assertGitError('InvalidArgument', 'invalid-path', caught);
            }
        });

        it('rejects path conflicts', async () => {
            const objects = await loadObjects(gitDir);

            const belowFile = await catchAsyncError(() => writeTreeWithEdits(objects, baseTree, [ { path: 'README.md/x', content: 'x' } ]));
            assertGitError('InvalidArgument', 'path-conflict', belowFile);

            const overDirectory = await catchAsyncError(() => writeTreeWithEdits(objects, baseTree, [ { path: 'src', content: 'x' } ]));
            assertGitError('InvalidArgument', 'path-conflict', overDirectory);
        });

        it('rejects an edit without content or isDelete', async () => {
            const objects = createMemoryObjectStore();
            const caught = await catchAsyncError(() => writeTreeWithEdits(objects, null, [ { path: 'a.txt' } ]));

            assertGitError('InvalidArgument', 'invalid-edit', caught);
        });
    });

    describe('writeTreeWithEdits modes, oid edits and .git aliases', ({ it }) => {
        async function lsTree(treeOid) {
            const { stdout } = await runGit([ '--git-dir', gitDir, 'ls-tree', '-r', treeOid ]);
            return toText(stdout).trim();
        }

        async function handToGit(written) {
            for (const { type, data } of written) {
                await runGit([ '--git-dir', gitDir, 'hash-object', '-w', '-t', type, '--stdin' ], { input: data });
            }
        }

        it('writes a 100755 file that git ls-tree reports as executable', async () => {
            const objects = makeRecordingStore(await loadObjects(gitDir));
            const treeOid = await writeTreeWithEdits(objects, baseTree, [
                { path: 'bin/run.sh', content: '#!/bin/sh\n', mode: '100755' },
                { path: 'plain.txt', content: 'plain\n', mode: '100644' },
            ]);
            await handToGit(objects.written);

            const blobOid = toText((await runGit([ '--git-dir', gitDir, 'hash-object', '--stdin' ], { input: '#!/bin/sh\n' })).stdout).trim();
            const listing = await lsTree(treeOid);

            assert(listing.includes(`100755 blob ${ blobOid }\tbin/run.sh`), listing);
            assert(/^100644 blob [0-9a-f]{40}\tplain\.txt$/m.test(listing), listing);
            assertEqual(await writeGitTree(gitDir, scratch, { ...BASE_FILES, 'plain.txt': 'plain\n' }, [ `100755,${ blobOid },bin/run.sh` ]), treeOid);
        }, { timeout: 10000 });

        it('references an existing blob by oid without writing it again', async () => {
            const objects = await loadObjects(gitDir);
            const blobOid = await objects.write('blob', encodeUtf8('shared\n'));
            const recording = makeRecordingStore(objects);

            const treeOid = await writeTreeWithEdits(recording, baseTree, [
                { path: 'copy/a.txt', oid: blobOid },
                { path: 'copy/b.sh', oid: blobOid, mode: '100755' },
            ]);

            assertEqual(0, recording.written.filter((object) => object.type === 'blob').length);
            const copy = await readTree(objects, (await findEntry(objects, treeOid, 'copy')).oid);
            assertEqual(`100644 ${ blobOid } a.txt,100755 ${ blobOid } b.sh`, copy.map((entry) => `${ entry.mode } ${ entry.oid } ${ entry.name }`).join(','));
        });

        it('changes only the mode when the oid is unchanged', async () => {
            const objects = await loadObjects(gitDir);
            const readme = await findEntry(objects, baseTree, 'README.md');

            const executable = await writeTreeWithEdits(objects, baseTree, [ { path: 'README.md', oid: readme.oid, mode: '100755' } ]);
            const back = await writeTreeWithEdits(objects, executable, [ { path: 'README.md', oid: readme.oid } ]);

            assertEqual(`100755 ${ readme.oid }`, `${ (await findEntry(objects, executable, 'README.md')).mode } ${ (await findEntry(objects, executable, 'README.md')).oid }`);
            assertEqual(baseTree, back);
        });

        it('throws NotFound for an oid edit of a missing blob', async () => {
            const objects = createMemoryObjectStore();
            const missing = 'e'.repeat(40);

            const caught = await catchAsyncError(() => writeTreeWithEdits(objects, null, [ { path: 'a.txt', oid: missing } ]));

            assertGitError('NotFound', null, caught);
            assertEqual(missing, caught.data.oid);
            assertEqual('a.txt', caught.data.path);
        });

        it('rejects unsupported modes, malformed oids and ambiguous edits', async () => {
            const objects = createMemoryObjectStore();
            const blobOid = await objects.write('blob', encodeUtf8('x'));

            for (const mode of [ '120000', '160000', '40000', '100664', 100755, '' ]) {
                const caught = await catchAsyncError(() => writeTreeWithEdits(objects, null, [ { path: 'a', content: 'x', mode } ]));
                assertGitError('InvalidArgument', 'invalid-mode', caught);
            }

            for (const oid of [ 'xyz', 'A'.repeat(40), 7 ]) {
                const caught = await catchAsyncError(() => writeTreeWithEdits(objects, null, [ { path: 'a', oid } ]));
                assertGitError('InvalidArgument', 'invalid-oid', caught);
            }

            const both = await catchAsyncError(() => writeTreeWithEdits(objects, null, [ { path: 'a', content: 'x', oid: blobOid } ]));
            assertGitError('InvalidArgument', 'invalid-edit', both);
        });

        it('rejects every name git fsck treats as .git, anywhere in the path', async () => {
            const objects = createMemoryObjectStore();
            const zwnj = String.fromCodePoint(0x200C);
            const bom = String.fromCodePoint(0xFEFF);
            const names = [
                '.git',
                '.GIT',
                'git~1',
                'GIT~1',
                '.git.',
                '.git ',
                '.git. .',
                '.git::$INDEX_ALLOCATION',
                '.git\\x',
                `.g${ zwnj }it`,
                `${ bom }.git`,
            ];

            for (const name of names) {
                for (const badPath of [ name, `${ name }/a.txt`, `dir/${ name }/a.txt` ]) {
                    const caught = await catchAsyncError(() => writeTreeWithEdits(objects, null, [ { path: badPath, content: 'x' } ]));
                    assertGitError('InvalidArgument', 'invalid-path', caught);
                    assertEqual(badPath, caught.data.path);
                }
            }
        });

        it('allows names git fsck allows', async () => {
            const objects = createMemoryObjectStore();
            const names = [ '.gitignore', '.github', '.git2', 'git', 'git~2', 'x.git' ];

            const treeOid = await writeTreeWithEdits(objects, null, names.map((name) => ({ path: `d/${ name }`, content: name })));

            const d = await readTree(objects, (await findEntry(objects, treeOid, 'd')).oid);
            assertEqual(names.slice().sort().join(','), d.map((entry) => entry.name).sort().join(','));
        });
    });

    describe('writeCommit', ({ it }) => {
        it('matches git commit-tree and passes fsck --strict', async () => {
            const objects = makeRecordingStore(await loadObjects(gitDir));
            const parentOid = toText((await runGit(
                [ '--git-dir', gitDir, 'commit-tree', baseTree, '-m', 'Base' ],
            )).stdout).trim();
            const treeOid = await writeTreeWithEdits(objects, baseTree, [
                { path: 'src/lib/util.js', content: 'util v3\n' },
                { path: 'docs', isDelete: true },
            ]);

            const commitOid = await writeCommit(objects, {
                tree: treeOid,
                parents: [ parentOid ],
                author: AUTHOR,
                committer: COMMITTER,
                message: 'Built by us',
            });

            // Hand every object we wrote to real git, which recomputes each oid.
            for (const { oid, type, data } of objects.written) {
                const { stdout } = await runGit([ '--git-dir', gitDir, 'hash-object', '-w', '-t', type, '--stdin' ], { input: data });
                assertEqual(oid, toText(stdout).trim());
            }

            const gitOid = toText((await runGit(
                [ '--git-dir', gitDir, 'commit-tree', treeOid, '-p', parentOid, '-m', 'Built by us' ],
                {
                    env: {
                        GIT_AUTHOR_NAME: AUTHOR.name,
                        GIT_AUTHOR_EMAIL: AUTHOR.email,
                        GIT_AUTHOR_DATE: '1700000000 +0530',
                        GIT_COMMITTER_NAME: COMMITTER.name,
                        GIT_COMMITTER_EMAIL: COMMITTER.email,
                        GIT_COMMITTER_DATE: '1700000100 -0700',
                    },
                },
            )).stdout).trim();
            assertEqual(gitOid, commitOid);

            await runGit([ '--git-dir', gitDir, 'update-ref', 'refs/heads/check', commitOid ]);
            await fsckStrict(gitDir);
        }, { timeout: 20000 });

        it('defaults the committer to the author and the timezone to +0000', async () => {
            const objects = createMemoryObjectStore();
            const commitOid = await writeCommit(objects, {
                tree: EMPTY_TREE_OID,
                author: { name: 'A', email: 'a@example.com', timestamp: 5 },
                message: 'm\n',
            });

            const commit = await readCommit(objects, commitOid);
            assertEqual('A <a@example.com> 5 +0000', `${ commit.committer.name } <${ commit.committer.email }> ${ commit.committer.timestamp } ${ commit.committer.timezone }`);
            assertEqual('m\n', commit.message);
            assertEqual(0, commit.parents.length);
        });

        it('defaults the timestamp to now', async () => {
            const objects = createMemoryObjectStore();
            const before = Math.floor(Date.now() / 1000);
            const commitOid = await writeCommit(objects, { tree: EMPTY_TREE_OID, author: { name: 'A', email: 'a@x' }, message: 'm' });
            const commit = await readCommit(objects, commitOid);

            assert(commit.author.timestamp >= before && commit.author.timestamp <= before + 5, 'timestamp near now');
        });

        it('rejects bad identities and oids', async () => {
            const objects = createMemoryObjectStore();
            const badOptions = [
                { author: { name: 'A <x>', email: 'a@x' } },
                { author: { name: 'A', email: 'a@x>' } },
                { author: { name: 'A\nB', email: 'a@x' } },
                { author: { name: 'A', email: 'a\n@x' } },
                { author: { name: 'A', email: 'a@x', timezone: '0530' } },
                { author: { name: 'A', email: 'a@x', timestamp: 1.5 } },
                { author: { name: 'A', email: 'a@x' }, committer: { name: '<', email: 'c@x' } },
                { author: { name: 'A', email: 'a@x' }, tree: 'nope' },
                { author: { name: 'A', email: 'a@x' }, parents: [ 'nope' ] },
                { author: null },
            ];

            for (const options of badOptions) {
                const caught = await catchAsyncError(() => writeCommit(objects, { tree: EMPTY_TREE_OID, message: 'm', ...options }));
                assertGitError('InvalidArgument', null, caught);
            }
        });
    });

    describe('commitEdits', ({ it }) => {
        async function makeRepo() {
            const objects = await loadObjects(gitDir);
            const parentOid = await writeCommit(objects, { tree: baseTree, author: AUTHOR, message: 'Base' });
            const refs = createMemoryRefStore();
            await refs.update('refs/heads/main', parentOid, null);
            return { repo: { objects, refs }, parentOid };
        }

        it('commits on the branch tip and advances the branch', async () => {
            const { repo, parentOid } = await makeRepo();
            const edits = [ { path: 'src/new.js', content: 'new\n' }, { path: 'README.md', isDelete: true } ];

            const result = await commitEdits(repo, { branch: 'main', edits, author: AUTHOR, message: 'Edit' });

            assertEqual(parentOid, result.parentOid);
            assertEqual(result.commitOid, await repo.refs.read('refs/heads/main'));

            const commit = await readCommit(repo.objects, result.commitOid);
            assertEqual(parentOid, commit.parents[0]);
            assertEqual(result.treeOid, commit.tree);
            assertEqual(await writeGitTree(gitDir, scratch, applyEditsToFiles(BASE_FILES, edits)), result.treeOid);
        }, { timeout: 10000 });

        it('throws Conflict when the branch moves before the update', async () => {
            const { repo, parentOid } = await makeRepo();
            const otherOid = await writeCommit(repo.objects, { tree: EMPTY_TREE_OID, author: AUTHOR, message: 'Other' });
            const racingRefs = {
                ...repo.refs,
                async update(name, value, expected) {
                    await repo.refs.update(name, otherOid, expected);
                    return await repo.refs.update(name, value, expected);
                },
            };

            const caught = await catchAsyncError(() => commitEdits({ objects: repo.objects, refs: racingRefs }, {
                branch: 'main',
                edits: [ { path: 'x.txt', content: 'x' } ],
                author: AUTHOR,
                message: 'Lost race',
            }));

            assertGitError('Conflict', null, caught);
            assertEqual(parentOid, caught.data.expected);
            assertEqual(otherOid, caught.data.actual);
            assertEqual(otherOid, await repo.refs.read('refs/heads/main'));
        });

        it('throws NotFound for a missing branch', async () => {
            const { repo } = await makeRepo();
            const caught = await catchAsyncError(() => commitEdits(repo, {
                branch: 'nope',
                edits: [],
                author: AUTHOR,
                message: 'm',
            }));

            assertGitError('NotFound', null, caught);
        });

        it('rejects an invalid branch name', async () => {
            const { repo } = await makeRepo();
            const caught = await catchAsyncError(() => commitEdits(repo, {
                branch: 'a..b',
                edits: [],
                author: AUTHOR,
                message: 'm',
            }));

            assertGitError('InvalidArgument', null, caught);
        });

        it('leaves the branch unchanged when an edit is invalid', async () => {
            const { repo, parentOid } = await makeRepo();
            const caught = await catchAsyncError(() => commitEdits(repo, {
                branch: 'main',
                edits: [ { path: '../escape', content: encodeUtf8('x') } ],
                author: AUTHOR,
                message: 'm',
            }));

            assertGitError('InvalidArgument', 'invalid-path', caught);
            assertEqual(parentOid, await repo.refs.read('refs/heads/main'));
        });
    });
});
