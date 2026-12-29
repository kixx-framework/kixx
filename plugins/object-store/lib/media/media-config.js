import {
    assert,
    isPlainObject,
} from '../../../../kixx/assertions/mod.js';
import { MEDIA_BUCKET, MEDIA_TYPES } from './media-types.js';


/**
 * What an upload may be, from the app's config. Use it to refuse a declared
 * size before reading a body, or to show the limits to a person.
 *
 * @param {Object} context - Request or application context
 * @returns {{ maxUploadBytes: number, allowedTypes: string[] }}
 */
export function getMediaLimits(context) {
    const { maxUploadBytes, allowedTypes } = context.config.env.MEDIA;

    return { maxUploadBytes, allowedTypes: allowedTypes.slice() };
}

/**
 * @param {Object} env - The environment's config
 * @throws {AssertionError} When MEDIA is invalid, or OBJECT_STORE.buckets has no media bucket. The message names the config path.
 */
export function assertValidMediaConfig(env) {
    const { MEDIA: media, OBJECT_STORE: objectStore } = env;
    const contentTypes = MEDIA_TYPES.map(({ contentType }) => contentType);

    assert(isPlainObject(media), 'MEDIA must be an object');

    assert(
        Number.isSafeInteger(media.maxUploadBytes) && media.maxUploadBytes > 0,
        'MEDIA.maxUploadBytes must be a positive integer, a number of bytes',
    );

    const { allowedTypes } = media;

    assert(
        Array.isArray(allowedTypes)
            && allowedTypes.length > 0
            && new Set(allowedTypes).size === allowedTypes.length
            && allowedTypes.every((type) => contentTypes.includes(type)),
        `MEDIA.allowedTypes must list one or more of ${ contentTypes.join(', ') }, each once`,
    );

    assert(
        isPlainObject(objectStore?.buckets) && Object.hasOwn(objectStore.buckets, MEDIA_BUCKET),
        `OBJECT_STORE.buckets.${ MEDIA_BUCKET } must be declared: it holds the site's media`,
    );
}
