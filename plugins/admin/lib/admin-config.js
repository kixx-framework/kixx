import { assert, isPlainObject } from '../../../kixx/assertions/mod.js';


const RATE_LIMIT_POLICIES = [ 'login', 'signup', 'invite' ];
const POLICY_DURATIONS = [ 'windowSeconds', 'cooldownSeconds' ];

// The key/value store refuses a shorter expiry, and a counter's expiry is one
// of a policy's two durations.
const MIN_DURATION_SECONDS = 60;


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

        assertPositiveInteger(policy.maxFailures, `ADMIN.rateLimits.${ name }.maxFailures`);

        for (const setting of POLICY_DURATIONS) {
            const path = `ADMIN.rateLimits.${ name }.${ setting }`;

            assertPositiveInteger(policy[setting], path);
            assert(policy[setting] >= MIN_DURATION_SECONDS, `${ path } must be at least ${ MIN_DURATION_SECONDS }`);
        }
    }

    return adminConfig;
}

/**
 * Reads the PBKDF2 iteration count for new password hashes.
 * @param {import('../../../kixx/context/request-context.js').default} context - Active request context
 * @returns {number} A positive integer
 * @throws {AssertionError} When the setting is missing or invalid; the message names its path
 */
export function getPasswordHashingIterations(context) {
    const iterations = context.config?.env?.ADMIN?.passwordHashing?.iterations;

    // Checked at boot too. A hash must never be derived with a work factor
    // nobody chose.
    assertPositiveInteger(iterations, 'ADMIN.passwordHashing.iterations');

    return iterations;
}

function assertPositiveInteger(value, path) {
    assert(Number.isSafeInteger(value) && value > 0, `${ path } must be a positive integer`);
}
