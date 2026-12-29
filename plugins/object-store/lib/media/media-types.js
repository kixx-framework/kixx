// The bucket every environment of a site shares. Not configurable: a page
// refers to media by a path with no bucket in it.
export const MEDIA_BUCKET = 'media';

/**
 * Every type media can have, each with the one extension its URLs use.
 *
 * SVG is left out on purpose: it can hold scripts. A type belongs here only
 * when recognizeMediaType() knows it by its bytes.
 */
export const MEDIA_TYPES = Object.freeze([
    Object.freeze({ contentType: 'image/jpeg', extension: 'jpg' }),
    Object.freeze({ contentType: 'image/png', extension: 'png' }),
    Object.freeze({ contentType: 'image/webp', extension: 'webp' }),
    Object.freeze({ contentType: 'image/gif', extension: 'gif' }),
    Object.freeze({ contentType: 'image/avif', extension: 'avif' }),
]);
