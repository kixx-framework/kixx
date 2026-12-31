/**
 * Joins names for a sentence: `a`, `a and b`, or `a, b, and c`.
 * @param {string[]} names
 * @returns {string}
 */
export default function joinNames(names) {
    return names.length < 3 ? names.join(' and ') : `${ names.slice(0, -1).join(', ') }, and ${ names.at(-1) }`;
}
