/**
 * Shared virtual file system contract tests. Each VFS host (the fake Durable
 * Object storage, the Node.js workspace storage adapter) runs this suite from
 * inside its own top-level `describe`. Every case runs the invariant checker
 * afterwards.
 * @module test/plugins/studio/lib/vfs/vfs-conformance
 */

import { assert, assertEqual } from 'kixx-assert';


const HELLO_BLOB_OID = 'ce013625030ba8dba906f756967f9e9ca394464a';
const EMPTY_BLOB_OID = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
const MIB = 1024 * 1024;

const textEncoder = new TextEncoder();

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function assertRejects(code, path, syscall, fn) {
    const caught = await catchAsyncError(fn);

    assert(caught, `expected ${ code } from ${ syscall } ${ path }`);
    assertEqual('VfsError', caught.name, caught.message);
    assertEqual(code, caught.code, caught.message);
    assertEqual(path, caught.path, caught.message);
    assertEqual(syscall, caught.syscall, caught.message);
    return caught;
}

function assertBytes(expected, actual) {
    assert(actual instanceof Uint8Array, 'expected a Uint8Array');
    assertEqual(expected.length, actual.length, 'byte length');
    for (let i = 0; i < expected.length; i += 1) {
        if (expected[i] !== actual[i]) {
            assertEqual(expected[i], actual[i], `byte ${ i }`);
        }
    }
}

// Deterministic bytes, so oids are stable across runs and runtimes.
function makeBytes(length, seed) {
    const bytes = new Uint8Array(length);
    let state = seed;
    for (let i = 0; i < length; i += 1) {
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        bytes[i] = state >>> 24;
    }
    return bytes;
}

async function assertRenameRejects(code, from, to, fn) {
    const caught = await assertRejects(code, from, 'rename', fn);
    assertEqual(to, caught.dest, caught.message);
    return caught;
}

// Deterministic integers in [0, n), so a generated sequence is the same in
// every runtime.
function makeRandom(seed) {
    let state = seed;
    return function nextInt(n) {
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 16) % n;
    };
}

async function readRev(vfs) {
    return (await vfs.changesSince(0)).rev;
}

// Maps every path below the root to its blob oid, or to 'directory'.
async function snapshotTree(vfs) {
    const snapshot = new Map();

    async function walk(directory) {
        const prefix = directory === '/' ? '' : directory;
        for (const entry of await vfs.readdir(directory, { withFileTypes: true })) {
            const path = `${ prefix }/${ entry.name }`;
            if (entry.type === 'directory') {
                snapshot.set(path, 'directory');
                await walk(path);
            } else {
                snapshot.set(path, (await vfs.stat(path)).oid);
            }
        }
    }

    await walk('/');
    return snapshot;
}

function formatSnapshot(snapshot) {
    return [ ...snapshot.entries() ].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((entry) => entry.join(' ')).join('\n');
}

function isAtOrBelow(path, ancestor) {
    return path === ancestor || path.startsWith(`${ ancestor }/`);
}

// The D8 reconstruction rule: an old snapshot plus the changes since its
// rev gives the current tree.
function applyChanges(snapshot, changes, current) {
    const result = new Map(snapshot);

    for (const { path } of changes.removed) {
        for (const key of [ ...result.keys() ]) {
            if (isAtOrBelow(key, path)) {
                result.delete(key);
            }
        }
    }

    for (const node of changes.changed) {
        if (node.type === 'file') {
            result.set(node.path, node.oid);
        } else {
            for (const [ key, value ] of current) {
                if (isAtOrBelow(key, node.path)) {
                    result.set(key, value);
                }
            }
        }
    }

    return result;
}

// kixx-test has no afterEach, so each case checks the invariants itself
// through this wrapper.
function makeItChecked(it, makeSubject) {
    return function itChecked(name, fn, options) {
        const { subjectOptions, ...testOptions } = options ?? {};

        it(name, async () => {
            const subject = await makeSubject(subjectOptions);
            await fn(subject);
            assertEqual('', (await subject.checkInvariants()).join('\n'));
        }, testOptions);
    };
}

/**
 * @typedef {Object} VfsSubject
 * @property {import('../../../../../plugins/studio/lib/vfs/file-system.js').VirtualFileSystem} vfs
 * @property {import('../../../../../plugins/studio/lib/git/stores/store-types.js').ObjectStore} objects -
 *   The store the VFS writes blobs to; grep cases wrap its `read`
 * @property {function(): Promise<string[]>} checkInvariants - Resolves the
 *   invariant checker's violations for this subject's storage
 */

/**
 * @param {Function} describe - The enclosing `describe` handle
 * @param {function(Object=): (VfsSubject|Promise<VfsSubject>)} makeSubject -
 *   Returns a subject over new, empty storage. Its options are JSON-safe VFS
 *   options (`maxFileSize`).
 */
export function vfsConformance(describe, makeSubject) {
    describe('VFS conformance', ({ describe }) => {
        describe('stat, readFile and writeFile', ({ it }) => {
            const itChecked = makeItChecked(it, makeSubject);

            itChecked('starts with / as an empty directory at rev 0', async ({ vfs }) => {
                const root = await vfs.stat('/');

                assertEqual('directory', root.type);
                assertEqual(1, root.inode);
                assertEqual(0, root.size);
                assertEqual(0, root.rev);
                assertEqual(null, root.oid);
                assertEqual(false, root.isExecutable);
                assertEqual(0, (await vfs.readdir('/')).length);
            });

            itChecked('stores file content as a git blob', async ({ vfs }) => {
                await vfs.writeFile('/hello.txt', 'hello\n');
                const stat = await vfs.stat('/hello.txt');

                assertEqual('file', stat.type);
                assertEqual(HELLO_BLOB_OID, stat.oid);
                assertEqual(6, stat.size);
                assertEqual(false, stat.isExecutable);
                assertEqual('inode,isExecutable,mtime,oid,rev,size,type', Object.keys(stat).sort().join(','));
            });

            itChecked('round-trips strings and bytes', async ({ vfs }) => {
                const text = `caf${ String.fromCodePoint(0xE9) } ${ String.fromCodePoint(0x1F600) }\n`;
                await vfs.writeFile('/text.txt', text);
                await vfs.writeFile('/bytes.bin', textEncoder.encode(text));

                assertEqual(text, await vfs.readFile('/text.txt', { encoding: 'utf8' }));
                assertBytes(textEncoder.encode(text), await vfs.readFile('/text.txt'));
                assertEqual(text, await vfs.readFile('/bytes.bin', { encoding: 'utf8' }));
                assertEqual((await vfs.stat('/text.txt')).oid, (await vfs.stat('/bytes.bin')).oid);
            });

            itChecked('round-trips binary bytes', async ({ vfs }) => {
                const data = new Uint8Array([ 0, 255, 0, 1, 254, 10, 13, 0 ]);
                await vfs.writeFile('/binary', data);

                assertBytes(data, await vfs.readFile('/binary'));
                assertEqual(8, (await vfs.stat('/binary')).size);
            });

            itChecked('decodes invalid UTF-8 with replacement characters', async ({ vfs }) => {
                await vfs.writeFile('/bad.txt', new Uint8Array([ 0x61, 0xFF, 0x62 ]));

                assertEqual(`a${ String.fromCodePoint(0xFFFD) }b`, await vfs.readFile('/bad.txt', { encoding: 'utf8' }));
            });

            itChecked('stores an empty file', async ({ vfs }) => {
                await vfs.writeFile('/empty', '');
                const stat = await vfs.stat('/empty');

                assertEqual(EMPTY_BLOB_OID, stat.oid);
                assertEqual(0, stat.size);
                assertEqual(0, (await vfs.readFile('/empty')).length);
                assertEqual('', await vfs.readFile('/empty', { encoding: 'utf8' }));
            });

            itChecked('round-trips a file one byte over 1 MiB', async ({ vfs }) => {
                const data = makeBytes(MIB + 1, 7);
                await vfs.writeFile('/large.bin', data);

                assertEqual(MIB + 1, (await vfs.stat('/large.bin')).size);
                assertBytes(data, await vfs.readFile('/large.bin'));
            }, { timeout: 10000 });

            itChecked('keeps the inode and changes the oid on overwrite', async ({ vfs }) => {
                await vfs.writeFile('/a.txt', 'one\n');
                const before = await vfs.stat('/a.txt');

                await vfs.writeFile('/a.txt', 'two\n');
                const after = await vfs.stat('/a.txt');

                assertEqual(before.inode, after.inode);
                assert(before.oid !== after.oid, 'oid changes');
                assertEqual(before.rev + 1, after.rev);
                assertEqual('two\n', await vfs.readFile('/a.txt', { encoding: 'utf8' }));
            });

            itChecked('canonicalizes paths', async ({ vfs }) => {
                await vfs.mkdir('/dir');
                await vfs.writeFile('//dir/./x/../a.txt', 'a\n');

                assertEqual('a\n', await vfs.readFile('/dir/a.txt/', { encoding: 'utf8' }));
            });

            itChecked('rejects readFile errors', async ({ vfs }) => {
                await vfs.mkdir('/dir');
                await vfs.writeFile('/file', 'x');

                await assertRejects('ENOENT', '/missing', 'readFile', () => vfs.readFile('/missing'));
                await assertRejects('ENOENT', '/missing/a', 'readFile', () => vfs.readFile('/missing/a'));
                await assertRejects('EISDIR', '/dir', 'readFile', () => vfs.readFile('/dir'));
                await assertRejects('EISDIR', '/', 'readFile', () => vfs.readFile('/'));
                await assertRejects('ENOTDIR', '/file/a', 'readFile', () => vfs.readFile('/file/a'));
            });

            itChecked('rejects writeFile errors', async ({ vfs }) => {
                await vfs.mkdir('/dir');
                await vfs.writeFile('/file', 'x');

                await assertRejects('EISDIR', '/', 'writeFile', () => vfs.writeFile('/', 'x'));
                await assertRejects('EISDIR', '/dir', 'writeFile', () => vfs.writeFile('/dir', 'x'));
                await assertRejects('ENOENT', '/missing/a', 'writeFile', () => vfs.writeFile('/missing/a', 'x'));
                await assertRejects('ENOTDIR', '/file/a', 'writeFile', () => vfs.writeFile('/file/a', 'x'));
            });

            itChecked('rejects stat errors', async ({ vfs }) => {
                await vfs.writeFile('/file', 'x');

                await assertRejects('ENOENT', '/missing', 'stat', () => vfs.stat('/missing'));
                await assertRejects('ENOTDIR', '/file/a', 'stat', () => vfs.stat('/file/a'));
            });

            itChecked('rejects a write over maxFileSize with EFBIG', async ({ vfs }) => {
                await vfs.writeFile('/ok', makeBytes(16, 1));
                const caught = await assertRejects('EFBIG', '/big', 'writeFile', () => vfs.writeFile('/big', makeBytes(17, 1)));

                assertEqual(17, caught.data.size);
                await assertRejects('EFBIG', '/text', 'writeFile', () => vfs.writeFile('/text', 'x'.repeat(17)));
                await assertRejects('ENOENT', '/big', 'stat', () => vfs.stat('/big'));
            }, { subjectOptions: { maxFileSize: 16 } });

            itChecked('rejects .git names and relative paths with EINVAL', async ({ vfs }) => {
                const gitName = await assertRejects('EINVAL', '/a/.GIT/x', 'writeFile', () => vfs.writeFile('/a/.GIT/x', 'x'));
                assertEqual('git-directory', gitName.data.reason);

                const alias = await assertRejects('EINVAL', '/git~1', 'mkdir', () => vfs.mkdir('/git~1'));
                assertEqual('git-directory', alias.data.reason);

                const relative = await assertRejects('EINVAL', 'a.txt', 'readFile', () => vfs.readFile('a.txt'));
                assertEqual('not-absolute', relative.data.reason);

                await vfs.writeFile('/.gitignore', 'x\n');
            });

            itChecked('rejects a lone surrogate before it reaches SQL', async ({ vfs }) => {
                const path = `/x${ String.fromCharCode(0xD800) }y`;
                const caught = await assertRejects('EINVAL', path, 'writeFile', () => vfs.writeFile(path, 'x'));

                assertEqual('lone-surrogate', caught.data.reason);
                assertEqual(0, (await vfs.readdir('/')).length);

                const pair = `/x${ String.fromCodePoint(0x1F600) }y`;
                await vfs.writeFile(pair, 'x');
                assertEqual(pair.slice(1), (await vfs.readdir('/'))[0]);
            });
        });

        describe('create-only writes and setExecutable', ({ it }) => {
            const itChecked = makeItChecked(it, makeSubject);

            itChecked('creates a file with overwrite false and refuses an existing one', async ({ vfs }) => {
                await vfs.writeFile('/a.txt', 'one\n', { overwrite: false });
                assertEqual('one\n', await vfs.readFile('/a.txt', { encoding: 'utf8' }));

                const before = await vfs.stat('/a.txt');
                const rev = await readRev(vfs);

                await assertRejects('EEXIST', '/a.txt', 'writeFile', () => vfs.writeFile('/a.txt', 'two\n', { overwrite: false }));
                assertEqual(rev, await readRev(vfs));
                assertEqual(before.oid, (await vfs.stat('/a.txt')).oid);
                assertEqual(before.rev, (await vfs.stat('/a.txt')).rev);

                await vfs.writeFile('/a.txt', 'three\n', { overwrite: true });
                assertEqual('three\n', await vfs.readFile('/a.txt', { encoding: 'utf8' }));
            });

            itChecked('rejects create-only write errors like writeFile', async ({ vfs }) => {
                await vfs.mkdir('/dir');
                await vfs.writeFile('/file', 'x');

                await assertRejects('EISDIR', '/dir', 'writeFile', () => vfs.writeFile('/dir', 'x', { overwrite: false }));
                await assertRejects('EISDIR', '/', 'writeFile', () => vfs.writeFile('/', 'x', { overwrite: false }));
                await assertRejects('ENOENT', '/missing/a', 'writeFile', () => vfs.writeFile('/missing/a', 'x', { overwrite: false }));
                await assertRejects('ENOTDIR', '/file/a', 'writeFile', () => vfs.writeFile('/file/a', 'x', { overwrite: false }));
            });

            itChecked('settles two concurrent create-only writes on exactly one', async ({ vfs }) => {
                const results = await Promise.allSettled([
                    vfs.writeFile('/race.txt', 'first\n', { overwrite: false }),
                    vfs.writeFile('/race.txt', 'second\n', { overwrite: false }),
                ]);

                const fulfilled = results.filter((result) => result.status === 'fulfilled');
                const rejected = results.filter((result) => result.status === 'rejected');
                assertEqual(1, fulfilled.length);
                assertEqual(1, rejected.length);
                assertEqual('EEXIST', rejected[0].reason.code, rejected[0].reason.message);

                const winner = results[0].status === 'fulfilled' ? 'first\n' : 'second\n';
                assertEqual(winner, await vfs.readFile('/race.txt', { encoding: 'utf8' }));
            });

            itChecked('sets and clears the executable flag, stamping rev only on change', async ({ vfs }) => {
                await vfs.writeFile('/run.sh', '#!/bin/sh\n');
                const before = await vfs.stat('/run.sh');
                const rev = await readRev(vfs);

                await vfs.setExecutable('/run.sh', true);
                const set = await vfs.stat('/run.sh');
                assertEqual(true, set.isExecutable);
                assertEqual(rev + 1, set.rev);
                assertEqual(rev + 1, await readRev(vfs));
                assertEqual(before.inode, set.inode);
                assertEqual(before.oid, set.oid);
                assertEqual(before.size, set.size);

                const changes = await vfs.changesSince(rev);
                assertEqual(1, changes.changed.length);
                assertEqual('/run.sh', changes.changed[0].path);
                assertEqual(true, changes.changed[0].isExecutable);
                assertEqual(0, changes.removed.length);

                // Setting the current value is a no-op.
                await vfs.setExecutable('/run.sh', true);
                assertEqual(rev + 1, await readRev(vfs));

                // Overwrites and renames keep the flag.
                await vfs.writeFile('/run.sh', '#!/bin/sh\necho\n');
                await vfs.rename('/run.sh', '/go.sh');
                assertEqual(true, (await vfs.stat('/go.sh')).isExecutable);

                const beforeClear = await readRev(vfs);
                await vfs.setExecutable('/go.sh', false);
                assertEqual(false, (await vfs.stat('/go.sh')).isExecutable);
                assertEqual(beforeClear + 1, await readRev(vfs));

                const cleared = await vfs.changesSince(beforeClear);
                assertEqual('/go.sh', cleared.changed[0].path);
                assertEqual(false, cleared.changed[0].isExecutable);

                await vfs.setExecutable('/go.sh', false);
                assertEqual(beforeClear + 1, await readRev(vfs));
            });

            itChecked('rejects setExecutable errors without bumping rev', async ({ vfs }) => {
                await vfs.mkdir('/dir');
                await vfs.writeFile('/file', 'x');
                const rev = await readRev(vfs);

                await assertRejects('ENOENT', '/missing', 'setExecutable', () => vfs.setExecutable('/missing', true));
                await assertRejects('ENOENT', '/missing/a', 'setExecutable', () => vfs.setExecutable('/missing/a', true));
                await assertRejects('ENOTDIR', '/file/a', 'setExecutable', () => vfs.setExecutable('/file/a', true));
                await assertRejects('EISDIR', '/dir', 'setExecutable', () => vfs.setExecutable('/dir', true));
                await assertRejects('EISDIR', '/', 'setExecutable', () => vfs.setExecutable('/', false));
                await assertRejects('EINVAL', '/.git', 'setExecutable', () => vfs.setExecutable('/.git', true));
                assertEqual(rev, await readRev(vfs));
            });
        });

        describe('mkdir and readdir', ({ it }) => {
            const itChecked = makeItChecked(it, makeSubject);

            itChecked('creates a directory', async ({ vfs }) => {
                await vfs.mkdir('/dir');
                const stat = await vfs.stat('/dir');

                assertEqual('directory', stat.type);
                assertEqual(null, stat.oid);
                assertEqual(0, stat.size);
                assertEqual(1, stat.rev);
            });

            itChecked('creates missing ancestors with recursive in one rev', async ({ vfs }) => {
                await vfs.mkdir('/a');
                await vfs.mkdir('/a/b/c/d', { recursive: true });

                assertEqual('b', (await vfs.readdir('/a')).join(','));
                assertEqual('directory', (await vfs.stat('/a/b/c/d')).type);
                assertEqual(2, (await vfs.stat('/a/b')).rev);
                assertEqual(2, (await vfs.stat('/a/b/c/d')).rev);
                assertEqual(1, (await vfs.stat('/a')).rev);
            });

            itChecked('does nothing for an existing directory with recursive', async ({ vfs }) => {
                await vfs.mkdir('/a/b', { recursive: true });
                await vfs.mkdir('/a/b', { recursive: true });
                await vfs.mkdir('/a', { recursive: true });
                await vfs.mkdir('/', { recursive: true });

                await vfs.writeFile('/a/f', 'x');
                assertEqual(2, (await vfs.stat('/a/f')).rev);
            });

            itChecked('rejects mkdir errors', async ({ vfs }) => {
                await vfs.mkdir('/dir');
                await vfs.writeFile('/file', 'x');

                await assertRejects('EEXIST', '/dir', 'mkdir', () => vfs.mkdir('/dir'));
                await assertRejects('EEXIST', '/', 'mkdir', () => vfs.mkdir('/'));
                await assertRejects('EEXIST', '/file', 'mkdir', () => vfs.mkdir('/file'));
                await assertRejects('ENOENT', '/missing/a', 'mkdir', () => vfs.mkdir('/missing/a'));
                await assertRejects('ENOTDIR', '/file/a', 'mkdir', () => vfs.mkdir('/file/a'));
                await assertRejects('EEXIST', '/file', 'mkdir', () => vfs.mkdir('/file', { recursive: true }));
                await assertRejects('ENOTDIR', '/file/a/b', 'mkdir', () => vfs.mkdir('/file/a/b', { recursive: true }));
            });

            itChecked('lists names in UTF-8 byte order', async ({ vfs }) => {
                // UTF-8 byte order differs from UTF-16 order for U+FFFD and
                // U+1F600: their first bytes are EF and F0, but in UTF-16
                // U+1F600 starts with D83D, which sorts before FFFD.
                const names = [
                    String.fromCodePoint(0x1F600),
                    String.fromCodePoint(0xFFFD),
                    String.fromCodePoint(0xE9),
                    'z',
                    'B',
                    'a',
                ];
                for (const name of names) {
                    await vfs.writeFile(`/${ name }`, name);
                }

                const expected = [ 'B', 'a', 'z', names[2], names[1], names[0] ];
                assertEqual(expected.join(','), (await vfs.readdir('/')).join(','));
            });

            itChecked('lists entries with types', async ({ vfs }) => {
                await vfs.mkdir('/d/sub', { recursive: true });
                await vfs.writeFile('/d/file', 'x');

                const entries = await vfs.readdir('/d', { withFileTypes: true });

                assertEqual(2, entries.length);
                assertEqual('file', entries[0].name);
                assertEqual('file', entries[0].type);
                assertEqual('sub', entries[1].name);
                assertEqual('directory', entries[1].type);
                assertEqual(0, (await vfs.readdir('/d/sub')).length);
            });

            itChecked('rejects readdir errors', async ({ vfs }) => {
                await vfs.writeFile('/file', 'x');

                await assertRejects('ENOENT', '/missing', 'readdir', () => vfs.readdir('/missing'));
                await assertRejects('ENOTDIR', '/file', 'readdir', () => vfs.readdir('/file'));
                await assertRejects('ENOTDIR', '/file/a', 'readdir', () => vfs.readdir('/file/a'));
            });
        });

        describe('rev', ({ it }) => {
            const itChecked = makeItChecked(it, makeSubject);

            itChecked('bumps rev once per mutating call and never for failures or no-ops', async ({ vfs }) => {
                await vfs.writeFile('/a', '1');
                assertEqual(1, (await vfs.stat('/a')).rev);

                await vfs.mkdir('/d');
                assertEqual(2, (await vfs.stat('/d')).rev);

                await vfs.writeFile('/a', '1');
                assertEqual(3, (await vfs.stat('/a')).rev);

                await catchAsyncError(() => vfs.writeFile('/missing/a', 'x'));
                await catchAsyncError(() => vfs.mkdir('/d'));
                await catchAsyncError(() => vfs.mkdir('/a/b', { recursive: true }));
                await vfs.mkdir('/d', { recursive: true });

                await vfs.writeFile('/d/b', '2');
                assertEqual(4, (await vfs.stat('/d/b')).rev);

                // Adding an entry does not stamp the directory's rev.
                assertEqual(2, (await vfs.stat('/d')).rev);
                assertEqual(0, (await vfs.stat('/')).rev);
            });
        });

        describe('rm', ({ it }) => {
            const itChecked = makeItChecked(it, makeSubject);

            itChecked('removes a file and records one tombstone', async ({ vfs }) => {
                await vfs.mkdir('/d');
                await vfs.writeFile('/d/a.txt', 'a');
                const rev = await readRev(vfs);

                await vfs.rm('/d/a.txt');

                await assertRejects('ENOENT', '/d/a.txt', 'stat', () => vfs.stat('/d/a.txt'));
                assertEqual(0, (await vfs.readdir('/d')).length);

                const changes = await vfs.changesSince(rev);
                assertEqual(rev + 1, changes.rev);
                assertEqual(JSON.stringify([ { path: '/d/a.txt', rev: rev + 1 } ]), JSON.stringify(changes.removed));
                assertEqual(0, changes.changed.length);
            });

            itChecked('removes an empty directory without recursive', async ({ vfs }) => {
                await vfs.mkdir('/d');
                await vfs.rm('/d');

                assertEqual(0, (await vfs.readdir('/')).length);
                assertEqual('/d', (await vfs.changesSince(0)).removed[0].path);
            });

            itChecked('removes a subtree with recursive and one tombstone', async ({ vfs }) => {
                await vfs.mkdir('/d/e/f', { recursive: true });
                await vfs.writeFile('/d/a', 'a');
                await vfs.writeFile('/d/e/b', 'b');
                await vfs.writeFile('/d/e/f/c', 'c');
                await vfs.writeFile('/keep', 'k');
                const rev = await readRev(vfs);

                await vfs.rm('/d', { recursive: true });

                assertEqual('keep', (await vfs.readdir('/')).join(','));
                await assertRejects('ENOENT', '/d/e/f/c', 'stat', () => vfs.stat('/d/e/f/c'));

                const changes = await vfs.changesSince(rev);
                assertEqual(1, changes.removed.length);
                assertEqual('/d', changes.removed[0].path);
                assertEqual(rev + 1, changes.rev);
            });

            itChecked('removes a file with recursive', async ({ vfs }) => {
                await vfs.writeFile('/a', 'a');
                await vfs.rm('/a', { recursive: true });

                assertEqual(0, (await vfs.readdir('/')).length);
            });

            itChecked('rejects rm errors without bumping rev', async ({ vfs }) => {
                await vfs.mkdir('/d');
                await vfs.writeFile('/d/a', 'a');
                await vfs.writeFile('/file', 'f');
                const rev = await readRev(vfs);

                await assertRejects('ENOTEMPTY', '/d', 'rm', () => vfs.rm('/d'));
                const root = await assertRejects('EINVAL', '/', 'rm', () => vfs.rm('/'));
                assertEqual('root', root.data.reason);
                await assertRejects('EINVAL', '/', 'rm', () => vfs.rm('/', { recursive: true }));
                await assertRejects('ENOENT', '/missing', 'rm', () => vfs.rm('/missing'));
                await assertRejects('ENOENT', '/missing/a', 'rm', () => vfs.rm('/missing/a', { recursive: true }));
                await assertRejects('ENOTDIR', '/file/a', 'rm', () => vfs.rm('/file/a'));

                const changes = await vfs.changesSince(rev);
                assertEqual(rev, changes.rev);
                assertEqual(0, changes.removed.length);
                assertEqual('a', await vfs.readFile('/d/a', { encoding: 'utf8' }));
            });

            itChecked('lets a removed path be created again', async ({ vfs }) => {
                await vfs.writeFile('/a', 'one');
                await vfs.rm('/a');
                await vfs.mkdir('/a');
                await vfs.writeFile('/a/b', 'two');

                assertEqual('directory', (await vfs.stat('/a')).type);
                assertEqual('two', await vfs.readFile('/a/b', { encoding: 'utf8' }));
            });
        });

        describe('rename', ({ it }) => {
            const itChecked = makeItChecked(it, makeSubject);

            itChecked('renames a file within a directory', async ({ vfs }) => {
                await vfs.mkdir('/d');
                await vfs.writeFile('/d/a', 'a');
                const before = await vfs.stat('/d/a');

                await vfs.rename('/d/a', '/d/b');
                const after = await vfs.stat('/d/b');

                assertEqual('b', (await vfs.readdir('/d')).join(','));
                assertEqual(before.inode, after.inode);
                assertEqual(before.oid, after.oid);
                assertEqual(before.rev + 1, after.rev);
                assertEqual(1, (await vfs.stat('/d')).rev);
            });

            itChecked('moves a file across directories', async ({ vfs }) => {
                await vfs.mkdir('/x');
                await vfs.mkdir('/y');
                await vfs.writeFile('/x/a', 'a');
                const rev = await readRev(vfs);

                await vfs.rename('/x/a', '/y/b');

                assertEqual(0, (await vfs.readdir('/x')).length);
                assertEqual('a', await vfs.readFile('/y/b', { encoding: 'utf8' }));
                assertEqual(1, (await vfs.stat('/x')).rev);
                assertEqual(2, (await vfs.stat('/y')).rev);

                const changes = await vfs.changesSince(rev);
                assertEqual(JSON.stringify([ { path: '/x/a', rev: rev + 1 } ]), JSON.stringify(changes.removed));
                assertEqual(1, changes.changed.length);
                assertEqual('/y/b', changes.changed[0].path);
                assertEqual('file', changes.changed[0].type);
                assertEqual(rev + 1, changes.changed[0].rev);
            });

            itChecked('moves a directory with its descendants and keeps their inodes and revs', async ({ vfs }) => {
                await vfs.mkdir('/src/sub', { recursive: true });
                await vfs.writeFile('/src/sub/a', 'a');
                await vfs.writeFile('/src/b', 'b');
                await vfs.mkdir('/dst');
                const file = await vfs.stat('/src/sub/a');
                const sub = await vfs.stat('/src/sub');
                const rev = await readRev(vfs);

                await vfs.rename('/src', '/dst/moved');

                assertEqual('dst', (await vfs.readdir('/')).join(','));
                assertEqual('b,sub', (await vfs.readdir('/dst/moved')).join(','));

                const movedFile = await vfs.stat('/dst/moved/sub/a');
                assertEqual(file.inode, movedFile.inode);
                assertEqual(file.rev, movedFile.rev);
                assertEqual(sub.rev, (await vfs.stat('/dst/moved/sub')).rev);
                assertEqual(rev + 1, (await vfs.stat('/dst/moved')).rev);

                const changes = await vfs.changesSince(rev);
                assertEqual('/src', changes.removed.map((entry) => entry.path).join(','));
                assertEqual('/dst/moved', changes.changed.map((node) => node.path).join(','));
                assertEqual('directory', changes.changed[0].type);
                assertEqual(null, changes.changed[0].oid);
            });

            itChecked('replaces a destination file', async ({ vfs }) => {
                await vfs.writeFile('/a', 'a');
                await vfs.writeFile('/b', 'b');
                const source = await vfs.stat('/a');
                const rev = await readRev(vfs);

                await vfs.rename('/a', '/b');

                assertEqual('b', (await vfs.readdir('/')).join(','));
                assertEqual('a', await vfs.readFile('/b', { encoding: 'utf8' }));
                assertEqual(source.inode, (await vfs.stat('/b')).inode);

                // The destination still exists, so only the source is a tombstone.
                const changes = await vfs.changesSince(rev);
                assertEqual('/a', changes.removed.map((entry) => entry.path).join(','));
                assertEqual('/b', changes.changed.map((node) => node.path).join(','));
            });

            itChecked('replaces an empty destination directory', async ({ vfs }) => {
                await vfs.mkdir('/a');
                await vfs.writeFile('/a/f', 'f');
                await vfs.mkdir('/b');

                await vfs.rename('/a', '/b');

                assertEqual('b', (await vfs.readdir('/')).join(','));
                assertEqual('f', await vfs.readFile('/b/f', { encoding: 'utf8' }));
            });

            itChecked('rejects destination conflicts', async ({ vfs }) => {
                await vfs.writeFile('/file', 'f');
                await vfs.writeFile('/file2', 'g');
                await vfs.mkdir('/dir');
                await vfs.mkdir('/full');
                await vfs.writeFile('/full/x', 'x');
                await vfs.mkdir('/dir2');
                const rev = await readRev(vfs);

                await assertRenameRejects('EISDIR', '/file', '/dir', () => vfs.rename('/file', '/dir'));
                await assertRenameRejects('ENOTDIR', '/dir', '/file', () => vfs.rename('/dir', '/file'));
                await assertRenameRejects('ENOTEMPTY', '/dir', '/full', () => vfs.rename('/dir', '/full'));
                await assertRenameRejects('EISDIR', '/file', '/full', () => vfs.rename('/file', '/full'));

                assertEqual(rev, await readRev(vfs));
                assertEqual('dir,dir2,file,file2,full', (await vfs.readdir('/')).join(','));
            });

            itChecked('rejects the root and moves into itself', async ({ vfs }) => {
                await vfs.mkdir('/a/b', { recursive: true });

                const fromRoot = await assertRenameRejects('EINVAL', '/', '/x', () => vfs.rename('/', '/x'));
                assertEqual('root', fromRoot.data.reason);
                const toRoot = await assertRenameRejects('EINVAL', '/a', '/', () => vfs.rename('/a', '/'));
                assertEqual('root', toRoot.data.reason);

                const intoSelf = await assertRenameRejects('EINVAL', '/a', '/a/b/c', () => vfs.rename('/a', '/a/b/c'));
                assertEqual('into-self', intoSelf.data.reason);
                await assertRenameRejects('EINVAL', '/a', '/a/c', () => vfs.rename('/a', '/a/c'));

                // A shared name prefix is not containment.
                await vfs.rename('/a', '/ab');
                assertEqual('ab', (await vfs.readdir('/')).join(','));
            });

            itChecked('rejects a missing source or destination parent', async ({ vfs }) => {
                await vfs.writeFile('/a', 'a');
                await vfs.writeFile('/file', 'f');

                await assertRenameRejects('ENOENT', '/missing', '/b', () => vfs.rename('/missing', '/b'));
                await assertRenameRejects('ENOENT', '/missing/a', '/b', () => vfs.rename('/missing/a', '/b'));
                await assertRenameRejects('ENOENT', '/a', '/missing/b', () => vfs.rename('/a', '/missing/b'));
                await assertRenameRejects('ENOTDIR', '/a', '/file/b', () => vfs.rename('/a', '/file/b'));
                await assertRenameRejects('ENOTDIR', '/file/a', '/b', () => vfs.rename('/file/a', '/b'));

                assertEqual('a', await vfs.readFile('/a', { encoding: 'utf8' }));
            });

            itChecked('rejects a bad destination path with both paths', async ({ vfs }) => {
                await vfs.writeFile('/a', 'a');

                const caught = await assertRenameRejects('EINVAL', '/a', '/.git', () => vfs.rename('/a', '/.git'));
                assertEqual('git-directory', caught.data.reason);
            });

            itChecked('does nothing when renaming a path to itself', async ({ vfs }) => {
                await vfs.mkdir('/d');
                await vfs.writeFile('/d/a', 'a');
                const rev = await readRev(vfs);

                await vfs.rename('/d/a', '/d/./a');
                await vfs.rename('/d', '/d/');

                const changes = await vfs.changesSince(rev);
                assertEqual(rev, changes.rev);
                assertEqual(0, changes.removed.length);
                assertEqual(0, changes.changed.length);
                await assertRenameRejects('ENOENT', '/m', '/m', () => vfs.rename('/m', '/m'));
            });
        });

        describe('changesSince', ({ it }) => {
            const itChecked = makeItChecked(it, makeSubject);

            itChecked('reports a scripted sequence in rev order', async ({ vfs }) => {
                await vfs.mkdir('/d');
                await vfs.writeFile('/d/a', 'a');
                await vfs.writeFile('/b', 'b');
                await vfs.writeFile('/d/a', 'a2');
                await vfs.rename('/b', '/d/c');
                await vfs.rm('/d/a');
                await vfs.mkdir('/e');

                const changes = await vfs.changesSince(1);

                assertEqual(7, changes.rev);
                assertEqual(
                    JSON.stringify([ { path: '/b', rev: 5 }, { path: '/d/a', rev: 6 } ]),
                    JSON.stringify(changes.removed),
                );
                assertEqual(
                    '/d/c file 5,/e directory 7',
                    changes.changed.map((node) => `${ node.path } ${ node.type } ${ node.rev }`).join(','),
                );

                const file = changes.changed[0];
                assertEqual((await vfs.stat('/d/c')).oid, file.oid);
                assertEqual(1, file.size);
                assertEqual('isExecutable,oid,path,rev,size,type', Object.keys(file).sort().join(','));
                assertEqual(false, file.isExecutable);
                assertEqual(false, changes.changed[1].isExecutable);
                assertEqual(null, changes.changed[1].oid);
                assertEqual(0, changes.changed[1].size);

                const all = await vfs.changesSince(0);
                assertEqual('/d,/d/c,/e', all.changed.map((node) => node.path).join(','));
            });

            itChecked('reports nothing since the current rev', async ({ vfs }) => {
                await vfs.writeFile('/a', 'a');
                await vfs.rm('/a');
                const rev = await readRev(vfs);

                const changes = await vfs.changesSince(rev);
                assertEqual(rev, changes.rev);
                assertEqual(0, changes.removed.length);
                assertEqual(0, changes.changed.length);
            });

            itChecked('rejects a rev that is not a non-negative integer', async ({ vfs }) => {
                for (const rev of [ -1, 1.5, '1', null, undefined, Number.NaN ]) {
                    const caught = await catchAsyncError(() => vfs.changesSince(rev));
                    assertEqual('TypeError', caught?.name, String(rev));
                }
            });

            itChecked('rebuilds the current tree from any earlier snapshot', async ({ vfs }) => {
                const NAMES = [ 'a', 'b', 'c', 'd' ];
                const nextInt = makeRandom(2);
                const randomPath = () => {
                    const depth = [ 1, 2, 2, 3, 3 ][nextInt(5)];
                    const names = [];
                    for (let i = 0; i < depth; i += 1) {
                        names.push(NAMES[nextInt(NAMES.length)]);
                    }
                    return `/${ names.join('/') }`;
                };

                // Paths that existed at some point. Picking sources from them
                // makes renames and removals hit; stale entries just fail.
                const known = [];
                const pickKnown = () => known[nextInt(known.length)];

                const snapshots = [ { rev: 0, tree: new Map() } ];

                await vfs.mkdir('/a/b/c', { recursive: true });
                await vfs.mkdir('/b/a', { recursive: true });
                for (const path of [ '/a/a', '/a/b/a', '/a/b/c/d', '/b/a/b', '/c' ]) {
                    await vfs.writeFile(path, 'v1');
                }
                known.push(...(await snapshotTree(vfs)).keys());
                snapshots.push({ rev: await readRev(vfs), tree: await snapshotTree(vfs) });

                const successes = { writeFile: 0, mkdir: 0, rename: 0, renameDirectory: 0, rm: 0, rmRecursive: 0 };
                const run = async (method, fn) => {
                    // Many generated operations fail; failures change nothing.
                    if (await catchAsyncError(fn) === null) {
                        successes[method] += 1;
                    }
                };

                for (let step = 1; step <= 200; step += 1) {
                    const choice = nextInt(20);

                    if (choice < 7) {
                        const path = randomPath();
                        // Unique content, so every overwrite changes the oid.
                        const content = `v${ step }`;
                        await run('writeFile', async () => {
                            await vfs.writeFile(path, content);
                            known.push(path);
                        });
                    } else if (choice < 10) {
                        const path = randomPath();
                        const isRecursive = nextInt(2) === 0;
                        await run('mkdir', async () => {
                            await vfs.mkdir(path, { recursive: isRecursive });
                            known.push(path);
                        });
                    } else if (choice < 18) {
                        const from = pickKnown();
                        const to = nextInt(2) === 0 ? `${ pickKnown() }/${ NAMES[nextInt(NAMES.length)] }` : randomPath();
                        await run('rename', async () => {
                            const entries = await catchAsyncError(() => vfs.readdir(from)) === null
                                ? (await vfs.readdir(from)).length
                                : 0;
                            await vfs.rename(from, to);
                            known.push(to);
                            if (entries > 0) {
                                successes.renameDirectory += 1;
                            }
                        });
                    } else {
                        const path = pickKnown();
                        const isRecursive = nextInt(2) === 0;
                        await run(isRecursive ? 'rmRecursive' : 'rm', () => vfs.rm(path, { recursive: isRecursive }));
                    }

                    if (step % 20 === 0) {
                        snapshots.push({ rev: await readRev(vfs), tree: await snapshotTree(vfs) });
                    }
                }

                // Guards against a generator change that stops exercising
                // some operation.
                for (const [ method, count ] of Object.entries(successes)) {
                    assert(count >= 2, `${ method } succeeded ${ count } times`);
                }

                const current = await snapshotTree(vfs);
                for (const snapshot of snapshots) {
                    const changes = await vfs.changesSince(snapshot.rev);
                    const rebuilt = applyChanges(snapshot.tree, changes, current);

                    assertEqual(formatSnapshot(current), formatSnapshot(rebuilt), `from rev ${ snapshot.rev }`);
                }
            }, { timeout: 30000 });
        });

        describe('glob', ({ it }) => {
            const itChecked = makeItChecked(it, makeSubject);

            async function writeFiles(vfs, paths) {
                for (const path of paths) {
                    const parent = path.slice(0, path.lastIndexOf('/')) || '/';
                    await vfs.mkdir(parent, { recursive: true });
                    await vfs.writeFile(path, path);
                }
            }

            async function globPaths(vfs, pattern, options) {
                return (await vfs.glob(pattern, options)).paths.join(' ');
            }

            async function assertBadPattern(vfs, pattern) {
                const caught = await assertRejects('EINVAL', '/', 'glob', () => vfs.glob(pattern));
                assertEqual('bad-pattern', caught.data.reason);
                assertEqual(pattern, caught.data.pattern);
            }

            itChecked('matches *.js at the top level only and **/*.js at any depth', async ({ vfs }) => {
                await writeFiles(vfs, [ '/a.js', '/b.txt', '/src/c.js', '/src/lib/d.js' ]);

                assertEqual('/a.js', await globPaths(vfs, '*.js'));
                assertEqual('/a.js /src/c.js /src/lib/d.js', await globPaths(vfs, '**/*.js'));
            });

            itChecked('matches everything below a directory with a trailing /**', async ({ vfs }) => {
                await writeFiles(vfs, [ '/src/a.js', '/src/lib/b.js', '/srcx/c.js', '/top.js' ]);

                assertEqual('/src/a.js /src/lib/b.js', await globPaths(vfs, 'src/**'));
                assertEqual('/src/a.js /src/lib/b.js /srcx/c.js /top.js', await globPaths(vfs, '**'));
            });

            itChecked('matches zero or more directories with /**/', async ({ vfs }) => {
                await writeFiles(vfs, [ '/a/b', '/a/x/b', '/a/x/y/b', '/a/x/c', '/b' ]);

                assertEqual('/a/b /a/x/b /a/x/y/b', await globPaths(vfs, 'a/**/b'));
            });

            itChecked('never crosses a slash with ?, a class or a negated class', async ({ vfs }) => {
                await writeFiles(vfs, [ '/a/b', '/axb', '/b', '/c', '/d' ]);

                assertEqual('/axb', await globPaths(vfs, 'a?b'));
                assertEqual('/b /c', await globPaths(vfs, '[a-c]'));
                assertEqual('/b /c /d', await globPaths(vfs, '[!a]'));
                assertEqual('/axb', await globPaths(vfs, 'a[!a]b'));
            });

            itChecked('treats a ** that is not between slashes as *', async ({ vfs }) => {
                await writeFiles(vfs, [ '/ab', '/axyb', '/ax/b' ]);

                assertEqual('/ab /axyb', await globPaths(vfs, 'a**b'));
            });

            itChecked('matches an escaped * literally', async ({ vfs }) => {
                await writeFiles(vfs, [ '/a*b', '/axb' ]);

                assertEqual('/a*b', await globPaths(vfs, 'a\\*b'));
            });

            itChecked('ignores a leading slash', async ({ vfs }) => {
                await writeFiles(vfs, [ '/a.js', '/src/b.js' ]);

                assertEqual('/a.js', await globPaths(vfs, '/*.js'));
                assertEqual('/src/b.js', await globPaths(vfs, '/src/*.js'));
            });

            itChecked('counts a name outside the BMP as one character for ?', async ({ vfs }) => {
                await writeFiles(vfs, [ '/\u{1F600}.txt', '/ab.txt' ]);

                assertEqual('/\u{1F600}.txt', await globPaths(vfs, '?.txt'));
            });

            itChecked('matches case-sensitively', async ({ vfs }) => {
                await writeFiles(vfs, [ '/A.js', '/a.js', '/a.JS' ]);

                assertEqual('/a.js', await globPaths(vfs, 'a.js'));
                assertEqual('/A.js /a.js', await globPaths(vfs, '*.js'));
            });

            itChecked('treats braces literally', async ({ vfs }) => {
                await writeFiles(vfs, [ '/a', '/b', '/{a,b}' ]);

                assertEqual('/{a,b}', await globPaths(vfs, '{a,b}'));
            });

            itChecked('matches files only, and nothing in an empty VFS', async ({ vfs }) => {
                const empty = await vfs.glob('**');
                assertEqual(0, empty.paths.length);
                assertEqual(false, empty.truncated);

                await vfs.mkdir('/dir/sub', { recursive: true });
                await vfs.writeFile('/dir/file', 'x');

                assertEqual('/dir/file', await globPaths(vfs, '**'));
                assertEqual('', await globPaths(vfs, 'dir'));
                assertEqual('/dir/file', await globPaths(vfs, 'dir/*'));
            });

            itChecked('returns paths in UTF-8 byte order', async ({ vfs }) => {
                // UTF-16 order would put U+1F600 (a surrogate pair) first.
                await writeFiles(vfs, [ '/\u{1F600}', '/�', '/a' ]);

                assertEqual('/a /� /\u{1F600}', await globPaths(vfs, '*'));
            });

            itChecked('stops at maxResults and says it was truncated', async ({ vfs }) => {
                await writeFiles(vfs, [ '/a.js', '/b.js', '/c.js', '/d.txt' ]);

                const truncated = await vfs.glob('*.js', { maxResults: 2 });
                assertEqual('/a.js /b.js', truncated.paths.join(' '));
                assertEqual(true, truncated.truncated);

                await vfs.rm('/c.js');
                const exact = await vfs.glob('*.js', { maxResults: 2 });
                assertEqual('/a.js /b.js', exact.paths.join(' '));
                assertEqual(false, exact.truncated);
            });

            itChecked('rejects a bad pattern with EINVAL bad-pattern', async ({ vfs }) => {
                await assertBadPattern(vfs, '');
                await assertBadPattern(vfs, '/');
                await assertBadPattern(vfs, '[');
                await assertBadPattern(vfs, 'a\\');
                await assertBadPattern(vfs, 'a'.repeat(4097));

                assertEqual(0, (await vfs.glob('a'.repeat(4096))).paths.length);
            });

            itChecked('matches a many-wildcard pattern without backtracking', async ({ vfs }) => {
                // A regex for this pattern backtracks for minutes on the
                // 200-character name; the matcher is linear in each.
                const pattern = '*a'.repeat(20) + '*b';
                const name = 'a'.repeat(200);
                await writeFiles(vfs, [ `/${ name }`, `/${ name }b` ]);

                const start = Date.now();
                assertEqual(`/${ name }b`, await globPaths(vfs, pattern));
                const elapsed = Date.now() - start;
                assert(elapsed < 1000, `took ${ elapsed } ms`);
            });

            itChecked('rejects a non-string pattern or a bad maxResults with TypeError', async ({ vfs }) => {
                for (const pattern of [ undefined, null, 1, [ '*' ] ]) {
                    const caught = await catchAsyncError(() => vfs.glob(pattern));
                    assertEqual('TypeError', caught?.name, String(pattern));
                }
                for (const maxResults of [ 0, -1, 1.5, '2', null ]) {
                    const caught = await catchAsyncError(() => vfs.glob('*', { maxResults }));
                    assertEqual('TypeError', caught?.name, String(maxResults));
                }
            });
        });

        describe('grep', ({ it }) => {
            const itChecked = makeItChecked(it, makeSubject);

            async function writeFiles(vfs, files) {
                for (const [ path, data ] of Object.entries(files)) {
                    const parent = path.slice(0, path.lastIndexOf('/')) || '/';
                    await vfs.mkdir(parent, { recursive: true });
                    await vfs.writeFile(path, data);
                }
            }

            function formatMatches(result) {
                return result.matches.map(({ path, line, text }) => `${ path }:${ line }:${ text }`).join('\n');
            }

            // Wraps the store's read during one call, so a test sees, or
            // changes, every read that call makes. Resolves the oids read.
            async function withReads(objects, fn, onRead) {
                const read = objects.read;
                const oids = [];
                objects.read = async (oid) => {
                    oids.push(oid);
                    return onRead ? onRead(oid, () => read.call(objects, oid)) : read.call(objects, oid);
                };
                try {
                    return { result: await fn(), oids };
                } finally {
                    objects.read = read;
                }
            }

            async function assertBadPattern(vfs, pattern, options, path = '/') {
                const caught = await assertRejects('EINVAL', path, 'grep', () => vfs.grep(pattern, options));
                assertEqual('bad-pattern', caught.data.reason);
                return caught;
            }

            itChecked('matches a regex, or a literal with fixedStrings, and ignores case on request', async ({ vfs }) => {
                await writeFiles(vfs, { '/a.txt': 'abc\na.c\nABC\nx+y\n' });

                assertEqual('/a.txt:1:abc\n/a.txt:2:a.c', formatMatches(await vfs.grep('a.c')));
                assertEqual('/a.txt:2:a.c', formatMatches(await vfs.grep('a.c', { fixedStrings: true })));
                assertEqual('/a.txt:4:x+y', formatMatches(await vfs.grep('x+y', { fixedStrings: true })));
                assertEqual('', formatMatches(await vfs.grep('.', { fixedStrings: true, path: '/a.txt', glob: 'none' })));
                assertEqual('/a.txt:1:abc\n/a.txt:2:a.c\n/a.txt:3:ABC', formatMatches(await vfs.grep('a.c', { ignoreCase: true })));
                assertEqual('/a.txt:1:abc\n/a.txt:3:ABC', formatMatches(await vfs.grep('ABC', { ignoreCase: true, fixedStrings: true })));
            });

            itChecked('matches only dots with a literal dot', async ({ vfs }) => {
                await writeFiles(vfs, { '/a.txt': 'abc\n.\nx-y [z] (w) {v} |u| /t/ ^s$ \\r\n' });

                assertEqual('/a.txt:2:.', formatMatches(await vfs.grep('.', { fixedStrings: true })));
                assertEqual(1, (await vfs.grep('x-y [z] (w) {v} |u| /t/ ^s$ \\r', { fixedStrings: true })).matches.length);
            });

            itChecked('numbers lines from 1, drops a \\r before \\n, and searches a last line with no newline', async ({ vfs }) => {
                await writeFiles(vfs, { '/a.txt': 'one\r\ntwo\r\n\r\nthree end' });

                assertEqual('/a.txt:1:one\n/a.txt:4:three end', formatMatches(await vfs.grep('(e|end)$')));
                assertEqual('/a.txt:3:', formatMatches(await vfs.grep('^$')));
            });

            itChecked('reads UTF-8 and matches code points with the u flag', async ({ vfs }) => {
                await writeFiles(vfs, { '/a.txt': 'caf\u00E9\nx\u{1F600}y\nxy\n' });

                assertEqual('/a.txt:1:caf\u00E9', formatMatches(await vfs.grep('caf\u00E9')));
                assertEqual('/a.txt:2:x\u{1F600}y', formatMatches(await vfs.grep('^x.y$')));
                assertEqual('/a.txt:2:x\u{1F600}y', formatMatches(await vfs.grep('\\u{1F600}')));
            });

            itChecked('returns files in UTF-8 byte order and lines in file order', async ({ vfs }) => {
                await writeFiles(vfs, {
                    '/\u{1F600}': 'hit\n',
                    '/\uFFFD': 'hit\n',
                    '/b/c': 'hit 1\nmiss\nhit 3\n',
                    '/a': 'hit\n',
                });

                assertEqual('/a:1:hit\n/b/c:1:hit 1\n/b/c:3:hit 3\n/\uFFFD:1:hit\n/\u{1F600}:1:hit', formatMatches(await vfs.grep('hit')));
            });

            itChecked('searches below a directory path or one file, and rejects a missing path', async ({ vfs }) => {
                await writeFiles(vfs, { '/a.txt': 'hit\n', '/src/b.txt': 'hit\n', '/src/lib/c.txt': 'hit\n' });

                assertEqual('/src/b.txt:1:hit\n/src/lib/c.txt:1:hit', formatMatches(await vfs.grep('hit', { path: '/src' })));
                assertEqual('/src/b.txt:1:hit', formatMatches(await vfs.grep('hit', { path: '/src/b.txt' })));
                await assertRejects('ENOENT', '/missing', 'grep', () => vfs.grep('hit', { path: '/missing' }));
                await assertRejects('ENOTDIR', '/a.txt/x', 'grep', () => vfs.grep('hit', { path: '/a.txt/x' }));
            });

            itChecked('filters files by a glob over the root-relative path', async ({ vfs }) => {
                await writeFiles(vfs, { '/a.js': 'hit\n', '/a.txt': 'hit\n', '/src/b.js': 'hit\n', '/src/c.txt': 'hit\n' });

                assertEqual('/a.js:1:hit\n/src/b.js:1:hit', formatMatches(await vfs.grep('hit', { glob: '**/*.js' })));
                assertEqual('/src/b.js:1:hit', formatMatches(await vfs.grep('hit', { path: '/src', glob: 'src/*.js' })));
                assertEqual('', formatMatches(await vfs.grep('hit', { path: '/src', glob: '*.js' })));
            });

            itChecked('filters by a many-wildcard glob without backtracking', async ({ vfs }) => {
                const name = 'a'.repeat(200);
                await writeFiles(vfs, { [`/${ name }`]: 'hit\n', [`/${ name }b`]: 'hit\n' });

                const start = Date.now();
                const result = await vfs.grep('hit', { glob: '*a'.repeat(20) + '*b' });
                const elapsed = Date.now() - start;
                assertEqual(`/${ name }b:1:hit`, formatMatches(result));
                assert(elapsed < 1000, `took ${ elapsed } ms`);
            });

            itChecked('skips a file with a NUL in its first 8,000 bytes and searches one with a later NUL', async ({ vfs }) => {
                const early = textEncoder.encode('hit\n\0\n');
                const late = new Uint8Array(8002);
                late.fill(0x20);
                late.set(textEncoder.encode('hit\n'), 0);
                late[8000] = 0;

                await writeFiles(vfs, { '/early.bin': early, '/late.bin': late });

                assertEqual('/late.bin:1:hit', formatMatches(await vfs.grep('hit')));
            });

            itChecked('skips a file over maxFileBytes without reading its blob', async ({ vfs, objects }) => {
                await writeFiles(vfs, { '/big.txt': 'hit hit hit\n', '/small.txt': 'hit\n' });
                const bigOid = (await vfs.stat('/big.txt')).oid;
                const smallOid = (await vfs.stat('/small.txt')).oid;

                const { result, oids } = await withReads(objects, () => vfs.grep('hit', { maxFileBytes: 4 }));

                assertEqual('/small.txt:1:hit', formatMatches(result));
                assertEqual(false, result.truncated);
                assertEqual(smallOid, oids.join(' '));
                assert(!oids.includes(bigOid), 'the large blob is never read');
            });

            itChecked('stops before the file that would pass maxBytes', async ({ vfs, objects }) => {
                await writeFiles(vfs, { '/a.txt': 'hit\n', '/b.txt': 'hit\n', '/c.txt': 'hit\n' });

                const { result, oids } = await withReads(objects, () => vfs.grep('hit', { maxBytes: 9 }));

                assertEqual('/a.txt:1:hit\n/b.txt:1:hit', formatMatches(result));
                assertEqual(true, result.truncated);
                assertEqual('max-bytes', result.truncatedBy);
                assertEqual(2, oids.length);

                const exact = await vfs.grep('hit', { maxBytes: 12 });
                assertEqual(3, exact.matches.length);
                assertEqual(false, exact.truncated);
                assertEqual(null, exact.truncatedBy);
            });

            itChecked('stops at maxMatches only when another match follows', async ({ vfs }) => {
                await writeFiles(vfs, { '/a.txt': 'hit 1\nhit 2\n', '/b.txt': 'hit 3\n' });

                const below = await vfs.grep('hit', { maxMatches: 4 });
                assertEqual(3, below.matches.length);
                assertEqual(false, below.truncated);

                const at = await vfs.grep('hit', { maxMatches: 3 });
                assertEqual(3, at.matches.length);
                assertEqual(false, at.truncated);
                assertEqual(null, at.truncatedBy);

                const above = await vfs.grep('hit', { maxMatches: 2 });
                assertEqual('/a.txt:1:hit 1\n/a.txt:2:hit 2', formatMatches(above));
                assertEqual(true, above.truncated);
                assertEqual('max-matches', above.truncatedBy);
            });

            itChecked('cuts a long line to 500 code units without splitting a surrogate pair', async ({ vfs }) => {
                const plain = `hit${ 'x'.repeat(600) }`;
                const astral = `hit${ 'x'.repeat(496) }\u{1F600}tail`;
                const exact = `hit${ 'x'.repeat(497) }`;
                await writeFiles(vfs, { '/a.txt': `${ plain }\n${ astral }\n${ exact }\n` });

                const [ first, second, third ] = (await vfs.grep('hit')).matches;

                assertEqual(plain.slice(0, 500), first.text);
                assertEqual(true, first.isTextTruncated);
                assertEqual(499, second.text.length);
                assertEqual(astral.slice(0, 499), second.text);
                assertEqual(true, second.isTextTruncated);
                assertEqual(exact, third.text);
                assertEqual(false, third.isTextTruncated);

                // The whole line is searched, not just the returned text.
                assertEqual(1, (await vfs.grep('tail$')).matches.length);
            });

            itChecked('rejects an invalid regex, an empty pattern, an overlong pattern, or a bad glob', async ({ vfs }) => {
                await vfs.mkdir('/src');

                const invalid = await assertBadPattern(vfs, '(');
                assertEqual('(', invalid.data.pattern);
                assertEqual('SyntaxError', invalid.cause?.name);

                await assertBadPattern(vfs, '\\-');
                await assertBadPattern(vfs, '');
                await assertBadPattern(vfs, 'a'.repeat(4097), { fixedStrings: true });
                await assertBadPattern(vfs, 'a', { glob: '[', path: '/src' }, '/src');
                await assertBadPattern(vfs, 'a', { glob: '' });

                assertEqual(0, (await vfs.grep('a'.repeat(4096))).matches.length);
            });

            itChecked('rejects every bad option with TypeError', async ({ vfs }) => {
                const cases = [
                    [ 1, {} ],
                    [ null, {} ],
                    [ 'a', { path: 1 } ],
                    [ 'a', { glob: 1 } ],
                    [ 'a', { glob: null } ],
                    [ 'a', { ignoreCase: 'yes' } ],
                    [ 'a', { fixedStrings: 1 } ],
                    [ 'a', { maxMatches: 0 } ],
                    [ 'a', { maxMatches: 1.5 } ],
                    [ 'a', { maxBytes: -1 } ],
                    [ 'a', { maxBytes: '1' } ],
                    [ 'a', { maxFileBytes: 0 } ],
                    [ 'a', { maxFileBytes: null } ],
                ];

                for (const [ pattern, options ] of cases) {
                    const caught = await catchAsyncError(() => vfs.grep(pattern, options));
                    assertEqual('TypeError', caught?.name, `${ String(pattern) } ${ JSON.stringify(options) }`);
                }
            });

            itChecked('skips a file whose blob disappears after the listing', async ({ vfs, objects }) => {
                await writeFiles(vfs, { '/a.txt': 'hit\n', '/b.txt': 'hit hit\n', '/c.txt': 'hit\n' });
                const goneOid = (await vfs.stat('/b.txt')).oid;

                const { result } = await withReads(objects, () => vfs.grep('hit'), (oid, read) => (oid === goneOid ? null : read()));

                assertEqual('/a.txt:1:hit\n/c.txt:1:hit', formatMatches(result));
                assertEqual(false, result.truncated);
            });
        });

        describe('concurrency', ({ it }) => {
            const itChecked = makeItChecked(it, makeSubject);

            itChecked('settles two concurrent writes to one new path on one of them', async ({ vfs }) => {
                const results = await Promise.allSettled([
                    vfs.writeFile('/race.txt', 'first\n'),
                    vfs.writeFile('/race.txt', 'second\n'),
                ]);

                assertEqual('fulfilled', results[0].status);
                assertEqual('fulfilled', results[1].status);

                const content = await vfs.readFile('/race.txt', { encoding: 'utf8' });
                assert(content === 'first\n' || content === 'second\n', content);
                assertEqual(1, (await vfs.readdir('/')).length);
            });

            itChecked('keeps the tree sound under concurrent writes, mkdirs, renames and removals', async ({ vfs }) => {
                await vfs.mkdir('/a');
                await vfs.mkdir('/b');

                const calls = [];
                for (let i = 0; i < 8; i += 1) {
                    calls.push(vfs.writeFile(`/a/f${ i }`, `${ i }`));
                    calls.push(vfs.mkdir(`/b/d${ i % 3 }/e`, { recursive: true }));
                    calls.push(vfs.rename(`/a/f${ i }`, `/b/f${ i }`));
                    calls.push(vfs.rename('/b/d0', `/a/d${ i }`));
                    calls.push(vfs.rm(`/b/d${ i % 3 }`, { recursive: true }));
                }
                const results = await Promise.allSettled(calls);

                // Any interleaving is acceptable; only VfsErrors may fail.
                for (const result of results) {
                    if (result.status === 'rejected') {
                        assertEqual('VfsError', result.reason.name, result.reason.message);
                    }
                }
                assert(results.some((result) => result.status === 'fulfilled'), 'some calls succeed');
            });
        });
    });
}
