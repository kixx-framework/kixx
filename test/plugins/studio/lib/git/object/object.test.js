import { Buffer } from 'node:buffer';
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { OBJECT_TYPES, EMPTY_TREE_OID, wrapObject, hashObject } from '../../../../../../plugins/studio/lib/git/object/object.js';
import { encodeUtf8, toHex } from '../../../../../../plugins/studio/lib/git/bytes/bytes.js';
import { runGit } from '../../../helpers/git-fixtures.js';


async function gitHashObject(type, data) {
    const { stdout } = await runGit([ 'hash-object', '-t', type, '--stdin' ], { input: data });
    return Buffer.from(stdout).toString('utf8').trim();
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('git/object/object', ({ describe }) => {

    describe('wrapObject()', ({ it }) => {
        it('prefixes the type, length and NUL', () => {
            assertEqual(toHex(encodeUtf8('blob 3\0abc')), toHex(wrapObject('blob', encodeUtf8('abc'))));
        });

        it('uses the byte length, not the character length', () => {
            assertEqual(toHex(encodeUtf8('blob 2\0é')), toHex(wrapObject('blob', encodeUtf8('é'))));
        });

        it('throws InvalidArgument for an unknown type', () => {
            const caught = catchError(() => wrapObject('blub', new Uint8Array(0)));
            assert(caught, 'expected an error to be thrown');
            assertEqual('GitError', caught.name);
            assertEqual('InvalidArgument', caught.code);
        });

        it('lists the four object types', () => {
            assertEqual('blob,tree,commit,tag', OBJECT_TYPES.join(','));
        });
    });

    describe('hashObject() matches git hash-object', ({ it }) => {
        const blobs = [
            { label: 'the empty blob', bytes: new Uint8Array(0) },
            { label: 'a text blob', bytes: encodeUtf8('hello\n') },
            { label: 'a binary blob', bytes: new Uint8Array(1024).map((_value, index) => (index * 37) & 0xff) },
            { label: 'a non-ASCII UTF-8 blob', bytes: encodeUtf8('naïve 日本語 \u{1F600}\n') },
        ];

        for (const { label, bytes } of blobs) {
            it(`for ${ label }`, async () => {
                assertEqual(await gitHashObject('blob', bytes), await hashObject('blob', bytes));
            });
        }

        it('for the well-known empty blob oid', async () => {
            assertEqual('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391', await hashObject('blob', new Uint8Array(0)));
        });

        it('for a tree', async () => {
            // hash-object without --literally also validates the tree format.
            const tree = Buffer.concat([
                Buffer.from('100644 a.txt\0'),
                Buffer.from('ce013625030ba8dba906f756967f9e9ca394464a', 'hex'),
            ]);
            assertEqual(await gitHashObject('tree', tree), await hashObject('tree', new Uint8Array(tree)));
        });

        it('for a commit', async () => {
            const commit = encodeUtf8([
                `tree ${ EMPTY_TREE_OID }`,
                'author A U Thor <author@example.com> 1700000000 +0000',
                'committer A U Thor <author@example.com> 1700000000 +0000',
                '',
                'Message',
                '',
            ].join('\n'));
            assertEqual(await gitHashObject('commit', commit), await hashObject('commit', commit));
        });

        it('for the empty tree', async () => {
            assertEqual(EMPTY_TREE_OID, await hashObject('tree', new Uint8Array(0)));
        });
    });
}, { timeout: 20000 });
