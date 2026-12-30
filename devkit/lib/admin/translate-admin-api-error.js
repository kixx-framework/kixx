/**
 * Turns the answers every Admin API request with the deploy key can meet
 * into the refusals a command throws. Each command that uses the Admin API
 * handles the answers of its own endpoint first, then calls this.
 * @module admin/translate-admin-api-error
 */

import AdminApiError from './admin-api-error.js';
import { describeDeployKeySource } from '../environments/resolve-environment.js';
import { DeployKeyRejectedError, ServerOverloadedError, ServerUnreachableError } from '../publishing/refusals.js';
import UsageError from '../usage-error.js';


const TOO_MANY_FAILED_ATTEMPTS = 'TooManyFailedAttempts';


/**
 * @typedef {Object} AdminApiTarget
 * @property {string} environment - The environment's name
 * @property {string} origin - Its site origin
 * @property {'environment-variable'|'secrets-file'} [deployKeySource] - Where the deploy key was read from. Never the key
 */

/**
 * @param {*} error - What the Admin API client threw
 * @param {AdminApiTarget} target
 * @returns {*} The refusal to throw, or `error` itself when nothing here accounts for it
 */
export function translateAdminApiError(error, target) {
    // A devkit class, so instanceof is safe, and matches its subclasses.
    if (!(error instanceof AdminApiError)) {
        return error;
    }

    const { status, apiCode } = error;
    const site = describeSite(target);
    const keySource = target.deployKeySource
        ? ` The key was read from ${ describeDeployKeySource(target.deployKeySource, target.environment) }.`
        : '';

    if (status === null) {
        return new ServerUnreachableError(
            `Could not reach ${ site }. Check that the app is running, and that `
            + `app.environments.${ target.environment }.origin in .kixx/config.json is its site origin.`,
            { cause: error },
        );
    }

    if (status === 401) {
        return new DeployKeyRejectedError(
            `${ capitalize(site) } refused the deploy key.${ keySource } `
            + 'The server\'s DEPLOY_KEY_HASH must be the hash of this key.',
            { cause: error },
        );
    }

    if (status === 429 && apiCode === TOO_MANY_FAILED_ATTEMPTS) {
        return new UsageError(
            `${ capitalize(site) } is refusing requests from this address, because too many had a wrong deploy key. `
            + `Fix the key first.${ keySource } The server's DEPLOY_KEY_HASH must be the hash of this key. `
            + `Then wait ${ describeWait(error.retryAfterSeconds) } and try again.`,
            { cause: error },
        );
    }

    if (status === 503) {
        return new ServerOverloadedError(
            `${ capitalize(site) } is overloaded and did not take the request. Try again later.`,
            { cause: error },
        );
    }

    return error;
}

/**
 * Names an environment's site in a message.
 * @param {AdminApiTarget} target
 * @returns {string}
 */
export function describeSite(target) {
    return `the "${ target.environment }" environment at ${ target.origin }`;
}

/**
 * Starts a sentence with `describeSite()`'s text.
 * @param {string} text
 * @returns {string}
 */
export function capitalize(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

function describeWait(seconds) {
    if (!Number.isInteger(seconds) || seconds < 0) {
        return 'a few minutes';
    }

    if (seconds < 120) {
        return seconds === 1 ? '1 second' : `${ seconds } seconds`;
    }

    return `about ${ Math.ceil(seconds / 60) } minutes`;
}
