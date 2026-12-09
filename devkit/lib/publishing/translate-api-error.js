/**
 * Turns an answer of the Publishing API into the refusal a command throws.
 * @module publishing/translate-api-error
 */

import { describeDeployKeySource } from '../environments/resolve-environment.js';
import UsageError from '../usage-error.js';
import { isNonEmptyString } from '../vendor/kixx-assert/mod.js';
import {
    BuildCodeMismatchError,
    BuildCodeUnknownError,
    BuildNotFoundError,
    BuildPointerConflictError,
    CodeFingerprintMismatchError,
    DeployKeyRejectedError,
    ServerOverloadedError,
    ServerUnreachableError,
} from './refusals.js';


const DISCOVERY_PATHNAME = '/publishing-api/v1/';

/**
 * @typedef {Object} TranslationContext
 * @property {string} environment - The environment's name
 * @property {string} origin - The environment's site origin
 * @property {string} [buildId] - The build the request was about
 * @property {'environment-variable'|'secrets-file'} [deployKeySource] - Where the deploy key was read from. Never the key
 */

/**
 * Returns the refusal for a `PublishingApiError`, or the error itself when
 * the answer is not one a user can act on: that is a defect, and keeps its
 * stack.
 *
 * Each message states the fact and names the environment and its site
 * origin. A caller that knows the next step adds it. The transport error is
 * the refusal's `cause`.
 * @param {Error} error - What the client threw
 * @param {TranslationContext} context
 * @returns {Error}
 */
export default function translateApiError(error, context) {
    if (error?.name !== 'PublishingApiError') {
        return error;
    }

    const { status, apiCode } = error;
    const { environment, origin, buildId, deployKeySource } = context ?? {};

    const site = `the "${ environment }" environment at ${ origin }`;
    const build = isNonEmptyString(buildId) ? `build "${ buildId }"` : 'the build';
    const options = { cause: error };
    const buildOptions = isNonEmptyString(buildId) ? { cause: error, data: { buildId } } : options;

    const originSetting = `app.environments.${ environment }.origin in .kixx/config.json`;
    const keySource = deployKeySource
        ? ` The key was read from ${ describeDeployKeySource(deployKeySource, environment) }.`
        : '';

    // A network failure: the request never got an answer.
    if (status === null) {
        return new ServerUnreachableError(
            `Could not reach ${ site }. Check that the app is running, and that ${ originSetting } is its site origin.`,
            options,
        );
    }

    if (status === 401) {
        return new DeployKeyRejectedError(
            `${ capitalize(site) } refused the deploy key.${ keySource } `
            + 'The server\'s DEPLOY_KEY_HASH must be the hash of this key.',
            options,
        );
    }

    if (status === 429 && apiCode === 'TooManyFailedAttempts') {
        return new UsageError(
            `${ capitalize(site) } is refusing requests from this address, because too many had a wrong deploy key. `
            + `Fix the key first.${ keySource } The server's DEPLOY_KEY_HASH must be the hash of this key. `
            + `Then wait ${ describeWait(error.retryAfterSeconds) } and try again.`,
            options,
        );
    }

    // Every route of a Kixx app's Publishing API answers its discovery
    // request, so this origin is not one.
    if (status === 404 && isDiscovery(error)) {
        return new ServerUnreachableError(
            `No Publishing API answered at ${ origin }, the site origin of the "${ environment }" environment. `
            + `Check that the app running there is a Kixx app, and that ${ originSetting } is its site origin.`,
            options,
        );
    }

    if (status === 503) {
        return new ServerOverloadedError(
            `${ capitalize(site) } is overloaded and did not take the request. Try again later.`,
            options,
        );
    }

    // Only a server newer than 7.0.0-alpha.2 answers this. A command checks
    // a build id itself before any request, and never relies on it.
    if (status === 400 && apiCode === 'InvalidBuildId') {
        return new UsageError(
            `${ capitalize(site) } refused ${ build }: a build id holds only letters, digits, "_", ".", and "-", `
            + 'and does not start with ".".',
            buildOptions,
        );
    }

    if (status === 404 && apiCode === 'BuildNotFound') {
        return new BuildNotFoundError(
            `${ capitalize(build) } has no Release assigned yet in ${ site }.`,
            buildOptions,
        );
    }

    if (status === 409 && apiCode === 'BuildCodeUnknown') {
        return new BuildCodeUnknownError(
            `${ capitalize(build) } has no code recorded in ${ site }, so the server can't tell whether `
            + 'this commit\'s code is the code it runs.',
            buildOptions,
        );
    }

    if (status === 409 && apiCode === 'CodeFingerprintMismatch') {
        return new CodeFingerprintMismatchError(
            `The commit's code differs from the code of ${ build } in ${ site }.`,
            buildOptions,
        );
    }

    if (status === 409 && apiCode === 'BuildCodeMismatch') {
        return new BuildCodeMismatchError(
            `${ capitalize(build) } already names other code in ${ site }.`,
            buildOptions,
        );
    }

    if (status === 412) {
        return new BuildPointerConflictError(
            `Someone else changed the Release of ${ build } in ${ site } while this command ran. `
            + 'Nothing was assigned. Run the same command again.',
            buildOptions,
        );
    }

    return error;
}


function isDiscovery(error) {
    if (error.method !== 'GET') {
        return false;
    }

    try {
        return new URL(error.url).pathname === DISCOVERY_PATHNAME;
    } catch {
        return false;
    }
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

function capitalize(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
}
