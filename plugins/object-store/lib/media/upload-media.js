import { assert } from '../../../../kixx/assertions/mod.js';
import { PayloadTooLargeError, UnsupportedMediaTypeError } from '../../../../kixx/errors/mod.js';
import { sha256Hex } from '../../../../kixx/utils/crypto.js';
import { getMediaLimits } from './media-config.js';
import { MEDIA_BUCKET, MEDIA_TYPES } from './media-types.js';
import { recognizeMediaType } from './recognize-media-type.js';


/**
 * @typedef {Object} UploadedMedia
 * @property {string} path - Where the site serves it: `/media/<sha256>.<ext>`
 * @property {string} key - Its key in the media bucket: `<sha256>.<ext>`
 * @property {string} sha256 - In lowercase hex
 * @property {string} contentType
 * @property {number} size - In bytes
 * @property {boolean} created - False when the site already had it
 */

/**
 * Stores an image in the site's media bucket. Every way to upload media goes
 * through here, so each applies the same limits.
 *
 * The bytes decide the type, whatever the caller was told it is. They also
 * decide the key, so the same bytes always have the same path, and what a path
 * serves never changes. Nothing deletes media.
 *
 * @param {import('../../../../kixx/context/request-context.js').default} context
 * @param {ArrayBuffer|Uint8Array} bytes - The whole file
 * @returns {Promise<UploadedMedia>}
 * @throws {PayloadTooLargeError} With code `MediaTooLarge` when it is over `MEDIA.maxUploadBytes`
 * @throws {UnsupportedMediaTypeError} With code `MediaTypeNotAllowed` when it is not one of `MEDIA.allowedTypes`
 * @throws {OperationalError} When the object store fails
 */
export default async function uploadMedia(context, bytes) {
    assert(
        bytes instanceof ArrayBuffer || bytes instanceof Uint8Array,
        'uploadMedia() requires an ArrayBuffer or a Uint8Array',
    );

    const file = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const size = file.byteLength;
    const { maxUploadBytes, allowedTypes } = getMediaLimits(context);

    if (size > maxUploadBytes) {
        throw new PayloadTooLargeError(
            `The file is too large. The most is ${ maxUploadBytes } bytes.`,
            { code: 'MediaTooLarge' },
        );
    }

    const contentType = recognizeMediaType(file);

    if (!allowedTypes.includes(contentType)) {
        throw new UnsupportedMediaTypeError(
            `The file is not an image of an allowed type. Allowed: ${ allowedTypes.join(', ') }.`,
            { code: 'MediaTypeNotAllowed' },
        );
    }

    const { extension } = MEDIA_TYPES.find((type) => type.contentType === contentType);
    const sha256 = await sha256Hex(file);
    const key = `${ sha256 }.${ extension }`;
    const created = await storeOnce(context, key, file, contentType);

    return { path: `/media/${ key }`, key, sha256, contentType, size, created };
}

// Resolves true when this call stored the object, and false when it was
// already there.
async function storeOnce(context, key, file, contentType) {
    const store = context.getService('ObjectStore');

    if (await store.head(context, MEDIA_BUCKET, key)) {
        return false;
    }

    try {
        await store.put(context, MEDIA_BUCKET, key, file, { contentType });
    } catch (error) {
        // Another upload of the same bytes may have won: R2 takes one write a
        // second to a key.
        const stored = await store.head(context, MEDIA_BUCKET, key).catch(() => null);

        if (!stored) {
            throw error;
        }

        return false;
    }

    return true;
}
