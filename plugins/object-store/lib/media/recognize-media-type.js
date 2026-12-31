// The longest AVIF file type box that is read. Real ones are under 64 bytes.
const MAX_FTYP_BYTES = 512;

const PNG_SIGNATURE = '\x89PNG\r\n\x1A\n';


/**
 * Tells an image's type from its first bytes. It decodes nothing, so a file
 * that only begins like an image passes: serve media with its own type and
 * `nosniff`, and a browser never runs it as something else.
 *
 * @param {Uint8Array} bytes
 * @returns {string|null} One of the five content types of media, or null
 */
export function recognizeMediaType(bytes) {
    if (readAscii(bytes, 0, 3) === '\xFF\xD8\xFF') {
        return 'image/jpeg';
    }
    if (readAscii(bytes, 0, 8) === PNG_SIGNATURE) {
        return 'image/png';
    }
    if ([ 'GIF87a', 'GIF89a' ].includes(readAscii(bytes, 0, 6))) {
        return 'image/gif';
    }
    if (readAscii(bytes, 0, 4) === 'RIFF' && readAscii(bytes, 8, 12) === 'WEBP') {
        return 'image/webp';
    }
    if (isAvif(bytes)) {
        return 'image/avif';
    }
    return null;
}

// AVIF begins with a box: its size in 4 bytes, "ftyp", a major brand, a minor
// version, and any number of compatible brands, 4 bytes each.
function isAvif(bytes) {
    if (bytes.byteLength < 16 || readAscii(bytes, 4, 8) !== 'ftyp') {
        return false;
    }

    const boxSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);

    if (boxSize < 16 || boxSize > bytes.byteLength) {
        return false;
    }

    const isAvifBrand = (offset) => [ 'avif', 'avis' ].includes(readAscii(bytes, offset, offset + 4));

    if (isAvifBrand(8)) {
        return true;
    }

    for (let offset = 16; offset + 4 <= Math.min(boxSize, MAX_FTYP_BYTES); offset += 4) {
        if (isAvifBrand(offset)) {
            return true;
        }
    }

    return false;
}

// One character for each byte. Shorter than asked when the bytes run out, so
// it never equals a whole signature.
function readAscii(bytes, start, end) {
    return String.fromCharCode(...bytes.subarray(start, end));
}
