import { BadRequestError } from '../../../../kixx/errors/mod.js';


/**
 * Expected input error thrown when a public document-store cursor is
 * malformed, or was issued for a different query than the one it is replayed
 * against.
 *
 * It is a `BadRequestError`, so a transport that maps errors to responses
 * answers 400. Callers that need another response, such as a migration run
 * that needs `force`, match `name` or `code`.
 * @extends BadRequestError
 */
export default class InvalidCursorError extends BadRequestError {
    constructor() {
        super('Invalid document store cursor', {
            name: 'InvalidCursorError',
            code: 'InvalidCursorError',
        });
    }
}
