import { BadRequestError } from '../errors/mod.js';


/**
 * Runs a path-to-regexp match function on a part of a request's URL.
 *
 * The match function percent-decodes each captured parameter, and throws a
 * URIError for an escape that isn't valid UTF-8, such as `%ff`. The client
 * wrote that escape, so it is a bad request and not an internal failure. Any
 * other error is passed on unchanged.
 * @param {function(string): ({params: Object}|false)} match - Function made by path-to-regexp's match()
 * @param {string} value - Pathname or reversed hostname of the request
 * @returns {{params: Object}|false} The match, or false when the pattern doesn't match
 * @throws {BadRequestError} When a captured parameter can't be percent-decoded
 */
export default function matchRequestPattern(match, value) {
    try {
        return match(value);
    } catch (cause) {
        if (cause instanceof URIError) {
            throw new BadRequestError('The request URL has an invalid percent-encoded character', { cause });
        }

        throw cause;
    }
}
