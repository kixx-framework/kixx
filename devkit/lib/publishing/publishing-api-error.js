import { isNonEmptyString } from '../vendor/kixx-assert/mod.js';


/**
 * A Publishing API request that failed, with the protocol details a caller
 * branches on. It is a defect unless `translateApiError()` knows the answer:
 * see `translate-api-error.js`.
 */
export default class PublishingApiError extends Error {

    /**
     * @param {string} message - What failed, with the deploy key already redacted
     * @param {Object} options - Request failure details
     * @param {?number} options.status - HTTP status, or null for a network failure
     * @param {Object[]} [options.errors] - JSON:API error objects
     * @param {string} options.method - HTTP method
     * @param {string} options.url - Request URL
     * @param {number} options.attempts - Number of attempts made
     * @param {?number} [options.retryAfterSeconds] - The response's `Retry-After`, in seconds
     * @param {Error} [options.cause] - Underlying failure
     */
    constructor(message, options) {
        const {
            status,
            errors = [],
            method,
            url,
            attempts,
            retryAfterSeconds = null,
            cause,
        } = options ?? {};

        super(message, cause ? { cause } : undefined);

        Object.defineProperties(this, {
            name: {
                enumerable: true,
                value: this.constructor.name,
            },
            code: {
                enumerable: true,
                value: this.constructor.name,
            },
            status: {
                enumerable: true,
                value: status,
            },
            // The server's own name for the failure: the code of its first
            // error object, or null when it sent none.
            apiCode: {
                enumerable: true,
                value: readApiCode(errors),
            },
            errors: {
                enumerable: true,
                value: [ ...errors ],
            },
            method: {
                enumerable: true,
                value: method,
            },
            url: {
                enumerable: true,
                value: url,
            },
            attempts: {
                enumerable: true,
                value: attempts,
            },
            retryAfterSeconds: {
                enumerable: true,
                value: retryAfterSeconds,
            },
        });
    }
}


function readApiCode(errors) {
    const code = errors[0]?.code;

    return isNonEmptyString(code) ? code : null;
}
