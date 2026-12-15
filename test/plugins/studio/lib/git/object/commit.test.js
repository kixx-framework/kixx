import { Buffer } from 'node:buffer';
import fsp from 'node:fs/promises';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { parseCommit, serializeCommit, formatTimezone } from '../../../../../../plugins/studio/lib/git/object/commit.js';
import { hashObject } from '../../../../../../plugins/studio/lib/git/object/object.js';
import { encodeUtf8 } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';
import {
    makeScratchDirectory,
    runGit,
    createBareRepo,
    pushOtherWriterCommit,
    catFile,
    revParse,
} from '../../../helpers/git-fixtures.js';


function toText(bytes) {
    return Buffer.from(bytes).toString('utf8');
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

function assertInvalidCommit(text) {
    const caught = catchError(() => parseCommit(encodeUtf8(text)));
    assert(caught, 'expected a ParseError');
    assertEqual('GitError', caught.name);
    assertEqual('ParseError', caught.code);
    assertEqual('invalid-commit', caught.data.reason);
}


describe('git/object/commit', ({ before, after, it, describe }) => {
    let scratch;
    let repo;
    let secondOid;

    before(async () => {
        scratch = await makeScratchDirectory('commit-');
        repo = await createBareRepo(scratch, 'fixture', {
            files: { 'a.txt': 'a\n' },
            message: 'First',
            date: '1700000000 +0000',
        });
        secondOid = await pushOtherWriterCommit(repo.gitDir, {
            files: { 'b.txt': 'b\n' },
            message: 'Second\n\nWith a body.',
            date: '1700000100 +0530',
        });
    });

    after(async () => {
        await fsp.rm(scratch, { recursive: true, force: true });
    });

    describe('parseCommit() on real-git commits', ({ it }) => {
        it('extracts the tree, parents, identities and message', async () => {
            const { data } = await catFile(repo.gitDir, secondOid);
            const commit = parseCommit(data);

            assertEqual(await revParse(repo.gitDir, `${ secondOid }^{tree}`), commit.tree);
            assertEqual(repo.headOid, commit.parents.join(','));
            assertEqual('Fixture Author', commit.author.name);
            assertEqual('author@example.com', commit.author.email);
            assertEqual(1700000100, commit.author.timestamp);
            assertEqual('+0530', commit.author.timezone);
            assertEqual('Fixture Committer', commit.committer.name);
            assertEqual('Second\n\nWith a body.\n', commit.message);
        });

        it('returns no parents for a root commit', async () => {
            const { data } = await catFile(repo.gitDir, repo.headOid);
            const commit = parseCommit(data);

            assertEqual(0, commit.parents.length);
            assertEqual('First\n', commit.message);
        });
    });

    describe('parseCommit() on a hand-written commit', ({ it }) => {
        it('skips gpgsig and encoding headers and keeps -0000', async () => {
            const treeOid = await revParse(repo.gitDir, `${ repo.headOid }^{tree}`);
            const text = [
                `tree ${ treeOid }`,
                `parent ${ repo.headOid }`,
                `parent ${ secondOid }`,
                'author Ada Lovelace <ada@example.com> 1700000000 -0000',
                'committer Grace Hopper <grace@example.com> 1700000200 -0700',
                'encoding ISO-8859-1',
                'gpgsig -----BEGIN PGP SIGNATURE-----',
                ' ',
                ' iQEzBAABCAAdFiEEfakefakefakefakefakefakefake',
                ' =abcd',
                ' -----END PGP SIGNATURE-----',
                '',
                'Merge two lines',
                '',
                'Body text.',
                '',
            ].join('\n');

            // hash-object without --literally validates the commit format.
            const { stdout } = await runGit(
                [ '--git-dir', repo.gitDir, 'hash-object', '-w', '-t', 'commit', '--stdin' ],
                { input: text },
            );
            const oid = toText(stdout).trim();
            const { data } = await catFile(repo.gitDir, oid);
            const commit = parseCommit(data);

            assertEqual(treeOid, commit.tree);
            assertEqual(`${ repo.headOid },${ secondOid }`, commit.parents.join(','));
            assertEqual('Ada Lovelace', commit.author.name);
            assertEqual('-0000', commit.author.timezone);
            assertEqual('Grace Hopper', commit.committer.name);
            assertEqual(1700000200, commit.committer.timestamp);
            assertEqual('-0700', commit.committer.timezone);
            assertEqual('Merge two lines\n\nBody text.\n', commit.message);
        });
    });

    describe('serializeCommit()', ({ it }) => {
        it('matches git commit-tree for the same inputs', async () => {
            const treeOid = await revParse(repo.gitDir, `${ secondOid }^{tree}`);
            const { stdout } = await runGit(
                [ '--git-dir', repo.gitDir, 'commit-tree', treeOid, '-p', secondOid, '-m', 'Built from parts' ],
                {
                    env: {
                        GIT_AUTHOR_NAME: 'Ada Lovelace',
                        GIT_AUTHOR_EMAIL: 'ada@example.com',
                        GIT_AUTHOR_DATE: '1700000000 +0530',
                        GIT_COMMITTER_NAME: 'Grace Hopper',
                        GIT_COMMITTER_EMAIL: 'grace@example.com',
                        GIT_COMMITTER_DATE: '1700000300 -0700',
                    },
                },
            );

            const bytes = serializeCommit({
                tree: treeOid,
                parents: [ secondOid ],
                author: { name: 'Ada Lovelace', email: 'ada@example.com', timestamp: 1700000000, timezone: formatTimezone(330) },
                committer: { name: 'Grace Hopper', email: 'grace@example.com', timestamp: 1700000300, timezone: formatTimezone(-420) },
                // git commit-tree -m appends a newline.
                message: 'Built from parts\n',
            });

            assertEqual(toText(stdout).trim(), await hashObject('commit', bytes));
        });

        it('round-trips through parseCommit()', () => {
            const commit = {
                tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
                parents: [],
                author: { name: 'A', email: 'a@example.com', timestamp: 1, timezone: '+0000' },
                committer: { name: 'B', email: 'b@example.com', timestamp: 2, timezone: '-0000' },
                message: 'Hi\n',
            };
            const parsed = parseCommit(serializeCommit(commit));

            assertEqual(JSON.stringify(commit), JSON.stringify(parsed));
        });
    });

    describe('formatTimezone()', ({ it }) => {
        it('formats offsets as +hhmm or -hhmm', () => {
            assertEqual('+0000', formatTimezone(0));
            assertEqual('+0530', formatTimezone(330));
            assertEqual('-0700', formatTimezone(-420));
            assertEqual('-0030', formatTimezone(-30));
            assertEqual('+1400', formatTimezone(840));
        });
    });

    describe('parseCommit() rejects malformed input', ({ it }) => {
        const tree = 'tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904';
        const author = 'author A <a@example.com> 1 +0000';
        const committer = 'committer A <a@example.com> 1 +0000';

        it('rejects a missing tree, author or committer', () => {
            assertInvalidCommit(`${ author }\n${ committer }\n\nm`);
            assertInvalidCommit(`${ tree }\n${ committer }\n\nm`);
            assertInvalidCommit(`${ tree }\n${ author }\n\nm`);
        });

        it('rejects a malformed tree or parent oid', () => {
            assertInvalidCommit(`tree abc\n${ author }\n${ committer }\n\nm`);
            assertInvalidCommit(`${ tree }\nparent xyz\n${ author }\n${ committer }\n\nm`);
        });

        it('rejects a malformed identity', () => {
            assertInvalidCommit(`${ tree }\nauthor A a@example.com 1 +0000\n${ committer }\n\nm`);
            assertInvalidCommit(`${ tree }\n${ author }\ncommitter A <a@example.com> 1 0000\n\nm`);
        });
    });

    it('formats a commit with no parents and an empty message', () => {
        const bytes = serializeCommit({
            tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
            parents: [],
            author: { name: 'A', email: 'a@example.com', timestamp: 1, timezone: '+0000' },
            committer: { name: 'A', email: 'a@example.com', timestamp: 1, timezone: '+0000' },
            message: '',
        });
        assertEqual(
            'tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor A <a@example.com> 1 +0000\ncommitter A <a@example.com> 1 +0000\n\n',
            toText(bytes),
        );
    });
}, { timeout: 20000 });
