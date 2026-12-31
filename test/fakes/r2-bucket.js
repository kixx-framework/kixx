/**
 * A fake of a Workers R2 bucket binding for unit tests, held in memory, and a
 * fake of the `FixedLengthStream` a Worker wraps a stream in to store it.
 *
 * Shared on purpose. Test helpers are normally local to one test file. A fake
 * of a platform service is an exception, because every test of code that uses
 * R2 must meet the same platform rules. Only test code imports this module.
 *
 * What it models, from Cloudflare's documentation:
 *
 * - `head(key)` resolves an object's metadata, and `get(key)` the same with a
 *   `body` stream. Both resolve `null` for a key that isn't stored.
 * - `put(key, value, options)` with a string, an `ArrayBuffer`, a view of one,
 *   a `Blob`, or a `ReadableStream` of known length. The one stream of known
 *   length here is the readable half of a `FakeFixedLengthStream`. Any other
 *   throws the platform's `TypeError`. The options are `httpMetadata` and
 *   `customMetadata`. It resolves the stored object's metadata.
 * - `delete(key)` with one key.
 * - An object has `key`, `size`, `etag` (without quotes), `uploaded` (a
 *   `Date`), `httpMetadata`, and `customMetadata`.
 * - `list(options)` with `prefix`, `limit` (1 to 1000, by default 1000),
 *   `cursor`, `delimiter`, and `include`. Keys come in lexicographic order. It
 *   resolves `objects`, `truncated`, `delimitedPrefixes`, and a `cursor` only
 *   when truncated.
 * - Every read sees the latest write at once, as on R2.
 * - A key is at most 1,024 bytes of UTF-8. A longer one, or one that isn't
 *   valid Unicode, rejects with code 10020.
 * - Metadata is at most 8,192 bytes. More rejects with code 10012.
 * - One write per second to a key. A write less than 1,000 ms after the last
 *   one to the same key rejects with code 10058 (HTTP 429), and the stored
 *   object stays as it was.
 * - An error with a code has it in parentheses at the end of its message, as
 *   in `put: Rate limit exceeded. (10058)`. The documentation gives that form.
 *   The words before the code follow its table of error codes.
 *
 * Where the documentation is silent:
 *
 * - A `delete` counts as a write to its key for the one-per-second limit. This
 *   is the stricter reading. So does a `delete` of a key that isn't stored.
 * - `list` attaches `httpMetadata` and `customMetadata` only when `include`
 *   asks for each. This is the stricter reading.
 * - A `delete` of a key that isn't stored resolves and stores nothing. This is
 *   NOT the stricter reading. The object store port promises a no-op there, the
 *   Cloudflare adapter passes the binding's answer through, and no document
 *   shows an error to model. The case "delete of a missing key" in the object
 *   store conformance suite checks it on real R2.
 * - The metadata limit counts the UTF-8 bytes of every name and value,
 *   `httpMetadata` and `customMetadata` together. One page limits "object
 *   metadata" and another "custom metadata"; counting both is stricter.
 * - In `list`, each delimited prefix counts toward `limit`, as an object does.
 * - An empty key, a `limit` out of range, a `cursor` this bucket didn't return,
 *   and an argument of the wrong type reject.
 * - A `FakeFixedLengthStream` fails when it is given more bytes than its
 *   length, or is closed with fewer, and a `put` of its readable half then
 *   rejects and stores nothing. The messages are the fake's own: never match
 *   them.
 * - A chunk written to one must be an `ArrayBuffer` or a view, not a string.
 *
 * What it doesn't model:
 *
 * - Multipart uploads.
 * - `onlyIf`, ranged reads, checksums, storage classes, and customer keys.
 * - The etag's real value. The fake's is opaque and changes with the content.
 * - A `null` value, `delete` of an array of keys, `httpEtag`, `version`, and
 *   `checksums`.
 * - The `arrayBuffer()`, `text()`, `json()`, and `blob()` readers of a `get`.
 *   Read `body`.
 * - Every field of `httpMetadata` but `contentType`.
 * - A page of `list` shorter than `limit` while more keys remain. R2 may return
 *   one, so read `truncated`, never the number of objects.
 * - A request or response body as a stream of known length.
 * - Per-account limits and the 5 GiB limit of one upload.
 *
 * A method that isn't modeled is left out, so calling it throws. An option or a
 * value that isn't modeled is refused.
 *
 * Documentation, checked 2026-12-29:
 *
 * - https://developers.cloudflare.com/r2/api/workers/workers-api-reference/
 * - https://developers.cloudflare.com/r2/platform/limits/
 * - https://developers.cloudflare.com/r2/api/error-codes/
 *
 * When a run on Cloudflare shows that this fake differs from the platform,
 * fix the fake and pin the difference with a unit test.
 */

const MAX_KEY_BYTES = 1024;
const MAX_METADATA_BYTES = 8192;
const MAX_LIST_LIMIT = 1000;
const MIN_WRITE_INTERVAL_MS = 1000;

const PUT_OPTIONS = [ 'httpMetadata', 'customMetadata' ];
const HTTP_METADATA_FIELDS = [ 'contentType' ];
const LIST_OPTIONS = [ 'prefix', 'limit', 'cursor', 'delimiter', 'include' ];
const LIST_INCLUDES = [ 'httpMetadata', 'customMetadata' ];

const UNKNOWN_LENGTH_MESSAGE = 'Provided readable stream must have a known length '
    + '(request/response body or readable half of FixedLengthStream)';

const textEncoder = new TextEncoder();

// The readable half of every FakeFixedLengthStream.
const fixedLengthReadables = new WeakSet();


/**
 * @typedef {Object} FakeR2Object
 * @property {string} key
 * @property {number} size - In bytes
 * @property {string} etag - Opaque, without quotes
 * @property {Date} uploaded
 * @property {{ contentType: string= }} [httpMetadata] - Left out of a `list`
 *   that didn't include it
 * @property {Object<string, string>} [customMetadata] - Left out of a `list`
 *   that didn't include it
 * @property {ReadableStream} [body] - Only from `get`
 */

/**
 * @typedef {Object} FakeR2Bucket
 * @property {function(string): Promise<?FakeR2Object>} head - Reads metadata
 * @property {function(string): Promise<?FakeR2Object>} get - Reads metadata
 *   and the body
 * @property {function(string, *, Object=): Promise<FakeR2Object>} put -
 *   Creates or replaces an object
 * @property {function(string): Promise<void>} delete - Removes an object
 * @property {function(Object=): Promise<{ objects: FakeR2Object[], truncated: boolean, cursor: (string|undefined), delimitedPrefixes: string[] }>} list -
 *   Reads one page of keys
 */

/**
 * Creates an R2 bucket binding.
 * @param {Object} [options]
 * @param {function(): number} [options.now] - A clock returning milliseconds
 *   since the epoch. It drives `uploaded` and the write rate. The default reads
 *   `Date.now()`.
 * @returns {FakeR2Bucket}
 */
export function createFakeR2Bucket(options) {
    const { now = () => Date.now() } = options ?? {};

    // key → { bytes, etag, uploaded, httpMetadata, customMetadata }
    const entries = new Map();

    // key → the time of the last successful write, in milliseconds
    const lastWrites = new Map();

    function recordWrite(method, key) {
        const writtenAt = now();

        if (lastWrites.has(key) && writtenAt - lastWrites.get(key) < MIN_WRITE_INTERVAL_MS) {
            throw createR2Error(method, 'Rate limit exceeded.', 10058);
        }

        lastWrites.set(key, writtenAt);

        return writtenAt;
    }

    return {
        async head(key, ...rest) {
            assertNoMoreArguments('head', rest);
            assertValidKey('head', key);

            const entry = entries.get(key);

            return entry ? describeObject(key, entry, LIST_INCLUDES) : null;
        },

        async get(key, ...rest) {
            assertNoMoreArguments('get', rest);
            assertValidKey('get', key);

            const entry = entries.get(key);

            if (!entry) {
                return null;
            }

            return { ...describeObject(key, entry, LIST_INCLUDES), body: createBody(entry.bytes) };
        },

        async put(key, value, putOptions) {
            assertValidKey('put', key);
            const metadata = readPutOptions(putOptions);

            // A write is timed when all its bytes are in, so a stream that
            // fails is no write.
            const bytes = await readValue(value);
            const etag = await createEtag(bytes);
            const uploaded = recordWrite('put', key);
            const entry = { ...metadata, bytes, etag, uploaded };

            entries.set(key, entry);

            return describeObject(key, entry, LIST_INCLUDES);
        },

        async delete(key) {
            assertValidKey('delete', key);
            recordWrite('delete', key);
            entries.delete(key);
        },

        async list(listOptions) {
            const { prefix, limit, cursor, delimiter, include } = readListOptions(listOptions);
            const objects = [];
            const delimitedPrefixes = [];
            const keys = [ ...entries.keys() ].filter((key) => key.startsWith(prefix)).sort(compareKeys);
            let last = cursor;
            let truncated = false;

            for (const key of keys) {
                if (last && isListed(key, last)) {
                    continue;
                }
                if (objects.length + delimitedPrefixes.length === limit) {
                    truncated = true;
                    break;
                }

                const end = delimiter === undefined ? -1 : key.indexOf(delimiter, prefix.length);

                if (end === -1) {
                    objects.push(describeObject(key, entries.get(key), include));
                    last = { key };
                } else {
                    const delimitedPrefix = key.slice(0, end + delimiter.length);
                    delimitedPrefixes.push(delimitedPrefix);
                    last = { delimitedPrefix };
                }
            }

            return {
                objects,
                truncated,
                ...(truncated ? { cursor: encodeCursor(last) } : {}),
                delimitedPrefixes,
            };
        },
    };
}

/**
 * Stands in for the Workers runtime's `FixedLengthStream`: an identity
 * transform that must carry exactly the number of bytes it was made with. A
 * class and not a `createFake…` function, because code under test calls it with
 * `new`, as it does the runtime's.
 */
export class FakeFixedLengthStream {
    /**
     * @param {number} length - The number of bytes, a safe integer of 0 or more
     * @throws {TypeError} When the length isn't one
     */
    constructor(length) {
        if (!Number.isSafeInteger(length) || length < 0) {
            throw new TypeError('FixedLengthStream requires a length: an integer of 0 or more');
        }

        let received = 0;

        const { readable, writable } = new TransformStream({
            transform(chunk, controller) {
                const bytes = copyBytes(chunk);

                if (!bytes) {
                    throw new TypeError('FixedLengthStream accepts only an ArrayBuffer or an ArrayBufferView');
                }

                received += bytes.byteLength;

                if (received > length) {
                    throw new TypeError(`FixedLengthStream received more than its ${ length } bytes`);
                }

                controller.enqueue(bytes);
            },
            flush() {
                if (received < length) {
                    throw new TypeError(`FixedLengthStream received ${ received } of its ${ length } bytes`);
                }
            },
        });

        fixedLengthReadables.add(readable);

        this.readable = readable;
        this.writable = writable;
    }
}


function createR2Error(method, message, code) {
    return new Error(`${ method }: ${ message } (${ code })`);
}

function isPlainObject(value) {
    if (value === null || typeof value !== 'object') {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function assertNoMoreArguments(method, rest) {
    if (rest.some((argument) => argument !== undefined)) {
        throw new TypeError(`the fake R2 bucket doesn't model the options of ${ method }()`);
    }
}

function assertKnownMembers(object, name, allowed) {
    if (!isPlainObject(object)) {
        throw new TypeError(`${ name } must be a plain object`);
    }

    for (const member of Object.keys(object)) {
        if (!allowed.includes(member)) {
            throw new TypeError(`the fake R2 bucket doesn't model "${ member }" in ${ name }`);
        }
    }
}

function assertValidKey(method, key) {
    if (typeof key !== 'string') {
        throw new TypeError(`${ method }() requires one key, a string`);
    }
    if (key === '') {
        throw new TypeError(`${ method }() requires a key that isn't empty`);
    }
    if (!key.isWellFormed() || textEncoder.encode(key).byteLength > MAX_KEY_BYTES) {
        throw createR2Error(method, 'Object key contains invalid characters or is too long.', 10020);
    }
}

function readPutOptions(options = {}) {
    assertKnownMembers(options, 'put() options', PUT_OPTIONS);

    const { httpMetadata = {}, customMetadata = {} } = options;

    assertKnownMembers(httpMetadata, 'httpMetadata', HTTP_METADATA_FIELDS);

    if (!isPlainObject(customMetadata)) {
        throw new TypeError('customMetadata must be a plain object');
    }

    let size = 0;

    for (const [ name, value ] of [ ...Object.entries(httpMetadata), ...Object.entries(customMetadata) ]) {
        if (typeof value !== 'string') {
            throw new TypeError(`the metadata "${ name }" must be a string`);
        }
        size += textEncoder.encode(name).byteLength + textEncoder.encode(value).byteLength;
    }

    if (size > MAX_METADATA_BYTES) {
        throw createR2Error('put', 'Your metadata headers exceed the maximum allowed metadata size.', 10012);
    }

    return { httpMetadata: { ...httpMetadata }, customMetadata: { ...customMetadata } };
}

function readListOptions(options = {}) {
    assertKnownMembers(options, 'list() options', LIST_OPTIONS);

    const { prefix = '', limit = MAX_LIST_LIMIT, cursor, delimiter, include = [] } = options;

    if (typeof prefix !== 'string') {
        throw new TypeError('list() "prefix" must be a string');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
        throw new TypeError(`list() "limit" must be an integer from 1 to ${ MAX_LIST_LIMIT }`);
    }
    if (delimiter !== undefined && (typeof delimiter !== 'string' || delimiter === '')) {
        throw new TypeError('list() "delimiter" must be a string that isn\'t empty');
    }
    if (!Array.isArray(include) || !include.every((field) => LIST_INCLUDES.includes(field))) {
        throw new TypeError(`list() "include" must be an array of ${ LIST_INCLUDES.join(' and ') }`);
    }

    return { prefix, limit, delimiter, include, cursor: cursor === undefined ? null : decodeCursor(cursor) };
}

// A copy, so the caller can't change what is stored. Null when the value holds
// no bytes.
function copyBytes(value) {
    if (value instanceof ArrayBuffer) {
        return new Uint8Array(value).slice();
    }
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    }
    return null;
}

async function readValue(value) {
    if (typeof value === 'string') {
        return textEncoder.encode(value);
    }
    if (value instanceof Blob) {
        return new Uint8Array(await value.arrayBuffer());
    }
    if (value instanceof ReadableStream) {
        if (!fixedLengthReadables.has(value)) {
            throw new TypeError(UNKNOWN_LENGTH_MESSAGE);
        }
        return new Uint8Array(await new Response(value).arrayBuffer());
    }

    const bytes = copyBytes(value);

    if (!bytes) {
        throw new TypeError('put() requires a string, an ArrayBuffer, an ArrayBufferView, a Blob, or a ReadableStream');
    }

    return bytes;
}

async function createEtag(bytes) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

    return Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function createBody(bytes) {
    return new ReadableStream({
        start(controller) {
            if (bytes.byteLength > 0) {
                controller.enqueue(bytes.slice());
            }
            controller.close();
        },
    });
}

function describeObject(key, entry, include) {
    const object = { key, size: entry.bytes.byteLength, etag: entry.etag, uploaded: new Date(entry.uploaded) };

    for (const field of include) {
        object[field] = { ...entry[field] };
    }

    return object;
}

// By UTF-8 bytes. JavaScript's own order is by UTF-16 code units, which differs
// for characters above U+FFFF.
function compareKeys(a, b) {
    const left = textEncoder.encode(a);
    const right = textEncoder.encode(b);
    const length = Math.min(left.byteLength, right.byteLength);

    for (let i = 0; i < length; i += 1) {
        if (left[i] !== right[i]) {
            return left[i] - right[i];
        }
    }

    return left.byteLength - right.byteLength;
}

// Whether an earlier page, or this one, already covered the key. `last` is the
// last thing listed: a key, or a prefix that stands for every key under it.
function isListed(key, last) {
    if (last.delimitedPrefix !== undefined) {
        return key.startsWith(last.delimitedPrefix) || compareKeys(key, last.delimitedPrefix) < 0;
    }
    return compareKeys(key, last.key) <= 0;
}

function encodeCursor(last) {
    return encodeURIComponent(JSON.stringify(last));
}

function decodeCursor(cursor) {
    let last = null;

    try {
        last = JSON.parse(decodeURIComponent(cursor));
    } catch {
        // Refused below.
    }

    if (typeof last?.key !== 'string' && typeof last?.delimitedPrefix !== 'string') {
        throw new TypeError('list() "cursor" must be one that list() returned');
    }

    return last;
}
