/**
 * Reads what a test needs from a rendered page: the values of its inputs.
 *
 * A page of the Admin Panel can hold a CSRF token or an invite link, and the
 * suite's output is public. Nothing here puts a page, or a value from one, in
 * an error. Nor may a test: check a page with `assert(html.includes(...))`
 * and a message that names what is missing, never with assertMatches(), which
 * shows the page.
 */
import { assert, isNonEmptyString } from 'kixx-assert';


const INPUT_PATTERN = /<input\b[^>]*>/gi;
const ATTRIBUTE_PATTERN = /([a-z][a-z-]*)="([^"]*)"/gi;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': '\'', '#x27': '\'' };
const ENTITY_PATTERN = new RegExp(`&(${ Object.keys(ENTITIES).join('|') });`, 'gi');


/**
 * Returns the values of every input with a name, in the page's order.
 * @param {string} html
 * @param {string} name
 * @returns {string[]}
 */
export function readInputValues(html, name) {
    return readInputs(html)
        .filter((input) => input.name === name)
        .map(({ value }) => value ?? '');
}

/**
 * Returns the value of the input with an id.
 * @param {string} html
 * @param {string} id
 * @returns {string|null} Null when the page has no such input.
 */
export function readInputById(html, id) {
    const input = readInputs(html).find((candidate) => candidate.id === id);

    return input ? input.value ?? '' : null;
}

/**
 * Returns the CSRF token of a page's forms. Every form on a page can use the
 * first one.
 * @param {string} html
 * @returns {string}
 * @throws {AssertionError} When the page has no CSRF field, or an empty one.
 */
export function readCsrfToken(html) {
    const [ token ] = readInputValues(html, 'csrf_token');

    assert(isNonEmptyString(token), 'the page has no CSRF field');

    return token;
}


function readInputs(html) {
    return Array.from(html.matchAll(INPUT_PATTERN), ([ tag ]) => {
        return Object.fromEntries(
            Array.from(tag.matchAll(ATTRIBUTE_PATTERN), ([ , name, value ]) => [ name.toLowerCase(), decodeEntities(value) ]),
        );
    });
}

function decodeEntities(text) {
    return text.replace(ENTITY_PATTERN, (_entity, name) => ENTITIES[name.toLowerCase()]);
}
