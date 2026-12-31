import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';
import ObjectStore from '../../../../../../plugins/object-store/adapters/node/lib/object-store.js';
import { register } from '../../../../../../plugins/object-store/adapters/node/plugin.js';
import Logger from '../../../../../../kixx/logger/logger.js';
import objectStoreConformance from '../../../lib/object-store/object-store-conformance.js';


const logger = new Logger({ name: 'Test', level: 'NONE' });

function makeStore(root, options) {
    return new ObjectStore({ logger, path: root, buckets: { files: {} }, ...options });
}

function makeRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'kixx-object-'));
}

// Runs a test over a store in a new directory, and removes both.
async function useStore(fn) {
    const root = makeRoot();
    const store = makeStore(root);

    try {
        await fn(store, root);
    } finally {
        store.close();
        await fsp.rm(root, { recursive: true, force: true });
    }
}

async function readText(store, key) {
    return new Response((await store.get({}, 'files', key)).body).text();
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('Node ObjectStore', ({ describe, it }) => {

    // Built as the plugin's lifecycle module builds it, so the suite covers
    // the router too.
    describe('as the plugin registers it', ({ describe, after }) => {
        const opened = [];

        after(async () => {
            for (const { store, root } of opened) {
                store.close();
                await fsp.rm(root, { recursive: true, force: true });
            }
        });

        objectStoreConformance(describe, () => {
            const root = makeRoot();
            let store;

            register({
                logger,
                config: {
                    env: { OBJECT_STORE: { path: 'data/object-store', buckets: { files: {}, media: { path: 'data/media' } } } },
                    resolveFilepath: (filepath) => path.join(root, ...filepath.split('/')),
                },
                registerService(_name, service) {
                    store = service;
                },
            });

            opened.push({ store, root });

            return { store, context: {}, bucket: 'files', async afterWrite() {} };
        });
    });

    it('shares one root with another store, as two environments on one host do (DATA-3)', async () => {
        await useStore(async (first, root) => {
            const second = makeStore(root);

            try {
                await Promise.all([
                    first.put({}, 'files', 'from-first', 'one'),
                    second.put({}, 'files', 'from-second', 'two'),
                ]);

                assertEqual('one', await readText(second, 'from-first'));
                assertEqual('two', await readText(first, 'from-second'));

                await second.delete({}, 'files', 'from-first');
                assertEqual(null, await first.head({}, 'files', 'from-first'));
            } finally {
                second.close();
            }
        });
    });

    // A file system can't hold these pairs. The refusal is the same on every
    // one, whatever it could hold.
    describe('keys that conflict with a stored key', ({ it }) => {
        const conflicts = [
            [ 'a key below a stored key', 'a', 'a/b' ],
            [ 'a key deep below a stored key', 'a', 'a/b/c' ],
            [ 'a key above a stored key', 'a/b', 'a' ],
            [ 'a key that differs only by case', 'logos/Kixx.png', 'logos/kixx.PNG' ],
            [ 'a key below a stored key in another case', 'A', 'a/b' ],
            [ 'a key that differs only by Unicode normalization', 'caf\u00E9', 'cafe\u0301' ],
            [ 'a key that a case-insensitive file system folds', 'stra\u00DFe', 'STRASSE' ],
            [ 'a capital sharp s', '\u1E9E', 'ss' ],
        ];

        for (const [ name, stored, refused ] of conflicts) {
            it(`refuses ${ name }, and keeps the stored object (DATA-2)`, async () => {
                await useStore(async (store, root) => {
                    await store.put({}, 'files', stored, 'stored');

                    const error = await catchAsyncError(() => store.put({}, 'files', refused, 'refused'));

                    assertEqual('OperationalError', error?.name);
                    assertEqual('ObjectKeyConflict', error.code);

                    assertEqual('stored', await readText(store, stored));
                    assertEqual(null, await store.head({}, 'files', refused));
                    assertEqual(0, fs.readdirSync(path.join(root, '.tmp')).length, 'the staged file is removed');
                });
            });
        }

        it('lets one of two writes at once win, and keeps it whole', async () => {
            await useStore(async (store) => {
                const results = await Promise.allSettled([
                    store.put({}, 'files', 'logo', 'lower'),
                    store.put({}, 'files', 'LOGO', 'UPPER'),
                ]);
                const refused = results.find(({ status }) => status === 'rejected');
                const { value: stored } = results.find(({ status }) => status === 'fulfilled');

                assertEqual('ObjectKeyConflict', refused.reason.code);
                assertEqual(stored.key === 'logo' ? 'lower' : 'UPPER', await readText(store, stored.key));
            });
        });

        it('stores a sibling whose name begins with a stored key, and the same key in two buckets', async () => {
            await useStore(async (_store, root) => {
                const store = makeStore(root, { buckets: { files: {}, other: {} } });

                try {
                    for (const key of [ 'a', 'a.b', 'ab', 'a0', 'A-', 'b/A/1', 'b/a/2' ]) {
                        await store.put({}, 'files', key, key);
                    }
                    await store.put({}, 'other', 'A', 'other');

                    assertEqual('a', await readText(store, 'a'));
                    assertEqual('A-,a,a.b,a0,ab,b/A/1,b/a/2', (await store.list({}, 'files')).objects.map(({ key }) => key).join(','));
                } finally {
                    store.close();
                }
            });
        });
    });

    // The port promises that a failed put() leaves the stored object as it was.
    describe('a put that fails', ({ it }) => {

        // RAISE(ABORT) fails the statement and leaves the transaction open.
        // RAISE(ROLLBACK) ends the transaction too, as SQLite does on a full disk.
        function refuseRowWrites(root, action) {
            const database = new DatabaseSync(path.join(root, '.manifest.sqlite'));

            for (const statement of [ 'INSERT', 'UPDATE' ]) {
                database.exec(`
                    CREATE TRIGGER refuse_${ statement } BEFORE ${ statement } ON objects
                    BEGIN SELECT RAISE(${ action }, 'the row is refused'); END
                `);
            }

            database.close();
        }

        for (const action of [ 'ABORT', 'ROLLBACK' ]) {
            it(`keeps the stored bytes and metadata when the row write fails with ${ action } (DATA-2)`, async () => {
                await useStore(async (store, root) => {
                    await store.put({}, 'files', 'a', 'old', { contentType: 'text/plain' });
                    const before = await store.head({}, 'files', 'a');
                    refuseRowWrites(root, action);

                    const error = await catchAsyncError(() => store.put({}, 'files', 'a', 'newer', { contentType: 'text/html' }));

                    assertEqual('OperationalError', error?.name);
                    assertMatches('the row is refused', error.cause.message);

                    assertEqual('old', await readText(store, 'a'));
                    assertEqual(JSON.stringify(before), JSON.stringify(await store.head({}, 'files', 'a')));
                    assertEqual(0, fs.readdirSync(path.join(root, '.tmp')).length, 'the staged file is removed');
                });
            });

            it(`writes no file for a new object when the row write fails with ${ action }`, async () => {
                await useStore(async (store, root) => {
                    await store.head({}, 'files', 'a/b');
                    refuseRowWrites(root, action);

                    const error = await catchAsyncError(() => store.put({}, 'files', 'a/b', 'new'));

                    assertMatches('the row is refused', error?.cause.message);
                    assertEqual(null, await store.head({}, 'files', 'a/b'));
                    assertEqual(0, fs.readdirSync(path.join(root, 'files')).length);
                });
            });
        }

        it('stores nothing when something not in the store is at the path (DATA-2)', async () => {
            await useStore(async (store, root) => {
                const occupied = path.join(root, 'files', 'a');
                fs.mkdirSync(occupied, { recursive: true });
                fs.writeFileSync(path.join(occupied, 'by-hand.txt'), 'by hand');

                const error = await catchAsyncError(() => store.put({}, 'files', 'a', 'new'));

                assertEqual('OperationalError', error?.name);
                assertEqual(null, await store.head({}, 'files', 'a'));
                assertEqual('by hand', fs.readFileSync(path.join(occupied, 'by-hand.txt'), 'utf8'));
                assertEqual(0, fs.readdirSync(path.join(root, '.tmp')).length, 'the staged file is removed');
            });
        });

        it('keeps the stored metadata when the rename fails', async () => {
            await useStore(async (store, root) => {
                await store.put({}, 'files', 'a', 'old', { contentType: 'text/plain' });
                const before = await store.head({}, 'files', 'a');

                // Someone put a directory where the object's file was.
                const file = path.join(root, 'files', 'a');
                fs.rmSync(file);
                fs.mkdirSync(path.join(file, 'by-hand'), { recursive: true });

                const error = await catchAsyncError(() => store.put({}, 'files', 'a', 'newer', { contentType: 'text/html' }));

                assertEqual('OperationalError', error?.name);
                assertEqual(JSON.stringify(before), JSON.stringify(await store.head({}, 'files', 'a')));
            });
        });
    });

    it('removes the directories a delete empties, so their name can be a key', async () => {
        await useStore(async (store, root) => {
            await store.put({}, 'files', 'a/b/c', 'x');
            await store.put({}, 'files', 'a/d', 'x');

            await store.delete({}, 'files', 'a/b/c');
            assertEqual('d', fs.readdirSync(path.join(root, 'files/a')).join(','));

            await store.delete({}, 'files', 'a/d');
            assertEqual('', fs.readdirSync(path.join(root, 'files')).join(','), 'the bucket directory stays');

            await store.put({}, 'files', 'a', 'a file now');
            assertEqual('a file now', await readText(store, 'a'));
        });
    });

    it('keeps an object whose file can\'t be removed, so the delete can be retried (DATA-2)', async () => {
        await useStore(async (store, root) => {
            await store.put({}, 'files', 'a', 'old');
            const before = await store.head({}, 'files', 'a');

            // Someone put a directory where the object's file was.
            const file = path.join(root, 'files', 'a');
            fs.rmSync(file);
            fs.mkdirSync(path.join(file, 'by-hand'), { recursive: true });

            const error = await catchAsyncError(() => store.delete({}, 'files', 'a'));

            assertEqual('OperationalError', error?.name);
            assertEqual(JSON.stringify(before), JSON.stringify(await store.head({}, 'files', 'a')));

            // Now the row has no file, as after a crash inside a delete.
            fs.rmSync(file, { recursive: true });

            await store.delete({}, 'files', 'a');
            assertEqual(null, await store.head({}, 'files', 'a'));
        });
    });

    it('lists by a prefix that ends with a character that has no next one', async () => {
        await useStore(async (store) => {
            await store.put({}, 'files', 'a', 'x');

            // The last characters before the surrogates and of Unicode. No key
            // here has them: macOS refuses them in a file name.
            for (const prefix of [ '\uD7FF', '\u{10FFFF}', 'a\u{10FFFF}' ]) {
                assertEqual(0, (await store.list({}, 'files', { prefix })).objects.length);
            }
        });
    });

    it('wraps a manifest failure in an OperationalError, on every operation (DATA-2)', async () => {
        const root = makeRoot();
        const cause = new Error('disk I/O error');

        // A manifest that opens, then fails on every statement.
        const database = {
            exec() {},
            prepare() {
                throw cause;
            },
        };
        const store = makeStore(root, { database });

        try {
            for (const operation of [ 'put', 'get', 'head', 'delete', 'list' ]) {
                const args = operation === 'list' ? [] : [ 'key', 'body' ];
                const error = await catchAsyncError(() => store[operation]({}, 'files', ...args));

                assertEqual('OperationalError', error?.name, operation);
                assertEqual(cause, error.cause, operation);
            }
        } finally {
            await fsp.rm(root, { recursive: true, force: true });
        }
    });

    it('wraps a failure to open the manifest', async () => {
        const root = makeRoot();

        fs.writeFileSync(path.join(root, '.manifest.sqlite'), 'This is not a database file. '.repeat(100));

        const store = makeStore(root);

        try {
            const error = await catchAsyncError(() => store.head({}, 'files', 'a'));

            assertEqual('OperationalError', error?.name);
            assertMatches('failed to open its manifest', error.message);
        } finally {
            store.close();
            await fsp.rm(root, { recursive: true, force: true });
        }
    });
});
