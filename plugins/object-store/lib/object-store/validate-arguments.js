import {
    AssertionError,
    assert,
    assertNonEmptyString,
    isString,
    isUndefined,
} from '../../../../kixx/assertions/mod.js';


// deno-lint-ignore no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1F\x7F]/; // eslint-disable-line no-control-regex

// The limit of R2 and S3.
const MAX_KEY_BYTES = 1024;

// The longest file name the common file systems take.
const MAX_KEY_SEGMENT_BYTES = 255;

const textEncoder = new TextEncoder();


/**
 * Refuses a key that some adapter can't store, so every adapter refuses it.
 * The rules are listed in the port's contract, under "Keys".
 *
 * @param {string} key
 * @throws {AssertionError} When the key breaks a rule
 */
export function assertValidKey(key) {
    assertNonEmptyString(key, 'ObjectStore key must be a non-empty string');

    if (CONTROL_CHAR_PATTERN.test(key)) {
        throw new AssertionError('ObjectStore key contains illegal control characters');
    }
    if (!key.isWellFormed()) {
        throw new AssertionError('ObjectStore key must be valid Unicode');
    }
    if (key.startsWith('/')) {
        throw new AssertionError('ObjectStore key must not begin with "/"');
    }
    if (textEncoder.encode(key).byteLength > MAX_KEY_BYTES) {
        throw new AssertionError(`ObjectStore key must not exceed ${ MAX_KEY_BYTES } bytes`);
    }

    for (const segment of key.split('/')) {
        // A file system reads "a//b" as "a/b", and "a/" as "a".
        if (segment === '') {
            throw new AssertionError('ObjectStore key must not end with "/" or contain "//"');
        }
        if (segment === '.' || segment === '..') {
            throw new AssertionError('ObjectStore key must not contain a "." or ".." path segment');
        }
        if (textEncoder.encode(segment).byteLength > MAX_KEY_SEGMENT_BYTES) {
            throw new AssertionError(`ObjectStore key must not contain a path segment over ${ MAX_KEY_SEGMENT_BYTES } bytes`);
        }
    }
}

/**
 * Checks the body of a `put()`, and the content length given with it.
 *
 * @param {ReadableStream|ArrayBuffer|ArrayBufferView|string|Blob} body
 * @param {number} [contentLength] - Required when the body is a stream
 * @throws {AssertionError} When the body has a type no adapter takes, or a stream is locked or has no content length
 */
export function assertValidBody(body, contentLength) {
    const isStream = body instanceof ReadableStream;

    assert(
        isStream
            || body instanceof Blob
            || body instanceof ArrayBuffer
            || ArrayBuffer.isView(body)
            || isString(body),
        'ObjectStore body must be a ReadableStream, Blob, ArrayBuffer, ArrayBufferView, or string',
    );

    if (isStream) {
        assert(!body.locked, 'ObjectStore body must be a ReadableStream nobody is reading');
    }

    if (isUndefined(contentLength)) {
        assert(!isStream, 'ObjectStore requires a "contentLength" with a ReadableStream body');
        return;
    }

    assert(
        Number.isSafeInteger(contentLength) && contentLength >= 0,
        'ObjectStore "contentLength" must be a nonnegative safe integer when provided',
    );
}
