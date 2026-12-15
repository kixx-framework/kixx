import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import zlib from 'node:zlib';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from 'kixx-assert';
import { startGitServer } from './git-server.js';
import {
    makeScratchDirectory,
    runGit,
    createBareRepo,
    pushOtherWriterCommit,
    readAllObjects,
    catFile,
    revParse,
    fsckStrict,
} from './git-fixtures.js';


const SEED_FILES = {
    'README.md': '# Fixture\n',
    'src/a.txt': 'alpha\n',
    'src/nested/b.txt': 'bravo\n',
};

function toText(bytes) {
    return Buffer.from(bytes).toString('utf8');
}

async function listTreePaths(gitDir, rev) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'ls-tree', '-r', '--name-only', rev ]);
    return toText(stdout).trim().split('\n').filter(Boolean);
}


describe('test/plugins/studio/helpers/git-server', ({ before, after, it, describe }) => {
    let scratch;
    let server;
    let fixture;

    before(async () => {
        scratch = await makeScratchDirectory('git-server-');
        const root = path.join(scratch, 'repos');
        await fsp.mkdir(root);

        fixture = await createBareRepo(root, 'fixture', { files: SEED_FILES });
        server = await startGitServer({ root });
    });

    after(async () => {
        if (server) {
            await server.close();
        }
        if (scratch) {
            await fsp.rm(scratch, { recursive: true, force: true });
        }
    });

    it('serves on a random localhost port', () => {
        assert(server.port > 0);
        assertEqual(`http://127.0.0.1:${ server.port }`, server.url);
    });

    it('clones with real git over HTTP', async () => {
        const cloneDir = path.join(scratch, 'clone-read');
        await runGit([ 'clone', '-q', `${ server.url }/fixture.git`, cloneDir ]);

        for (const [ filepath, content ] of Object.entries(SEED_FILES)) {
            assertEqual(content, await fsp.readFile(path.join(cloneDir, filepath), 'utf8'));
        }
        assertEqual(fixture.headOid, toText((await runGit([ 'rev-parse', 'HEAD' ], { cwd: cloneDir })).stdout).trim());
    });

    it('returns 404 for a missing repository', async () => {
        const response = await fetch(`${ server.url }/missing.git/info/refs?service=git-upload-pack`);
        await response.arrayBuffer();
        assertEqual(404, response.status);
    });

    it('serves concurrent info/refs requests', async () => {
        const url = `${ server.url }/fixture.git/info/refs?service=git-upload-pack`;
        const responses = await Promise.all([ fetch(url), fetch(url) ]);

        for (const response of responses) {
            assertEqual(200, response.status);
            assertEqual('application/x-git-upload-pack-advertisement', response.headers.get('content-type'));
            assertMatches(/^001e# service=git-upload-pack\n0000/, await response.text());
        }
    });

    it('accepts a gzip-encoded upload-pack request body', async () => {
        // Real git gzips larger negotiation requests; the backend must be
        // told the encoding to inflate them.
        const request = `0032want ${ fixture.headOid }\n00000009done\n`;
        const response = await fetch(`${ server.url }/fixture.git/git-upload-pack`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-git-upload-pack-request',
                'Content-Encoding': 'gzip',
            },
            body: zlib.gzipSync(request),
        });
        const body = Buffer.from(await response.arrayBuffer());

        assertEqual(200, response.status);
        assertEqual('0008NAK\n', body.subarray(0, 8).toString('latin1'));
        assertEqual('PACK', body.subarray(8, 12).toString('latin1'));
    });

    it('does not crash on a malformed request path', async () => {
        const response = await fetch(`${ server.url }/%E0%A4%A.git/info/refs`);
        await response.arrayBuffer();
        assertEqual(500, response.status);

        const followUp = await fetch(`${ server.url }/fixture.git/info/refs?service=git-upload-pack`);
        await followUp.arrayBuffer();
        assertEqual(200, followUp.status);
    });

    describe('pushing with real git', ({ before, it }) => {
        let pushDir;

        before(async () => {
            pushDir = path.join(scratch, 'clone-push');
            await runGit([ 'clone', '-q', `${ server.url }/fixture.git`, pushDir ]);
        });

        it('accepts a pushed commit and passes fsck --strict', async () => {
            await fsp.writeFile(path.join(pushDir, 'pushed.txt'), 'pushed\n');
            await runGit([ 'add', '-A' ], { cwd: pushDir });
            await runGit([ 'commit', '-q', '-m', 'Push over HTTP' ], { cwd: pushDir });
            await runGit([ 'push', '-q', 'origin', 'HEAD:refs/heads/main' ], { cwd: pushDir });

            const localHead = toText((await runGit([ 'rev-parse', 'HEAD' ], { cwd: pushDir })).stdout).trim();
            assertEqual(localHead, await revParse(fixture.gitDir, 'main'));
            await fsckStrict(fixture.gitDir);
        });

        it('accepts a push larger than http.postBuffer (chunked request body)', async () => {
            // 3 MB of incompressible data forces git to send a chunked POST
            // with no Content-Length.
            await fsp.writeFile(path.join(pushDir, 'large.bin'), randomBytes(3 * 1024 * 1024));
            await runGit([ 'add', '-A' ], { cwd: pushDir });
            await runGit([ 'commit', '-q', '-m', 'Large push' ], { cwd: pushDir });
            await runGit([ 'push', '-q', 'origin', 'HEAD:refs/heads/main' ], { cwd: pushDir });

            const localHead = toText((await runGit([ 'rev-parse', 'HEAD' ], { cwd: pushDir })).stdout).trim();
            assertEqual(localHead, await revParse(fixture.gitDir, 'main'));
            await fsckStrict(fixture.gitDir);
        });
    });

    describe('fixture helpers', ({ before, it }) => {
        let repo;

        before(async () => {
            repo = await createBareRepo(path.join(scratch, 'repos'), 'helpers', {
                files: SEED_FILES,
                date: '1700000000 +0000',
            });
        });

        it('creates reproducible commits when a date is given', async () => {
            const again = await createBareRepo(path.join(scratch, 'repos'), 'helpers-again', {
                files: SEED_FILES,
                date: '1700000000 +0000',
            });
            assertEqual(repo.headOid, again.headOid);
        });

        it('pushOtherWriterCommit advances the branch with edits and deletes', async () => {
            const newTip = await pushOtherWriterCommit(repo.gitDir, {
                files: { 'src/a.txt': 'alpha 2\n', 'added/c.txt': 'charlie\n' },
                deletes: [ 'src/nested' ],
                message: 'Other writer',
            });

            assert(newTip !== repo.headOid);
            assertEqual(newTip, await revParse(repo.gitDir, 'main'));
            assertEqual(repo.headOid, await revParse(repo.gitDir, 'main~1'));

            const paths = await listTreePaths(repo.gitDir, 'main');
            assertEqual('README.md,added/c.txt,src/a.txt', paths.join(','));

            const blob = await catFile(repo.gitDir, 'main:src/a.txt');
            assertEqual('blob', blob.type);
            assertEqual('alpha 2\n', toText(blob.data));
        });

        it('readAllObjects returns every object in the repository', async () => {
            const objects = await readAllObjects(repo.gitDir);
            const { stdout } = await runGit([ '--git-dir', repo.gitDir, 'rev-list', '--objects', '--all' ]);
            const expected = toText(stdout).trim().split('\n').map((line) => line.slice(0, 40)).sort();

            assertEqual(expected.join(','), objects.map((object) => object.oid).sort().join(','));

            const commit = objects.find((object) => object.oid === repo.headOid);
            assertEqual('commit', commit.type);
            assertMatches(/^tree [0-9a-f]{40}\n/, toText(commit.data));
        });

        it('fsckStrict rejects a repository with a broken object', async () => {
            const brokenRoot = path.join(scratch, 'broken');
            await fsp.mkdir(brokenRoot);
            await runGit([ 'init', '-q', '--bare', '-b', 'main', path.join(brokenRoot, 'x.git') ]);

            // A zero-padded tree mode is the classic strict-fsck failure.
            const blobOid = toText((await runGit(
                [ '--git-dir', path.join(brokenRoot, 'x.git'), 'hash-object', '-w', '--stdin' ],
                { input: 'x\n' },
            )).stdout).trim();
            const treeBytes = Buffer.concat([ Buffer.from('040000 dir\0'), Buffer.from(blobOid, 'hex') ]);
            const treeOid = toText((await runGit(
                [ '--git-dir', path.join(brokenRoot, 'x.git'), 'hash-object', '-w', '-t', 'tree', '--literally', '--stdin' ],
                { input: treeBytes },
            )).stdout).trim();
            await runGit([ '--git-dir', path.join(brokenRoot, 'x.git'), 'update-ref', 'refs/heads/main',
                toText((await runGit(
                    [ '--git-dir', path.join(brokenRoot, 'x.git'), 'commit-tree', treeOid, '-m', 'broken' ],
                )).stdout).trim() ]);

            let caught = null;
            try {
                await fsckStrict(path.join(brokenRoot, 'x.git'));
            } catch (error) {
                caught = error;
            }
            assert(caught, 'expected fsckStrict to reject');
        });
    });
}, { timeout: 20000 });
