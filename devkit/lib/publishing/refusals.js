/**
 * What the Publishing API refuses, as the errors a command throws. The first
 * four each have a row in `lib/exit-codes.js`, named after the server's own
 * error code. The other four exit 2.
 *
 * Each takes `(message, { cause, data })`. A plain-object `data` goes into
 * the `--json` failure envelope, so never put a secret in it.
 * @module publishing/refusals
 */

import UsageError from '../usage-error.js';
import { isPlainObject } from '../vendor/kixx-assert/mod.js';


// Not exported: nothing throws it, so it is never an `error.code`.
class PublishingRefusal extends UsageError {
    constructor(message, options) {
        super(message, options);

        if (isPlainObject(options?.data)) {
            this.data = options.data;
        }
    }
}

/**
 * The commit's code differs from the build's code.
 */
export class CodeFingerprintMismatchError extends PublishingRefusal {
    static code = 'CodeFingerprintMismatch';
}

/**
 * The build has no code recorded.
 */
export class BuildCodeUnknownError extends PublishingRefusal {
    static code = 'BuildCodeUnknown';
}

/**
 * The build id already names other code.
 */
export class BuildCodeMismatchError extends PublishingRefusal {
    static code = 'BuildCodeMismatch';
}

/**
 * The build has no Release assigned yet.
 */
export class BuildNotFoundError extends PublishingRefusal {
    static code = 'BuildNotFound';
}

/**
 * The server refused the deploy key.
 */
export class DeployKeyRejectedError extends PublishingRefusal {}

/**
 * The request never got an answer from a Publishing API.
 */
export class ServerUnreachableError extends PublishingRefusal {}

/**
 * The server stayed overloaded through every retry.
 */
export class ServerOverloadedError extends PublishingRefusal {}

/**
 * Someone else changed the build's Release between the read and the write.
 */
export class BuildPointerConflictError extends PublishingRefusal {}
