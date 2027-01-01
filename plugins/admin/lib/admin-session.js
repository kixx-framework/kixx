import { isString } from '../../../kixx/assertions/mod.js';


// What generateSecretToken() returns: 256 random bits in lowercase hex.
const SESSION_ID_PATTERN = /^[0-9a-f]{64}$/;

// Admin session lifetime in seconds. Owned here as the single source of truth
// for both the stored UserSession expiration (admin signup, login, and
// authentication workflows) and the presentation cookie's maxAge, which imports
// this value to keep the browser cookie aligned with the stored session.
export const ADMIN_SESSION_TTL_SECONDS = 60 * 60 * 24 * 3;

/**
 * Reports whether a value has the form of a session id this plugin generates.
 * Check an id taken from a request with it before any store call.
 * @param {*} value - Value to inspect, such as a cookie's
 * @returns {boolean}
 */
export function isAdminSessionId(value) {
    return isString(value) && SESSION_ID_PATTERN.test(value);
}
