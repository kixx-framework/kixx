import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';
import { createBareRepo, makeScratchDirectory, pushOtherWriterCommit, runGit } from './git-fixtures.js';


const FIXED_DATE = '1700000000 +0000';
const GITLINK_OID = 'd'.repeat(40);
const OTHER_GITLINK_OID = 'e'.repeat(40);

// `<mode> <type> <path>` per entry, sorted by path, oids left out except for
// gitlinks (whose oid is the fixture input).
async function listModes(gitDir, rev) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'ls-tree', '-r', rev ]);
    return Buffer.from(stdout).toString('utf8').trim().split('\n').map((line) => {
        const [ meta, entryPath ] = line.split('\t');
        const [ mode, type, oid ] = meta.split(' ');
        return type === 'commit' ? `${ mode } ${ type } ${ oid } ${ entryPath }` : `${ mode } ${ type } ${ entryPath }`;
    });
}

async function readBlob(gitDir, rev) {
    const { stdout } = await runGit([ '--git-dir', gitDir, 'cat-file', 'blob', rev ]);
    return Buffer.from(stdout).toString('utf8');
}


describe('test/plugins/studio/helpers/git-fixtures', ({ before, after, it }) => {
    let scratch;

    before(async () => {
        scratch = await makeScratchDirectory('git-fixtures-');
    });

    after(async () => {
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    it('creates executable, symlink and gitlink entries with their modes', async () => {
        const { gitDir } = await createBareRepo(scratch, 'modes', {
            files: {
                'plain.txt': 'plain\n',
                'bin/run.sh': { content: '#!/bin/sh\n', isExecutable: true },
                'link': { symlink: 'plain.txt' },
            },
            gitlinks: { 'vendor/sub': GITLINK_OID },
            date: FIXED_DATE,
        });

        assertEqual([
            '100755 blob bin/run.sh',
            '120000 blob link',
            '100644 blob plain.txt',
            `160000 commit ${ GITLINK_OID } vendor/sub`,
        ].join('\n'), (await listModes(gitDir, 'main')).join('\n'));
        assertEqual('plain.txt', await readBlob(gitDir, 'main:link'));
    }, { timeout: 10000 });

    it('lets another writer add an executable, a symlink and a gitlink', async () => {
        const { gitDir } = await createBareRepo(scratch, 'other-modes', {
            files: { 'a.txt': 'a\n', 'tool.sh': { content: 'echo\n', isExecutable: true } },
            date: FIXED_DATE,
        });

        await pushOtherWriterCommit(gitDir, {
            files: {
                'b.sh': { content: 'echo b\n', isExecutable: true },
                'to-a': { symlink: 'a.txt' },
            },
            gitlinks: { 'mod': OTHER_GITLINK_OID },
            date: FIXED_DATE,
        });

        assertEqual([
            '100644 blob a.txt',
            '100755 blob b.sh',
            `160000 commit ${ OTHER_GITLINK_OID } mod`,
            '120000 blob to-a',
            '100755 blob tool.sh',
        ].join('\n'), (await listModes(gitDir, 'main')).join('\n'));
    }, { timeout: 10000 });
});
