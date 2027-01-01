import process from 'node:process';
import { describe } from 'kixx-test';
import { assert, assertNonEmptyString, isFunction, isNonEmptyString } from 'kixx-assert';


// The targets the runner knows by name (`--local`, `--cloudflare`,
// `--nodejs`, `--deno`).
const TARGET_NAMES = Object.freeze([ 'local', 'cloudflare', 'nodejs', 'deno' ]);


/**
 * Returns the integration target's base URL without a trailing slash.
 * @returns {string} Absolute HTTP or HTTPS target URL.
 * @throws {AssertionError} When INTEGRATION_TESTS_BASE_URL is not set
 */
export function getBaseUrl() {
    assertNonEmptyString(process.env.INTEGRATION_TESTS_BASE_URL, 'INTEGRATION_TESTS_BASE_URL');
    return process.env.INTEGRATION_TESTS_BASE_URL.replace(/\/$/, '');
}

/**
 * Returns the target's deploy key from INTEGRATION_TESTS_DEPLOY_KEY.
 *
 * The key is a secret. Send it only in a request's Authorization header, and
 * never print it, log it, or put it in an assertion message.
 *
 * @returns {string|null} The deploy key, or null when none is set.
 */
export function getDeployKey() {
    const deployKey = process.env.INTEGRATION_TESTS_DEPLOY_KEY;
    return isNonEmptyString(deployKey) ? deployKey : null;
}

/**
 * Returns the account of the target's first administrator, from
 * INTEGRATION_TESTS_ADMIN_EMAIL and INTEGRATION_TESTS_ADMIN_PASSWORD.
 * `run-local.js` creates it and sets both. On any other target the operator
 * does; see README.md.
 *
 * Call it in a test or a `before`, never while a test file is imported: then
 * a run without the account fails only the tests that sign in.
 *
 * The password is a secret. Send it only to the target, and never print it,
 * log it, or put it in an assertion message.
 *
 * @returns {{ emailAddress: string, password: string }}
 * @throws {AssertionError} When either variable is not set. The message names both, and shows no value.
 */
export function getAdministrator() {
    const emailAddress = process.env.INTEGRATION_TESTS_ADMIN_EMAIL;
    const password = process.env.INTEGRATION_TESTS_ADMIN_PASSWORD;

    assert(
        isNonEmptyString(emailAddress) && isNonEmptyString(password),
        'INTEGRATION_TESTS_ADMIN_EMAIL and INTEGRATION_TESTS_ADMIN_PASSWORD must both be set to sign in to the '
        + 'target\'s Admin Panel: the account of its first administrator (see test-app/README.md)',
    );

    return { emailAddress, password };
}

/**
 * Returns the name of the target the runner was pointed at, from
 * INTEGRATION_TESTS_TARGET.
 *
 * @returns {'local'|'cloudflare'|'nodejs'|'deno'|null} Null for a target given by
 *   URL (`--base-url`): nothing is known about it.
 */
export function getTarget() {
    const target = process.env.INTEGRATION_TESTS_TARGET;
    return TARGET_NAMES.includes(target) ? target : null;
}

/**
 * Returns the name of the environment the target's server should run as,
 * from INTEGRATION_TESTS_ENVIRONMENT, or `production` when none is set.
 *
 * A host that serves a second environment on the same branch, such as S18's
 * separate Deno host (`deno-host`), runs under that environment's name, so
 * the operator names it here.
 *
 * @returns {string} The expected environment name.
 */
export function getExpectedEnvironment() {
    const environment = process.env.INTEGRATION_TESTS_ENVIRONMENT;
    return isNonEmptyString(environment) ? environment : 'production';
}

/**
 * Registers a describe block only when the run's target is one of those
 * named. On any other target, and on one given by URL, it registers nothing,
 * so the block's tests are not reported at all.
 *
 * @param {string[]} targets - Any of `local`, `cloudflare`, `nodejs`, `deno`.
 * @param {string} name - The block's name.
 * @param {Function} fn - The block, as for `describe`.
 * @param {Object} [opts] - As for `describe`.
 * @throws {AssertionError} When a target's name is not one the runner knows.
 */
export function describeOnTarget(targets, name, fn, opts) {
    assert(
        Array.isArray(targets) && targets.length > 0 && targets.every((target) => TARGET_NAMES.includes(target)),
        `describeOnTarget: targets must name one or more of ${ TARGET_NAMES.join(', ') }`,
    );
    assertNonEmptyString(name, 'describeOnTarget: name');
    assert(isFunction(fn), 'describeOnTarget: fn must be a function');

    if (targets.includes(getTarget())) {
        describe(name, fn, opts);
    }
}

/**
 * Sends a request to the target with the deploy key as a bearer token.
 *
 * Redirects aren't followed, so the key goes only to the target. An error
 * from here names the method and the path and nothing else: never the key,
 * a header, or the cause, which could hold one.
 *
 * @param {string} pathname - The path on the target, with a leading slash and any query string.
 * @param {Object} [init] - As for `fetch`. Its `authorization` header and `redirect` are replaced.
 * @returns {Promise<Response>}
 * @throws {AssertionError} When INTEGRATION_TESTS_DEPLOY_KEY is not set
 * @throws {Error} When the request fails
 */
export async function fetchWithDeployKey(pathname, init = {}) {
    assert(
        isNonEmptyString(pathname) && pathname.startsWith('/'),
        'fetchWithDeployKey: pathname must start with a slash',
    );

    const deployKey = getDeployKey();

    // The message must not show the value.
    assert(deployKey !== null, 'INTEGRATION_TESTS_DEPLOY_KEY must be set to call a protected route');

    const headers = new Headers(init.headers);

    headers.set('authorization', `Bearer ${ deployKey }`);

    try {
        return await fetch(`${ getBaseUrl() }${ pathname }`, { ...init, headers, redirect: 'manual' });
    } catch {
        throw new Error(`The request failed: ${ init.method ?? 'GET' } ${ pathname }`);
    }
}
