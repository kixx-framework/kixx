/**
 * Cloudflare failures a script handles differently, as the errors a command
 * throws. `WorkerVersionNotDeployedError` and `DeployIncompleteError` each
 * have a row in `lib/exit-codes.js`; the other two exit 2 with their class
 * name as `error.code`.
 *
 * Each takes `(message, { cause, data })`. A plain-object `data` goes into
 * the `--json` failure envelope, so never put a secret in it.
 * @module cloudflare/errors
 */

import UsageError from '../usage-error.js';
import { isPlainObject } from '../vendor/kixx-assert/mod.js';


// Not exported: nothing throws it, so it is never an `error.code`.
class CloudflareRefusal extends UsageError {
    constructor(message, options) {
        super(message, options);

        if (isPlainObject(options?.data)) {
            this.data = options.data;
        }
    }
}

/**
 * The Worker's newest version is not the one it serves, so a secret change
 * would put that version live. `data`: `{ worker, latestVersionId, servedVersionIds }`.
 */
export class WorkerVersionNotDeployedError extends CloudflareRefusal {
    static code = 'WorkerVersionNotDeployed';
}

/**
 * A deploy that uploads the code before the content put the code live, and
 * then could not publish the content: pages answer 503 until the deploy is
 * run again. `data`: `{ buildId, versionId, stage }`, where `stage` is
 * `waiting` (the new build never answered) or `publishing`.
 */
export class DeployIncompleteError extends CloudflareRefusal {
    static code = 'DeployIncomplete';
}

/**
 * A request never got an answer from Cloudflare, after any retries. Running
 * the command again is safe.
 */
export class CloudflareUnreachableError extends CloudflareRefusal {}

/**
 * Cloudflare answered 429: the token is blocked for a while. `data`:
 * `{ retryAfterSeconds }`, null when Cloudflare named no wait.
 */
export class CloudflareRateLimitedError extends CloudflareRefusal {
    constructor(message, options) {
        super(message, options);

        this.retryAfterSeconds = options?.data?.retryAfterSeconds ?? null;
    }
}
