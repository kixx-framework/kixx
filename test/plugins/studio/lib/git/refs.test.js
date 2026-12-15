import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import {
    assertValidRefName,
    branchRef,
    remoteBranchRef,
    resolveRef,
    readShallowOids,
    addShallowOid,
    removeShallowOid,
} from '../../../../../plugins/studio/lib/git/refs.js';
import { createMemoryRefStore } from '../../../../../plugins/studio/lib/git/stores/memory-stores.js';


const OID_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OID_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function assertGitError(code, caught) {
    assert(caught, `expected a ${ code } error`);
    assertEqual('GitError', caught.name);
    assertEqual(code, caught.code);
}


describe('git/refs', ({ describe }) => {
    describe('assertValidRefName', ({ it }) => {
        it('accepts valid names', () => {
            for (const name of [ 'HEAD', 'refs/heads/main', 'refs/heads/feature/x', 'refs/remotes/origin/a-b_c.d' ]) {
                assertEqual(null, catchError(() => assertValidRefName(name)), name);
            }
        });

        it('rejects each forbidden form with InvalidArgument', () => {
            const invalid = [
                '',
                '@',
                'refs/heads/a..b',
                'refs/heads/a\x01b',
                'refs/heads/a\x7fb',
                'refs/heads/a b',
                'refs/heads/a~b',
                'refs/heads/a^b',
                'refs/heads/a:b',
                'refs/heads/a?b',
                'refs/heads/a*b',
                'refs/heads/a[b',
                'refs/heads/a\\b',
                'refs/heads/a@{b',
                '/refs/heads/main',
                '-refs/heads/main',
                'refs/heads/main/',
                'refs/heads/main.',
                'refs/heads/main.lock',
                'refs/heads/x.lock/y',
                'refs//heads/main',
                'refs/heads/.hidden',
            ];

            for (const name of invalid) {
                assertGitError('InvalidArgument', catchError(() => assertValidRefName(name)));
            }
        });
    });

    describe('branch ref names', ({ it }) => {
        it('builds local and remote-tracking names', () => {
            assertEqual('refs/heads/main', branchRef('main'));
            assertEqual('refs/remotes/origin/feature/x', remoteBranchRef('feature/x'));
        });

        it('rejects an invalid branch', () => {
            assertGitError('InvalidArgument', catchError(() => branchRef('a..b')));
            assertGitError('InvalidArgument', catchError(() => remoteBranchRef('')));
        });
    });

    describe('resolveRef', ({ it }) => {
        it('follows HEAD to a branch', async () => {
            const refs = createMemoryRefStore();
            await refs.update('refs/heads/main', OID_A, null);
            await refs.update('HEAD', 'ref: refs/heads/main', null);

            assertEqual(OID_A, await resolveRef(refs, 'HEAD'));
            assertEqual(OID_A, await resolveRef(refs, 'refs/heads/main'));
        });

        it('returns null for a missing ref and a dangling symref', async () => {
            const refs = createMemoryRefStore();
            await refs.update('HEAD', 'ref: refs/heads/main', null);

            assertEqual(null, await resolveRef(refs, 'refs/heads/other'));
            assertEqual(null, await resolveRef(refs, 'HEAD'));
        });

        it('follows five levels and stops beyond with InvalidRef', async () => {
            const refs = createMemoryRefStore();
            await refs.update('refs/x/5', OID_A, null);
            for (let i = 0; i < 5; i += 1) {
                await refs.update(`refs/x/${ i }`, `ref: refs/x/${ i + 1 }`, null);
            }

            assertEqual(OID_A, await resolveRef(refs, 'refs/x/0'));

            await refs.update('refs/x/deep', 'ref: refs/x/0', null);
            assertGitError('InvalidRef', await catchAsyncError(() => resolveRef(refs, 'refs/x/deep')));
        });

        it('stops on a symref loop with InvalidRef', async () => {
            const refs = createMemoryRefStore();
            await refs.update('refs/a', 'ref: refs/b', null);
            await refs.update('refs/b', 'ref: refs/a', null);

            assertGitError('InvalidRef', await catchAsyncError(() => resolveRef(refs, 'refs/a')));
        });

        it('rejects a malformed value with InvalidRef', async () => {
            const refs = createMemoryRefStore();
            await refs.update('refs/heads/main', 'not-an-oid', null);

            assertGitError('InvalidRef', await catchAsyncError(() => resolveRef(refs, 'refs/heads/main')));
        });
    });

    describe('shallow record', ({ it }) => {
        it('adds, lists and removes oids', async () => {
            const refs = createMemoryRefStore();

            await addShallowOid(refs, OID_B);
            await addShallowOid(refs, OID_A);
            await addShallowOid(refs, OID_A);
            assertEqual(JSON.stringify([ OID_A, OID_B ]), JSON.stringify(await readShallowOids(refs)));

            await removeShallowOid(refs, OID_A);
            await removeShallowOid(refs, OID_A);
            assertEqual(JSON.stringify([ OID_B ]), JSON.stringify(await readShallowOids(refs)));
        });

        it('never appears in a refs/ listing', async () => {
            const refs = createMemoryRefStore();
            await refs.update('refs/heads/main', OID_A, null);
            await addShallowOid(refs, OID_A);

            const names = (await refs.list('refs/')).map((entry) => entry.name);
            assertEqual(JSON.stringify([ 'refs/heads/main' ]), JSON.stringify(names));
        });

        it('rejects a malformed oid', async () => {
            const refs = createMemoryRefStore();
            assertGitError('InvalidArgument', await catchAsyncError(() => addShallowOid(refs, 'xyz')));
            assertGitError('InvalidArgument', await catchAsyncError(() => removeShallowOid(refs, 'xyz')));
        });
    });
});
