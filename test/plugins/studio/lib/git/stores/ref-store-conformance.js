/**
 * Shared RefStore contract tests. Every RefStore implementation runs this
 * suite from inside its own top-level `describe`.
 * @module test/plugins/studio/lib/git/stores/ref-store-conformance
 */

import { assertEqual } from 'kixx-assert';


const OID_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OID_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const OID_C = 'cccccccccccccccccccccccccccccccccccccccc';

/**
 * @param {Function} describe - The enclosing `describe` handle
 * @param {function(): Promise<RefStore>|RefStore} makeStore - Returns a new,
 *   empty store
 */
export function refStoreConformance(describe, makeStore) {
    describe('RefStore conformance', ({ it }) => {
        it('reads a missing ref as null', async () => {
            const store = await makeStore();
            assertEqual(null, await store.read('refs/heads/main'));
        });

        it('creates a ref when expected is null', async () => {
            const store = await makeStore();

            assertEqual(true, await store.update('refs/heads/main', OID_A, null));
            assertEqual(OID_A, await store.read('refs/heads/main'));
        });

        it('refuses to create a ref that already exists', async () => {
            const store = await makeStore();
            await store.update('refs/heads/main', OID_A, null);

            assertEqual(false, await store.update('refs/heads/main', OID_B, null));
            assertEqual(OID_A, await store.read('refs/heads/main'));
        });

        it('updates when expected matches', async () => {
            const store = await makeStore();
            await store.update('refs/heads/main', OID_A, null);

            assertEqual(true, await store.update('refs/heads/main', OID_B, OID_A));
            assertEqual(OID_B, await store.read('refs/heads/main'));
        });

        it('refuses an update when expected does not match', async () => {
            const store = await makeStore();
            await store.update('refs/heads/main', OID_A, null);

            assertEqual(false, await store.update('refs/heads/main', OID_C, OID_B));
            assertEqual(OID_A, await store.read('refs/heads/main'));
        });

        it('refuses an update with a non-null expected on a missing ref', async () => {
            const store = await makeStore();

            assertEqual(false, await store.update('refs/heads/main', OID_B, OID_A));
            assertEqual(null, await store.read('refs/heads/main'));
        });

        it('stores symbolic values raw', async () => {
            const store = await makeStore();
            await store.update('HEAD', 'ref: refs/heads/main', null);

            assertEqual('ref: refs/heads/main', await store.read('HEAD'));
        });

        it('lists by prefix, respecting boundaries, sorted by name', async () => {
            const store = await makeStore();
            await store.update('refs/heads/zeta', OID_A, null);
            await store.update('refs/headsx', OID_B, null);
            await store.update('refs/heads/alpha', OID_B, null);
            await store.update('refs/heads/Beta', OID_C, null);
            await store.update('HEAD', 'ref: refs/heads/alpha', null);

            const entries = await store.list('refs/heads/');

            assertEqual(
                JSON.stringify([
                    { name: 'refs/heads/Beta', value: OID_C },
                    { name: 'refs/heads/alpha', value: OID_B },
                    { name: 'refs/heads/zeta', value: OID_A },
                ]),
                JSON.stringify(entries),
            );
            assertEqual(0, (await store.list('refs/tags/')).length);
        });

        it('lists non-ASCII names in UTF-8 byte order', async () => {
            const store = await makeStore();
            await store.update('refs/heads/\u{1F600}', OID_A, null);
            await store.update('refs/heads/\uFFFD', OID_B, null);
            await store.update('refs/heads/\u00E9', OID_C, null);
            await store.update('refs/heads/z', OID_A, null);

            const names = (await store.list('refs/heads/')).map((entry) => entry.name);

            // UTF-16 code unit order would put the emoji (a surrogate pair)
            // before U+FFFD.
            assertEqual(
                JSON.stringify([ 'refs/heads/z', 'refs/heads/\u00E9', 'refs/heads/\uFFFD', 'refs/heads/\u{1F600}' ]),
                JSON.stringify(names),
            );
        });

        it('matches prefixes literally and keeps shallow records apart', async () => {
            const store = await makeStore();
            await store.update('refs/heads%x', OID_A, null);
            await store.update('refs/headsXx', OID_A, null);
            await store.update('refs/heads/_a', OID_B, null);
            await store.update('refs/heads/ba', OID_B, null);
            await store.update(`shallow/${ OID_C }`, OID_C, null);

            const percent = (await store.list('refs/heads%')).map((entry) => entry.name);
            const underscore = (await store.list('refs/heads/_')).map((entry) => entry.name);
            const shallow = await store.list('shallow/');
            const refs = (await store.list('refs/')).map((entry) => entry.name);

            assertEqual(JSON.stringify([ 'refs/heads%x' ]), JSON.stringify(percent));
            assertEqual(JSON.stringify([ 'refs/heads/_a' ]), JSON.stringify(underscore));
            assertEqual(JSON.stringify([ { name: `shallow/${ OID_C }`, value: OID_C } ]), JSON.stringify(shallow));
            assertEqual(
                JSON.stringify([ 'refs/heads%x', 'refs/heads/_a', 'refs/heads/ba', 'refs/headsXx' ]),
                JSON.stringify(refs),
            );
        });

        it('deletes unconditionally when expected is undefined', async () => {
            const store = await makeStore();
            await store.update('refs/heads/main', OID_A, null);

            assertEqual(true, await store.delete('refs/heads/main'));
            assertEqual(null, await store.read('refs/heads/main'));
        });

        it('deletes when expected matches', async () => {
            const store = await makeStore();
            await store.update('refs/heads/main', OID_A, null);

            assertEqual(true, await store.delete('refs/heads/main', OID_A));
            assertEqual(null, await store.read('refs/heads/main'));
        });

        it('refuses a delete when expected does not match', async () => {
            const store = await makeStore();
            await store.update('refs/heads/main', OID_A, null);

            assertEqual(false, await store.delete('refs/heads/main', OID_B));
            assertEqual(OID_A, await store.read('refs/heads/main'));
        });

        it('reports deleting a missing ref as false', async () => {
            const store = await makeStore();

            assertEqual(false, await store.delete('refs/heads/main'));
            assertEqual(false, await store.delete('refs/heads/main', OID_A));
        });

        it('lets exactly one of two concurrent updates win', async () => {
            const store = await makeStore();
            await store.update('refs/heads/main', OID_A, null);

            const results = await Promise.all([
                store.update('refs/heads/main', OID_B, OID_A),
                store.update('refs/heads/main', OID_C, OID_A),
            ]);

            assertEqual(1, results.filter(Boolean).length);
            const winner = results[0] ? OID_B : OID_C;
            assertEqual(winner, await store.read('refs/heads/main'));
        });

        it('lets exactly one of two concurrent creates win', async () => {
            const store = await makeStore();

            const results = await Promise.all([
                store.update('refs/heads/main', OID_A, null),
                store.update('refs/heads/main', OID_B, null),
            ]);

            assertEqual(1, results.filter(Boolean).length);
        });
    });
}
