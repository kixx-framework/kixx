import { assert, isPlainObject } from '../../../kixx/assertions/mod.js';


const RATE_LIMIT_POLICIES = [ 'login', 'signup', 'invite' ];
const POLICY_SETTINGS = [ 'maxFailures', 'windowSeconds', 'cooldownSeconds' ];


/**
 * Checks the ADMIN settings. The manifest gives every one a default, so a
 * missing value is a mistake, never a fallback.
 * @param {Object} env - The environment's config, `context.config.env`
 * @returns {Object} The ADMIN block
 * @throws {AssertionError} When a setting is missing or invalid; the message names its path
 */
export function assertValidAdminConfig(env) {
    const adminConfig = env?.ADMIN;

    assert(isPlainObject(adminConfig), 'ADMIN must be an object');

    const { passwordHashing, rateLimits } = adminConfig;

    assert(isPlainObject(passwordHashing), 'ADMIN.passwordHashing must be an object');
    assertPositiveInteger(passwordHashing.iterations, 'ADMIN.passwordHashing.iterations');

    assert(isPlainObject(rateLimits), 'ADMIN.rateLimits must be an object');

    for (const name of RATE_LIMIT_POLICIES) {
        const policy = rateLimits[name];

        assert(isPlainObject(policy), `ADMIN.rateLimits.${ name } must be an object`);

        for (const setting of POLICY_SETTINGS) {
            assertPositiveInteger(policy[setting], `ADMIN.rateLimits.${ name }.${ setting }`);
        }
    }

    return adminConfig;
}

function assertPositiveInteger(value, path) {
    assert(Number.isSafeInteger(value) && value > 0, `${ path } must be a positive integer`);
}
