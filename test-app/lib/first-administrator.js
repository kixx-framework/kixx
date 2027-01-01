/**
 * Creates the first administrator of a test app, the way anyone without a
 * browser does: one request to the admin plugin's accept-invite endpoint,
 * with the server's ADMIN_BOOTSTRAP_TOKEN as the invite. It works once in the
 * life of the app's document store.
 *
 * `fetch` and the clock come from the caller. The bootstrap token and the
 * password are secrets: they go in the request, and in no error this module
 * makes.
 */
import { assert, isFunction, isNonEmptyString } from '../../kixx/assertions/mod.js';
import { OperationalError } from '../../kixx/errors/mod.js';
import { SYSTEM_CLOCK } from './server-process.js';


const ACCEPT_INVITE_PATHNAME = '/admin-api/v1/users/invite';
const JSON_API = 'application/vnd.api+json';
const REQUEST_TIMEOUT_MS = 10000;

// What an error code the server answers looks like. Anything else isn't
// repeated.
const ERROR_CODE_PATTERN = /^[A-Za-z]{1,64}$/;


/**
 * @param {Object} options
 * @param {Function} options.fetch
 * @param {import('./server-process.js').Clock} [options.clock]
 * @param {string} options.baseUrl - The test app's origin.
 * @param {string} options.bootstrapToken - The ADMIN_BOOTSTRAP_TOKEN the server runs with. Never print it.
 * @param {string} options.emailAddress
 * @param {string} options.password - At least 12 characters. Never print it.
 * @returns {Promise<void>}
 * @throws {AssertionError} When an option is of the wrong type
 * @throws {OperationalError} `FirstAdministratorNotCreated` when the request fails or isn't answered 201. It names the status and the server's error codes only, and has no cause.
 */
export async function createFirstAdministrator(options) {
    const {
        fetch: sendRequest,
        clock = SYSTEM_CLOCK,
        baseUrl,
        bootstrapToken,
        emailAddress,
        password,
    } = options ?? {};

    assert(isFunction(sendRequest), 'createFirstAdministrator: fetch must be a function');

    // None of these messages may show the value.
    assert(isNonEmptyString(baseUrl), 'createFirstAdministrator: baseUrl must be a non-empty string');
    assert(isNonEmptyString(bootstrapToken), 'createFirstAdministrator: bootstrapToken must be a non-empty string');
    assert(isNonEmptyString(emailAddress), 'createFirstAdministrator: emailAddress must be a non-empty string');
    assert(isNonEmptyString(password), 'createFirstAdministrator: password must be a non-empty string');

    const controller = new AbortController();
    const timer = clock.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    let status;
    let text;

    try {
        const response = await sendRequest(new URL(ACCEPT_INVITE_PATHNAME, baseUrl).href, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${ bootstrapToken }`,
                'content-type': JSON_API,
            },
            body: JSON.stringify({ data: { type: 'AdminUser', attributes: { emailAddress, password } } }),
            // The token goes to the test app alone.
            redirect: 'manual',
            signal: controller.signal,
        });

        status = response.status;
        text = await response.text();
    } catch {
        // No cause: nothing says what it holds.
        throw createError(`The request failed: POST ${ ACCEPT_INVITE_PATHNAME }`);
    } finally {
        clock.clearTimeout(timer);
    }

    if (status !== 201) {
        const codes = readErrorCodes(text);

        throw createError(
            `POST ${ ACCEPT_INVITE_PATHNAME } answered ${ status }${ codes.length > 0 ? ` (${ codes.join(', ') })` : '' }`,
        );
    }
}


function createError(message) {
    return new OperationalError(message, { code: 'FirstAdministratorNotCreated' });
}

// The codes alone: an error's text could repeat what was sent.
function readErrorCodes(text) {
    try {
        return JSON.parse(text).errors
            .map(({ code }) => code)
            .filter((code) => isNonEmptyString(code) && ERROR_CODE_PATTERN.test(code));
    } catch {
        return [];
    }
}
