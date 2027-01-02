import { sha256Hex } from '../../../kixx/utils/crypto.js';
import { isNonEmptyString } from '../../../kixx/assertions/mod.js';


// A null client IP (no determinable address) collapses into one shared bucket
// rather than throwing; throttling an "unknown" bucket is safer than skipping it.
const UNKNOWN_IP = 'unknown';

// Behind a proxy the address can be whatever a client put in a header, and the
// store refuses a long key, or one with a control character, with an unexpected
// error. The longest IPv6 address is 45 characters; the rest leaves room for a
// zone or a port.
const IP_PATTERN = /^[\x21-\x7e]{1,100}$/;


/**
 * Checks whether the current login attempt is throttled.
 *
 * Login is limited on two scopes at once: per-IP (catches one source spraying
 * many accounts) and per-(IP, email) (catches a focused attack on one account).
 * Keying the account scope on the IP as well means an attacker can never lock a
 * real admin out from the admin's own IP.
 *
 * @param {import('../../../kixx/context/request-context.js').default} context - Current request context.
 * @param {import('../../../kixx/http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @param {string} email - Submitted email address; the account scope is skipped when absent.
 * @returns {Promise<import('./collections/rate-limit-collection.js').RateLimitState>} The more-restrictive state across both scopes.
 */
export async function checkLoginThrottle(context, request, email) {
    const rateLimits = context.getCollection('RateLimit');
    const scopes = await loginScopes(request, email);
    const states = await Promise.all(scopes.map((scope) => rateLimits.getState(context, scope)));
    return mergeStates(states);
}

/**
 * Records one failed login against both login scopes.
 * @param {import('../../../kixx/context/request-context.js').default} context - Current request context.
 * @param {import('../../../kixx/http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @param {string} email - Submitted email address; the account scope is skipped when absent.
 * @returns {Promise<import('./collections/rate-limit-collection.js').RateLimitState>} The more-restrictive state after recording.
 */
export async function recordLoginFailure(context, request, email) {
    const rateLimits = context.getCollection('RateLimit');
    const policy = getPolicy(context, 'login');
    const scopes = await loginScopes(request, email);
    const states = await Promise.all(scopes.map((scope) => rateLimits.recordFailure(context, scope, policy)));
    return mergeStates(states);
}

/**
 * Clears both login scopes after a successful authentication.
 * @param {import('../../../kixx/context/request-context.js').default} context - Current request context.
 * @param {import('../../../kixx/http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @param {string} email - Submitted email address; the account scope is skipped when absent.
 * @returns {Promise<void>}
 */
export async function clearLoginThrottle(context, request, email) {
    const rateLimits = context.getCollection('RateLimit');
    const scopes = await loginScopes(request, email);
    await Promise.all(scopes.map((scope) => rateLimits.clear(context, scope)));
}

/**
 * Checks whether a signup submission from this IP is throttled.
 *
 * A signup POST carries a caller-supplied invite token and reveals the same
 * valid/invalid distinction as the invite-bearing GET, so it is an invite-guessing
 * surface too. Both scopes are checked here — the per-IP signup scope and the much
 * stricter per-IP invite scope — so an IP locked out of guessing on GET cannot keep
 * probing the invite namespace through POST at the looser signup rate.
 *
 * @param {import('../../../kixx/context/request-context.js').default} context - Current request context.
 * @param {import('../../../kixx/http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @returns {Promise<import('./collections/rate-limit-collection.js').RateLimitState>} The more-restrictive state across both scopes.
 */
export async function checkSignupSubmissionThrottle(context, request) {
    const rateLimits = context.getCollection('RateLimit');
    const states = await Promise.all([
        rateLimits.getState(context, signupScope(request)),
        rateLimits.getState(context, inviteScope(request)),
    ]);
    return mergeStates(states);
}

/**
 * Records one failed signup submission against the per-IP signup scope.
 * @param {import('../../../kixx/context/request-context.js').default} context - Current request context.
 * @param {import('../../../kixx/http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @returns {Promise<import('./collections/rate-limit-collection.js').RateLimitState>} Throttle state after recording.
 */
export async function recordSignupFailure(context, request) {
    const rateLimits = context.getCollection('RateLimit');
    return await rateLimits.recordFailure(context, signupScope(request), getPolicy(context, 'signup'));
}

/**
 * Clears the per-IP signup scope after a successful account creation.
 * @param {import('../../../kixx/context/request-context.js').default} context - Current request context.
 * @param {import('../../../kixx/http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @returns {Promise<void>}
 */
export async function clearSignupThrottle(context, request) {
    const rateLimits = context.getCollection('RateLimit');
    await rateLimits.clear(context, signupScope(request));
}

/**
 * Checks whether invite-token guessing from this IP is throttled.
 * @param {import('../../../kixx/context/request-context.js').default} context - Current request context.
 * @param {import('../../../kixx/http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @returns {Promise<import('./collections/rate-limit-collection.js').RateLimitState>} Current throttle state.
 */
export async function checkInviteThrottle(context, request) {
    const rateLimits = context.getCollection('RateLimit');
    return await rateLimits.getState(context, inviteScope(request));
}

/**
 * Records one failed invite-token guess against the per-IP invite scope.
 *
 * Call this only when a non-empty invite token resolved non-redeemable, so that
 * legitimate visitors and expired-link clicks are never counted.
 *
 * @param {import('../../../kixx/context/request-context.js').default} context - Current request context.
 * @param {import('../../../kixx/http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @returns {Promise<import('./collections/rate-limit-collection.js').RateLimitState>} Throttle state after recording.
 */
export async function recordInviteGuess(context, request) {
    const rateLimits = context.getCollection('RateLimit');
    return await rateLimits.recordFailure(context, inviteScope(request), getPolicy(context, 'invite'));
}

/**
 * Builds the user-facing throttle message shown on a friendly re-render.
 * @param {number} retryAfterSeconds - Seconds until the lock clears.
 * @returns {string} Message asking the user to wait a whole number of minutes.
 */
export function throttleMessage(retryAfterSeconds) {
    const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
    const unit = minutes === 1 ? 'minute' : 'minutes';
    return `Too many attempts. Please try again in ${ minutes } ${ unit }.`;
}

// The config is checked at boot, and the manifest gives every policy a default.
function getPolicy(context, name) {
    return context.config.env.ADMIN.rateLimits[name];
}

function clientIp(request) {
    const { ip } = request;
    return isNonEmptyString(ip) && IP_PATTERN.test(ip) ? ip : UNKNOWN_IP;
}

async function loginScopes(request, email) {
    const ip = clientIp(request);
    const scopes = [ `login:ip:${ ip }` ];

    // The account scope is keyed on IP + email together; skip it when no email
    // was submitted, leaving the per-IP scope to catch the attempt.
    if (isNonEmptyString(email)) {
        const emailHash = await sha256Hex(email);
        scopes.push(`login:ipemail:${ ip }:${ emailHash }`);
    }

    return scopes;
}

function signupScope(request) {
    return `signup:ip:${ clientIp(request) }`;
}

function inviteScope(request) {
    return `invite:ip:${ clientIp(request) }`;
}

function mergeStates(states) {
    return states.reduce((merged, state) => {
        return {
            throttled: merged.throttled || state.throttled,
            retryAfterSeconds: Math.max(merged.retryAfterSeconds, state.retryAfterSeconds),
        };
    }, { throttled: false, retryAfterSeconds: 0 });
}
