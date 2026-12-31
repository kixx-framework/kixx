import { assert, assertEqual } from '../../../../../kixx/assertions/mod.js';


/**
 * @typedef {import('../../../../../plugins/object-store/lib/object-store/object-store-interface.js').ObjectStoreInterface} ObjectStoreInterface
 */

/**
 * @typedef {Object} ObjectStoreSubject
 * @property {ObjectStoreInterface} store - The adapter under test.
 * @property {Object} context - The context to pass as each call's first argument.
 * @property {string} bucket - A configured bucket that may keep what the suite leaves. Never the media bucket.
 * @property {function(): Promise<void>} afterWrite - Resolves when a key just
 *   written may be written again or deleted. A store limited to one write per
 *   second to a key waits that second out, or moves the clock it was given. A
 *   store with no such limit resolves at once.
 */

/**
 * @callback MakeObjectStore
 * @returns {ObjectStoreSubject}
 */

const OPERATIONS = [ 'put', 'get', 'head', 'delete', 'list' ];
const KEY_OPERATIONS = [ 'put', 'get', 'head', 'delete' ];

/**
 * The shared object store contract suite, run against every adapter.
 *
 * It covers only what the port promises on every platform. Keys that can't be
 * stored together on a file system, and the wording of error messages, belong
 * in the adapter's own test file.
 *
 * This suite also runs on real platforms, where storage outlives the test and
 * every call is a network request. Before you change it, read the rules for
 * such suites in `test/README.md`, under "Shared Conformance Suites".
 *
 * @param {Function} describe - Nested `describe` handle from the enclosing block.
 * @param {MakeObjectStore} makeObjectStore - Builds the adapter under test. Called once per test.
 */
export default function objectStoreConformance(describe, makeObjectStore) {

    describe('contract: bodies and metadata', ({ it }) => {
        const bytes = new TextEncoder().encode('[héllo]');

        const bodies = {
            'a string': () => 'héllo',
            'an ArrayBuffer': () => bytes.slice(1, -1).buffer,
            'a view of part of a buffer': () => bytes.subarray(1, -1),
            'a Blob': () => new Blob([ 'héllo' ]),
            'a stream with its contentLength': () => makeStream([ 'hé', 'llo' ]),
        };

        for (const [ name, makeBody ] of Object.entries(bodies)) {
            it(`round-trips ${ name }`, async () => {
                const { store, context, bucket } = makeObjectStore();
                const key = makeKey('body');

                const stored = await store.put(context, bucket, key, makeBody(), { contentLength: 6 });
                const head = await store.head(context, bucket, key);
                const object = await store.get(context, bucket, key);

                for (const meta of [ stored, head, object ]) {
                    assertEqual(key, meta.key);
                    assertEqual(6, meta.contentLength);
                }

                assert(object.body instanceof ReadableStream, 'the body is a web stream');
                assertEqual('héllo', await readText(object));
            });
        }

        it('stores a sized body without a contentLength', async () => {
            const { store, context, bucket } = makeObjectStore();
            const key = makeKey('sized');

            assertEqual(3, (await store.put(context, bucket, key, 'abc')).contentLength);
            assertEqual('abc', await readText(await store.get(context, bucket, key)));
        });

        it('stores a zero-byte object, from a string and from a stream', async () => {
            const { store, context, bucket } = makeObjectStore();

            for (const body of [ '', makeStream([]) ]) {
                const key = makeKey('empty');

                assertEqual(0, (await store.put(context, bucket, key, body, { contentLength: 0 })).contentLength);
                assertEqual('', await readText(await store.get(context, bucket, key)));
            }
        });

        it('keeps the content type and custom metadata', async () => {
            const { store, context, bucket } = makeObjectStore();
            const key = makeKey('metadata');
            const options = { contentType: 'text/csv; charset=utf-8', customMetadata: { author: 'kris', note: 'a b' } };

            const stored = await store.put(context, bucket, key, 'a,b', options);

            for (const meta of [ stored, await store.head(context, bucket, key), await store.get(context, bucket, key) ]) {
                assertEqual(options.contentType, meta.contentType);
                assertEqual('author,note', Object.keys(meta.customMetadata).sort().join(','));
                assertEqual('kris', meta.customMetadata.author);
                assertEqual('a b', meta.customMetadata.note);
                await meta.body?.cancel();
            }
        });

        it('has no content type and no custom metadata when none, or an empty map, was given', async () => {
            const { store, context, bucket } = makeObjectStore();

            for (const options of [ undefined, { customMetadata: {} } ]) {
                const key = makeKey('plain');

                const stored = await store.put(context, bucket, key, 'x', options);

                for (const meta of [ stored, await store.head(context, bucket, key) ]) {
                    assertEqual(undefined, meta.contentType);
                    assertEqual(undefined, meta.customMetadata);
                }
            }
        });

        it('gives an etag that changes with the bytes, and the date of the write', async () => {
            const { store, context, bucket, afterWrite } = makeObjectStore();
            const key = makeKey('etag');

            const first = await store.put(context, bucket, key, 'one');
            const head = await store.head(context, bucket, key);

            assert(typeof first.etag === 'string' && first.etag !== '', 'the etag is a string');
            assertEqual(first.etag, head.etag);
            assert(first.uploaded instanceof Date, 'uploaded is a Date');
            assertEqual(first.uploaded.getTime(), head.uploaded.getTime());

            await afterWrite();
            const second = await store.put(context, bucket, key, 'two');

            assert(second.etag !== first.etag, 'another body has another etag');
            assert(second.uploaded >= first.uploaded, 'the date moves on');
        });

        it('replaces an object whole, its metadata included', async () => {
            const { store, context, bucket, afterWrite } = makeObjectStore();
            const key = makeKey('replace');

            await store.put(context, bucket, key, 'first', { contentType: 'text/plain', customMetadata: { a: '1' } });
            await afterWrite();
            await store.put(context, bucket, key, 'the second');

            const object = await store.get(context, bucket, key);

            assertEqual(10, object.contentLength);
            assertEqual(undefined, object.contentType);
            assertEqual(undefined, object.customMetadata);
            assertEqual('the second', await readText(object));
        });
    });

    describe('contract: content length', ({ it }) => {
        it('refuses a stream without a contentLength, and stores nothing', async () => {
            const { store, context, bucket } = makeObjectStore();
            const key = makeKey('no-length');

            const error = await catchAsyncError(() => store.put(context, bucket, key, makeStream([ 'abc' ])));

            assertEqual('AssertionError', error?.name);
            assertEqual(null, await store.head(context, bucket, key));
        });

        const wrongBodies = {
            'a stream shorter': () => makeStream([ 'a' ]),
            'a stream longer': () => makeStream([ 'ab', 'cd' ]),
            'a string shorter': () => 'ab',
            'a string longer': () => 'abcd',
        };

        for (const [ name, makeBody ] of Object.entries(wrongBodies)) {
            it(`refuses ${ name } than its contentLength, and keeps the stored object`, async () => {
                const { store, context, bucket, afterWrite } = makeObjectStore();
                const key = makeKey('mismatch');
                const newKey = makeKey('mismatch-new');

                await store.put(context, bucket, key, 'stored');
                await afterWrite();

                for (const target of [ key, newKey ]) {
                    const error = await catchAsyncError(() => {
                        return store.put(context, bucket, target, makeBody(), { contentLength: 3 });
                    });

                    assertEqual('OperationalError', error?.name);
                    assertEqual('ObjectContentLengthMismatch', error.code);
                }

                assertEqual('stored', await readText(await store.get(context, bucket, key)));
                assertEqual(null, await store.head(context, bucket, newKey));
            });
        }

        it('fails when the stream fails, and stores nothing', async () => {
            const { store, context, bucket } = makeObjectStore();
            const key = makeKey('failed-stream');
            const cause = new Error('the source failed');

            const body = new ReadableStream({
                pull(controller) {
                    controller.error(cause);
                },
            });

            const error = await catchAsyncError(() => store.put(context, bucket, key, body, { contentLength: 3 }));

            assertEqual('OperationalError', error?.name);
            assert(error.code !== 'ObjectContentLengthMismatch', 'the length is not what failed');
            assertEqual(null, await store.head(context, bucket, key));
        });
    });

    describe('contract: missing objects and delete', ({ it }) => {
        it('resolves null from head and get for a missing key', async () => {
            const { store, context, bucket } = makeObjectStore();
            const key = makeKey('missing');

            assertEqual(null, await store.head(context, bucket, key));
            assertEqual(null, await store.get(context, bucket, key));
        });

        it('deletes an object, whose key can then be stored again', async () => {
            const { store, context, bucket, afterWrite } = makeObjectStore();
            const key = makeKey('deleted');

            await store.put(context, bucket, key, 'one');
            await afterWrite();

            assertEqual(undefined, await store.delete(context, bucket, key));
            assertEqual(null, await store.head(context, bucket, key));
            assertEqual(null, await store.get(context, bucket, key));

            await afterWrite();
            await store.put(context, bucket, key, 'two');
            assertEqual('two', await readText(await store.get(context, bucket, key)));
        });

        // Cloudflare's documentation doesn't say what R2 does here.
        it('delete of a missing key resolves and changes nothing', async () => {
            const { store, context, bucket } = makeObjectStore();
            const key = makeKey('never-stored');

            assertEqual(undefined, await store.delete(context, bucket, key));
            assertEqual(null, await store.head(context, bucket, key));
        });

        // On a file system each of these paths is, or runs through, the
        // stored object's own. Only the first key is ever stored.
        const absentKeys = {
            'that differs from a stored key only by case': 'album/photo.JPG',
            'above a stored key': 'album',
            'below a stored key': 'album/Photo.jpg/small',
        };

        for (const [ name, absent ] of Object.entries(absentKeys)) {
            it(`delete of a missing key ${ name } keeps the stored object (DATA-2)`, async () => {
                const { store, context, bucket } = makeObjectStore();
                const prefix = `${ makeKey('neighbor') }/`;
                const stored = `${ prefix }album/Photo.jpg`;

                await store.put(context, bucket, stored, 'stored');

                assertEqual(undefined, await store.delete(context, bucket, prefix + absent));
                assertEqual('stored', await readText(await store.get(context, bucket, stored)));
                assertEqual(null, await store.head(context, bucket, prefix + absent));
            });
        }
    });

    describe('contract: refused arguments', ({ it }) => {
        it('refuses a bucket the config does not declare, on every operation', async () => {
            const { store, context } = makeObjectStore();

            for (const bucket of [ 'no-such-bucket', '', undefined ]) {
                for (const operation of OPERATIONS) {
                    const error = await catchAsyncError(() => call(store, operation, context, bucket, makeKey('a')));

                    assertEqual('AssertionError', error?.name, `${ operation } in ${ bucket }`);
                }
            }
        });

        const invalidKeys = {
            'an empty key': '',
            'a key that is not a string': 42,
            'a key over 1,024 bytes': `${ 'é'.repeat(100) }/`.repeat(5) + 'x'.repeat(20),
            'a segment over 255 bytes': `a/${ 'é'.repeat(128) }`,
            'a leading slash': '/a',
            'a trailing slash': 'a/',
            'an empty segment': 'a//b',
            'a "." segment': 'a/./b',
            'a ".." segment': '../a',
            'a control character': 'a\nb',
            'a lone surrogate': 'a\uD800b',
        };

        for (const [ name, key ] of Object.entries(invalidKeys)) {
            it(`refuses ${ name }, on every operation`, async () => {
                const { store, context, bucket } = makeObjectStore();

                for (const operation of KEY_OPERATIONS) {
                    const error = await catchAsyncError(() => call(store, operation, context, bucket, key));

                    assertEqual('AssertionError', error?.name, operation);
                }
            });
        }

        it('refuses a body, an option, or a listing option of the wrong type', async () => {
            const { store, context, bucket } = makeObjectStore();
            const key = makeKey('refused');

            for (const [ body, options ] of [
                [ null ],
                [ { a: 1 } ],
                [ 'a', { contentType: '' } ],
                [ 'a', { customMetadata: { count: 1 } } ],
                [ 'a', { contentLength: -1 } ],
                [ 'a', { contentLength: '1' } ],
            ]) {
                const error = await catchAsyncError(() => store.put(context, bucket, key, body, options));
                assertEqual('AssertionError', error?.name, JSON.stringify(options));
            }

            for (const options of [ { prefix: 1 }, { limit: 0 }, { cursor: '' }, { delimiter: '' }, { include: [ 'etag' ] } ]) {
                const error = await catchAsyncError(() => store.list(context, bucket, options));
                assertEqual('AssertionError', error?.name, JSON.stringify(options));
            }

            assertEqual(null, await store.head(context, bucket, key));
        });
    });

    describe('contract: keys', ({ it }) => {
        it('takes spaces, "%", "_", dots, and characters outside ASCII, and lists them as they are', async () => {
            const { store, context, bucket } = makeObjectStore();
            const prefix = `${ makeKey('characters') }/`;
            const names = [ '%2F and _', '...', 'a b', 'naïve', '日本語', '😀' ];

            for (const name of names) {
                await store.put(context, bucket, prefix + name, name);
            }
            for (const name of names) {
                assertEqual(name, await readText(await store.get(context, bucket, prefix + name)));
            }

            assertEqual(names.sort().join('|'), listKeys(await store.list(context, bucket, { prefix }), prefix).sort().join('|'));
        });

        it('takes a segment of 255 bytes', async () => {
            const { store, context, bucket } = makeObjectStore();
            const key = `${ makeKey('long') }/${ 'x'.repeat(255) }`;

            await store.put(context, bucket, key, 'long');
            assertEqual('long', await readText(await store.get(context, bucket, key)));
        });
    });

    describe('contract: list', ({ it }) => {
        it('resolves an empty page when nothing matches', async () => {
            const { store, context, bucket } = makeObjectStore();

            const page = await store.list(context, bucket, { prefix: makeKey('nothing') });

            assertEqual(0, page.objects.length);
            assertEqual(false, page.truncated);
            assertEqual(undefined, page.cursor);
            assertEqual(0, page.delimitedPrefixes.length);
        });

        it('lists in the byte order of the keys, and pages to the end with limit and cursor', async () => {
            const { store, context, bucket } = makeObjectStore();
            const prefix = `${ makeKey('pages') }/`;

            // UTF-16 order would put the emoji before U+FF5E.
            for (const name of [ '😀', 'b', '～', 'C', 'a' ]) {
                await store.put(context, bucket, prefix + name, 'x');
            }

            const names = [];
            let cursor;
            let pageCount = 0;

            do {
                const page = await store.list(context, bucket, { prefix, limit: 2, cursor });

                assert(page.objects.length <= 2, 'a page holds at most its limit');
                assertEqual(page.truncated, typeof page.cursor === 'string');

                names.push(...listKeys(page, prefix));
                cursor = page.cursor;
                pageCount += 1;
            } while (cursor && pageCount < 8);

            assertEqual('C,a,b,～,😀', names.join(','));
        });

        it('is not truncated when the last page is exactly full', async () => {
            const { store, context, bucket } = makeObjectStore();
            const prefix = `${ makeKey('full') }/`;

            await store.put(context, bucket, `${ prefix }a`, 'x');
            await store.put(context, bucket, `${ prefix }b`, 'x');

            const page = await store.list(context, bucket, { prefix, limit: 2 });

            assertEqual(2, page.objects.length);
            assertEqual(false, page.truncated);
        });

        it('matches a prefix with "%", "_", or a letter in another case exactly', async () => {
            const { store, context, bucket } = makeObjectStore();
            const base = `${ makeKey('exact') }/`;

            for (const name of [ 'a%1', 'aX2', 'b_1', 'bX2', 'Case1', 'cASE2' ]) {
                await store.put(context, bucket, base + name, 'x');
            }

            for (const [ prefix, expected ] of [ [ 'a%', 'a%1' ], [ 'b_', 'b_1' ], [ 'Ca', 'Case1' ], [ 'cA', 'cASE2' ], [ 'ca', '' ] ]) {
                const page = await store.list(context, bucket, { prefix: base + prefix });
                assertEqual(expected, listKeys(page, base).join(','), prefix);
            }
        });

        it('groups keys by a delimiter, and pages over the groups', async () => {
            const { store, context, bucket } = makeObjectStore();
            const prefix = `${ makeKey('groups') }/`;

            for (const name of [ 'a.txt', 'b/1', 'b/2', 'c/d/1', 'e.txt' ]) {
                await store.put(context, bucket, prefix + name, 'x');
            }

            const whole = await store.list(context, bucket, { prefix, delimiter: '/' });

            assertEqual('a.txt,e.txt', listKeys(whole, prefix).join(','));
            assertEqual('b/,c/', whole.delimitedPrefixes.map((name) => name.slice(prefix.length)).join(','));

            const names = [];
            let cursor;
            let pageCount = 0;

            do {
                const page = await store.list(context, bucket, { prefix, delimiter: '/', limit: 1, cursor });

                names.push(...listKeys(page, prefix), ...page.delimitedPrefixes.map((name) => name.slice(prefix.length)));
                cursor = page.cursor;
                pageCount += 1;
            } while (cursor && pageCount < 8);

            assertEqual('a.txt,b/,c/,e.txt', names.join(','));
        });

        it('gives each object its size, etag, and date, and the rest only when include asks', async () => {
            const { store, context, bucket } = makeObjectStore();
            const key = makeKey('include');

            const stored = await store.put(context, bucket, key, 'abc', { contentType: 'text/plain', customMetadata: { a: '1' } });

            const plain = (await store.list(context, bucket, { prefix: key })).objects[0];

            assertEqual(3, plain.contentLength);
            assertEqual(stored.etag, plain.etag);
            assertEqual(stored.uploaded.getTime(), plain.uploaded.getTime());
            assertEqual(undefined, plain.contentType);
            assertEqual(undefined, plain.customMetadata);

            const typed = (await store.list(context, bucket, { prefix: key, include: [ 'contentType' ] })).objects[0];

            assertEqual('text/plain', typed.contentType);
            assertEqual(undefined, typed.customMetadata);

            const full = (await store.list(context, bucket, { prefix: key, include: [ 'contentType', 'customMetadata' ] })).objects[0];

            assertEqual('text/plain', full.contentType);
            assertEqual('1', full.customMetadata.a);
        });
    });
}


// Storage outlives a test on a real platform, so no two runs share a key.
function makeKey(name) {
    return `conformance/${ crypto.randomUUID() }/${ name }`;
}

function makeStream(chunks) {
    const textEncoder = new TextEncoder();

    return new ReadableStream({
        start(controller) {
            for (const chunk of chunks) {
                controller.enqueue(textEncoder.encode(chunk));
            }
            controller.close();
        },
    });
}

function readText(object) {
    return new Response(object.body).text();
}

function listKeys(page, prefix) {
    return page.objects.map(({ key }) => key.slice(prefix.length));
}

function call(store, operation, context, bucket, key) {
    switch (operation) {
        case 'put':
            return store.put(context, bucket, key, 'x');
        case 'list':
            return store.list(context, bucket);
        default:
            return store[operation](context, bucket, key);
    }
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
