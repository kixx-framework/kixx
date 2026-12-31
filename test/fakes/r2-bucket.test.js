import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotEqual, assertUndefined } from 'kixx-assert';

import { createFakeR2Bucket, FakeFixedLengthStream } from './r2-bucket.js';


const START = 1800000000000;

function makeClock() {
    let time = START;
    return {
        now: () => time,
        advance(milliseconds) {
            time += milliseconds;
        },
    };
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function readText(bucket, key) {
    return await new Response((await bucket.get(key)).body).text();
}

// Writes the chunks and closes, as a Worker's pipeTo() does. Resolves the
// writer's error, or null.
function writeAll(stream, chunks) {
    const source = new ReadableStream({
        start(controller) {
            chunks.forEach((chunk) => controller.enqueue(chunk));
            controller.close();
        },
    });

    return catchAsyncError(() => source.pipeTo(stream.writable));
}

async function makeBucketWithKeys(keys) {
    const bucket = createFakeR2Bucket();

    for (const key of keys) {
        // eslint-disable-next-line no-await-in-loop
        await bucket.put(key, key);
    }

    return bucket;
}

const encoder = new TextEncoder();


describe('createFakeR2Bucket', ({ describe }) => {
    describe('head(), get(), and put()', ({ it }) => {
        it('resolves null from head and get for a key that is not stored', async () => {
            const bucket = createFakeR2Bucket();

            assertEqual(null, await bucket.head('a'));
            assertEqual(null, await bucket.get('a'));
        });

        it('stores an object and resolves its metadata from put, head, and get', async () => {
            const bucket = createFakeR2Bucket({ now: () => START });
            const stored = await bucket.put('docs/a.txt', 'héllo', {
                httpMetadata: { contentType: 'text/plain' },
                customMetadata: { author: 'kim' },
            });
            const head = await bucket.head('docs/a.txt');
            const { body, ...got } = await bucket.get('docs/a.txt');

            assertEqual('docs/a.txt', stored.key);
            assertEqual(6, stored.size);
            assertEqual(START, stored.uploaded.getTime());
            assertEqual('text/plain', stored.httpMetadata.contentType);
            assertEqual('kim', stored.customMetadata.author);
            assertEqual(JSON.stringify(stored), JSON.stringify(head));
            assertEqual(JSON.stringify(stored), JSON.stringify(got));
            assertUndefined(head.body);
            assertEqual('héllo', await new Response(body).text());
        });

        it('has empty metadata for an object stored with none', async () => {
            const bucket = createFakeR2Bucket();
            const stored = await bucket.put('a', '');

            assertEqual('{}{}', JSON.stringify(stored.httpMetadata) + JSON.stringify(stored.customMetadata));
            assertEqual(0, stored.size);
            assertEqual('', await readText(bucket, 'a'));
        });

        it('has an etag without quotes that changes with the content', async () => {
            const bucket = createFakeR2Bucket();
            const one = await bucket.put('a', 'one');
            const same = await bucket.put('b', 'one');
            const two = await bucket.put('c', 'two');

            assert(!one.etag.includes('"'), 'no quotes');
            assertEqual(one.etag, same.etag);
            assertNotEqual(one.etag, two.etag);
        });

        it('stores a string, an ArrayBuffer, a view, and a Blob', async () => {
            const bucket = createFakeR2Bucket();
            const bytes = encoder.encode('xabcx');

            await bucket.put('string', 'abc');
            await bucket.put('buffer', bytes.slice(1, 4).buffer);
            await bucket.put('view', bytes.subarray(1, 4));
            await bucket.put('blob', new Blob([ 'abc' ]));

            for (const key of [ 'string', 'buffer', 'view', 'blob' ]) {
                // eslint-disable-next-line no-await-in-loop
                assertEqual('abc', await readText(bucket, key), key);
            }
        });

        it('copies bytes and metadata in and out', async () => {
            const bucket = createFakeR2Bucket();
            const bytes = encoder.encode('abc');
            const customMetadata = { a: '1' };

            const stored = await bucket.put('a', bytes, { customMetadata });
            bytes[0] = 0;
            customMetadata.a = '2';
            stored.customMetadata.a = '3';

            assertEqual('abc', await readText(bucket, 'a'));
            assertEqual('1', (await bucket.head('a')).customMetadata.a);
        });

        it('refuses a value it does not model, null included', async () => {
            const bucket = createFakeR2Bucket();

            for (const value of [ null, undefined, 1, {}, [ 1 ] ]) {
                // eslint-disable-next-line no-await-in-loop
                assertEqual('TypeError', (await catchAsyncError(() => bucket.put('a', value)))?.name);
            }

            assertEqual(null, await bucket.head('a'));
        });

        it('refuses an option it does not model', async () => {
            const bucket = createFakeR2Bucket();
            const refused = [
                () => bucket.put('a', 'x', { onlyIf: { etagMatches: 'e' } }),
                () => bucket.put('a', 'x', { sha256: 'e' }),
                () => bucket.put('a', 'x', { storageClass: 'Standard' }),
                () => bucket.put('a', 'x', { httpMetadata: { cacheControl: 'no-store' } }),
                () => bucket.put('a', 'x', { httpMetadata: new Headers() }),
                () => bucket.put('a', 'x', { customMetadata: { a: 1 } }),
                () => bucket.get('a', { range: { offset: 1 } }),
                () => bucket.get('a', { onlyIf: {} }),
                () => bucket.head('a', {}),
                () => bucket.delete([ 'a', 'b' ]),
                () => bucket.list({ startAfter: 'a' }),
                () => bucket.list({ include: [ 'checksums' ] }),
            ];

            for (const fn of refused) {
                // eslint-disable-next-line no-await-in-loop
                assertEqual('TypeError', (await catchAsyncError(fn))?.name, String(fn));
            }

            assertEqual(null, await bucket.head('a'));
        });

        it('leaves out the members it does not model', async () => {
            const bucket = createFakeR2Bucket();
            await bucket.put('a', 'x');
            const object = await bucket.get('a');

            assertUndefined(bucket.createMultipartUpload);
            assertUndefined(bucket.resumeMultipartUpload);

            for (const member of [ 'httpEtag', 'arrayBuffer', 'text', 'json' ]) {
                assertUndefined(object[member]);
            }
        });
    });

    describe('streams', ({ it }) => {
        it('stores the readable half of a FakeFixedLengthStream', async () => {
            const bucket = createFakeR2Bucket();
            const stream = new FakeFixedLengthStream(6);
            const [ writeError, stored ] = await Promise.all([
                writeAll(stream, [ encoder.encode('abc'), encoder.encode('def').buffer ]),
                bucket.put('a', stream.readable),
            ]);

            assertEqual(null, writeError);
            assertEqual(6, stored.size);
            assertEqual('abcdef', await readText(bucket, 'a'));
        });

        it('stores an empty stream of length 0', async () => {
            const bucket = createFakeR2Bucket();
            const stream = new FakeFixedLengthStream(0);

            await Promise.all([ writeAll(stream, []), bucket.put('a', stream.readable) ]);

            assertEqual(0, (await bucket.head('a')).size);
        });

        it('refuses any other stream with the platform\'s TypeError', async () => {
            const bucket = createFakeR2Bucket();
            const streams = [ new Blob([ 'abc' ]).stream(), new TransformStream().readable, new Response('abc').body ];

            for (const stream of streams) {
                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => bucket.put('a', stream));

                assertEqual('TypeError', error?.name);
                assertEqual(
                    'Provided readable stream must have a known length (request/response body or readable half of FixedLengthStream)',
                    error.message,
                );
            }

            assertEqual(null, await bucket.head('a'));
        });

        it('rejects a stream of fewer or more bytes than its length, and keeps what is stored', async () => {
            const clock = makeClock();
            const bucket = createFakeR2Bucket({ now: clock.now });
            await bucket.put('a', 'before');
            clock.advance(1000);

            for (const text of [ 'ab', 'abcd' ]) {
                const stream = new FakeFixedLengthStream(3);
                // eslint-disable-next-line no-await-in-loop
                const [ writeError, putError ] = await Promise.all([
                    writeAll(stream, [ encoder.encode(text) ]),
                    catchAsyncError(() => bucket.put('a', stream.readable)),
                ]);

                assertEqual('TypeError', writeError?.name, text);
                assertEqual('TypeError', putError?.name, text);
            }

            assertEqual('before', await readText(bucket, 'a'));

            // A put that failed is no write, so this one isn't too soon.
            await bucket.put('a', 'after');
            assertEqual('after', await readText(bucket, 'a'));
        });

        it('rejects when the source of the stream fails, and stores nothing', async () => {
            const bucket = createFakeR2Bucket();
            const stream = new FakeFixedLengthStream(3);
            const put = catchAsyncError(() => bucket.put('a', stream.readable));

            await stream.writable.abort(new Error('the client went away'));

            assertMatches('the client went away', (await put)?.message);
            assertEqual(null, await bucket.head('a'));
        });

        it('makes a FakeFixedLengthStream only with a length, and carries only bytes', async () => {
            for (const length of [ undefined, -1, 1.5, '3', NaN ]) {
                assertEqual('TypeError', catchError(() => new FakeFixedLengthStream(length))?.name);
            }

            const stream = new FakeFixedLengthStream(3);
            const [ writeError, readError ] = await Promise.all([
                writeAll(stream, [ 'abc' ]),
                catchAsyncError(() => new Response(stream.readable).arrayBuffer()),
            ]);

            assertEqual('TypeError', writeError?.name);
            assertEqual('TypeError', readError?.name);
        });
    });

    describe('limits', ({ it }) => {
        it('takes a key of 1,024 bytes and refuses one of 1,025, counted in UTF-8', async () => {
            const bucket = createFakeR2Bucket();

            await bucket.put('é'.repeat(512), 'x');

            const tooLong = `${ 'é'.repeat(512) }a`;

            for (const fn of [
                () => bucket.put(tooLong, 'x'),
                () => bucket.get(tooLong),
                () => bucket.head(tooLong),
                () => bucket.delete(tooLong),
            ]) {
                // eslint-disable-next-line no-await-in-loop
                assertMatches(/ \(10020\)$/, (await catchAsyncError(fn))?.message);
            }
        });

        it('refuses a key that is empty, not a string, or not valid Unicode', async () => {
            const bucket = createFakeR2Bucket();

            assertEqual('TypeError', (await catchAsyncError(() => bucket.put('', 'x')))?.name);
            assertEqual('TypeError', (await catchAsyncError(() => bucket.put(1, 'x')))?.name);
            assertMatches(/ \(10020\)$/, (await catchAsyncError(() => bucket.put('a\uD800', 'x')))?.message);
        });

        it('takes 8,192 bytes of metadata and refuses 8,193, both kinds and the names counted', async () => {
            const bucket = createFakeR2Bucket();
            const httpMetadata = { contentType: 'text/css' };
            const rest = 8192 - 'contentTypetext/css'.length - 'note'.length;

            await bucket.put('a', 'x', { httpMetadata, customMetadata: { note: 'n'.repeat(rest) } });

            const error = await catchAsyncError(() => {
                return bucket.put('b', 'x', { httpMetadata, customMetadata: { note: 'n'.repeat(rest + 1) } });
            });

            assertMatches(/ \(10012\)$/, error?.message);
            assertEqual(null, await bucket.head('b'));
        });

        it('refuses a second put to a key inside a second, and takes it after', async () => {
            const clock = makeClock();
            const bucket = createFakeR2Bucket({ now: clock.now });

            await bucket.put('a', 'one');
            await bucket.put('b', 'another key');
            clock.advance(999);

            const error = await catchAsyncError(() => bucket.put('a', 'two'));

            assertEqual('put: Rate limit exceeded. (10058)', error?.message);
            assertEqual('one', await readText(bucket, 'a'));

            clock.advance(1);
            await bucket.put('a', 'two');

            assertEqual('two', await readText(bucket, 'a'));
        });

        it('refuses one of two puts to a key made at once', async () => {
            const bucket = createFakeR2Bucket({ now: () => START });
            const results = await Promise.allSettled([ bucket.put('a', 'one'), bucket.put('a', 'two') ]);

            assertEqual('fulfilled,rejected', results.map(({ status }) => status).sort().join(','));
        });
    });

    describe('delete()', ({ it }) => {
        it('removes an object', async () => {
            const clock = makeClock();
            const bucket = createFakeR2Bucket({ now: clock.now });
            await bucket.put('a', 'x');
            clock.advance(1000);

            assertUndefined(await bucket.delete('a'));
            assertEqual(null, await bucket.head('a'));
        });

        it('counts as a write to its key (a reading, not a documented fact)', async () => {
            const clock = makeClock();
            const bucket = createFakeR2Bucket({ now: clock.now });
            await bucket.put('a', 'x');

            assertEqual('delete: Rate limit exceeded. (10058)', (await catchAsyncError(() => bucket.delete('a')))?.message);
            assertEqual('x', await readText(bucket, 'a'));

            clock.advance(1000);
            await bucket.delete('a');

            assertMatches(/ \(10058\)$/, (await catchAsyncError(() => bucket.put('a', 'y')))?.message);

            clock.advance(1000);
            await bucket.put('a', 'y');
        });

        it('resolves and stores nothing for a key that is not stored (a reading, not a documented fact)', async () => {
            const bucket = createFakeR2Bucket();

            assertUndefined(await bucket.delete('a'));
            assertEqual(null, await bucket.head('a'));
            assertEqual(0, (await bucket.list()).objects.length);
        });
    });

    describe('list()', ({ it }) => {
        const keysOf = ({ objects }) => objects.map(({ key }) => key).join(',');

        it('lists keys in the order of their UTF-8 bytes', async () => {
            const bucket = await makeBucketWithKeys([ 'b', '\u{1F600}', 'a/b', '\uFFFD', 'a', 'B' ]);
            const page = await bucket.list();

            assertEqual('B,a,a/b,b,\uFFFD,\u{1F600}', keysOf(page));
            assertEqual(false, page.truncated);
            assertEqual(false, 'cursor' in page);
            assertEqual(0, page.delimitedPrefixes.length);
        });

        it('lists the keys under a prefix', async () => {
            const bucket = await makeBucketWithKeys([ 'a/1', 'a/2', 'ab', 'b/1' ]);

            assertEqual('a/1,a/2', keysOf(await bucket.list({ prefix: 'a/' })));
            assertEqual('', keysOf(await bucket.list({ prefix: 'c' })));
        });

        it('pages to the end with limit and cursor, with no cursor on the last page', async () => {
            const bucket = await makeBucketWithKeys([ 'a', 'b', 'c', 'd' ]);
            const first = await bucket.list({ limit: 2 });

            assertEqual('a,b', keysOf(first));
            assertEqual(true, first.truncated);

            const last = await bucket.list({ limit: 2, cursor: first.cursor });

            assertEqual('c,d', keysOf(last));
            assertEqual(false, last.truncated);
            assertEqual(false, 'cursor' in last);
        });

        it('groups keys under a delimiter, each prefix once, across pages', async () => {
            const bucket = await makeBucketWithKeys([ 'x/a', 'x/b/1', 'x/b/2', 'x/c', 'x/d/1', 'y' ]);
            const all = await bucket.list({ prefix: 'x/', delimiter: '/' });

            assertEqual('x/a,x/c', keysOf(all));
            assertEqual('x/b/,x/d/', all.delimitedPrefixes.join(','));

            const seen = [];
            let cursor;

            do {
                // eslint-disable-next-line no-await-in-loop
                const page = await bucket.list({ prefix: 'x/', delimiter: '/', limit: 1, cursor });
                assertEqual(1, page.objects.length + page.delimitedPrefixes.length);
                seen.push(keysOf(page) || page.delimitedPrefixes[0]);
                cursor = page.cursor;
            } while (cursor);

            assertEqual('x/a,x/b/,x/c,x/d/', seen.join(','));
        });

        it('attaches metadata only when include asks for it (a reading, not a documented fact)', async () => {
            const bucket = createFakeR2Bucket();
            await bucket.put('a', 'x', { httpMetadata: { contentType: 'text/css' }, customMetadata: { n: '1' } });

            const [ plain ] = (await bucket.list()).objects;
            const [ http ] = (await bucket.list({ include: [ 'httpMetadata' ] })).objects;
            const [ both ] = (await bucket.list({ include: [ 'httpMetadata', 'customMetadata' ] })).objects;

            assertEqual('key,size,etag,uploaded', Object.keys(plain).join(','));
            assertEqual('text/css', http.httpMetadata.contentType);
            assertUndefined(http.customMetadata);
            assertEqual('1', both.customMetadata.n);
        });

        it('takes a limit from 1 to 1000, and lists 1000 by default', async () => {
            const bucket = await makeBucketWithKeys(Array.from({ length: 1001 }, (_, index) => `k${ index }`));

            assertEqual(1, (await bucket.list({ limit: 1 })).objects.length);
            assertEqual(1000, (await bucket.list({ limit: 1000 })).objects.length);

            const page = await bucket.list();

            assertEqual(1000, page.objects.length);
            assertEqual(true, page.truncated);

            for (const limit of [ 0, 1001, 1.5, '2' ]) {
                // eslint-disable-next-line no-await-in-loop
                assertEqual('TypeError', (await catchAsyncError(() => bucket.list({ limit })))?.name);
            }
        });

        it('refuses a cursor it did not return, and an empty delimiter', async () => {
            const bucket = await makeBucketWithKeys([ 'a' ]);

            for (const options of [ { cursor: 'nope' }, { cursor: '' }, { cursor: '%' }, { cursor: 'null' }, { delimiter: '' } ]) {
                // eslint-disable-next-line no-await-in-loop
                assertEqual('TypeError', (await catchAsyncError(() => bucket.list(options)))?.name);
            }
        });
    });
});
