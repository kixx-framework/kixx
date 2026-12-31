/**
 * The files the media tests upload: a real one-pixel image of every type a
 * site takes, and two files it refuses.
 *
 * Nothing deletes from a media bucket, and a test account's is no exception.
 * So a test uploads these images and no other: the same bytes make the same
 * object on every run, and the bucket never grows. Never change an image's
 * bytes, and never upload a made-up or random one.
 */
import {
    AVIF,
    GIF_87A,
    JPEG,
    PNG,
    WEBP,
} from '../../../test/plugins/object-store/lib/media/image-fixtures.js';


/** @type {Array<{ name: string, contentType: string, bytes: Uint8Array }>} */
export const MEDIA_IMAGES = Object.freeze([
    Object.freeze({ name: 'pixel.jpg', contentType: 'image/jpeg', bytes: JPEG }),
    Object.freeze({ name: 'pixel.png', contentType: 'image/png', bytes: PNG }),
    Object.freeze({ name: 'pixel.webp', contentType: 'image/webp', bytes: WEBP }),
    Object.freeze({ name: 'pixel.gif', contentType: 'image/gif', bytes: GIF_87A }),
    Object.freeze({ name: 'pixel.avif', contentType: 'image/avif', bytes: AVIF }),
]);

/** @type {Array<{ name: string, bytes: Uint8Array }>} */
export const REFUSED_FILES = Object.freeze([
    Object.freeze({
        name: 'drawing.svg',
        bytes: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'),
    }),
    Object.freeze({ name: 'note.txt', bytes: new TextEncoder().encode('Not an image.') }),
]);

/**
 * The path a site serves an image at: `/media/<sha256>.<ext>`.
 *
 * @param {{ name: string, bytes: Uint8Array }} image - One of MEDIA_IMAGES
 * @returns {Promise<string>}
 */
export async function getMediaPath({ name, bytes }) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');

    return `/media/${ sha256 }.${ name.split('.').pop() }`;
}

/**
 * Whether two byte sequences are the same.
 *
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean}
 */
export function isSameBytes(a, b) {
    return a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]);
}
