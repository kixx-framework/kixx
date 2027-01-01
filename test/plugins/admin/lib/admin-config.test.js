import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import { assertValidAdminConfig, getPasswordHashingIterations } from '../../../../plugins/admin/lib/admin-config.js';
import { readAdminManifest } from '../helpers/admin-manifest.js';


const NUMBER_PATHS = [
    'passwordHashing.iterations',
    'rateLimits.login.maxFailures',
    'rateLimits.login.windowSeconds',
    'rateLimits.login.cooldownSeconds',
    'rateLimits.signup.maxFailures',
    'rateLimits.signup.windowSeconds',
    'rateLimits.signup.cooldownSeconds',
    'rateLimits.invite.maxFailures',
    'rateLimits.invite.windowSeconds',
    'rateLimits.invite.cooldownSeconds',
];

const OBJECT_PATHS = [
    'passwordHashing',
    'rateLimits',
    'rateLimits.login',
    'rateLimits.signup',
    'rateLimits.invite',
];

function readDefaults() {
    return readAdminManifest().config.defaults.all;
}

// The manifest's defaults with one value under ADMIN replaced.
function withValue(path, value) {
    const env = readDefaults();
    const keys = path.split('.');
    const last = keys.pop();

    keys.reduce((parent, key) => parent[key], env.ADMIN)[last] = value;

    return env;
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('admin config', ({ it }) => {
    it('accepts the manifest\'s defaults, which are v6\'s values', () => {
        const expected = {
            passwordHashing: { iterations: 50000 },
            rateLimits: {
                login: { maxFailures: 5, windowSeconds: 900, cooldownSeconds: 900 },
                signup: { maxFailures: 10, windowSeconds: 900, cooldownSeconds: 900 },
                invite: { maxFailures: 3, windowSeconds: 900, cooldownSeconds: 3600 },
            },
        };

        assertEqual(JSON.stringify(expected), JSON.stringify(assertValidAdminConfig(readDefaults())));
    });

    it('refuses anything but a positive integer, and names the setting\'s path', () => {
        for (const path of NUMBER_PATHS) {
            for (const value of [ 0, -1, 1.5, '5', null, undefined, Number.NaN, Infinity ]) {
                const error = catchError(() => assertValidAdminConfig(withValue(path, value)));

                assertEqual('AssertionError', error?.name, `${ path }: ${ value }`);
                assertMatches(`ADMIN.${ path } `, error.message);
            }
        }
    });

    // The key/value store refuses an expiry under 60 seconds, which would fail
    // the first request to record a failure.
    it('refuses a duration the key/value store can\'t keep', () => {
        for (const path of NUMBER_PATHS.filter((name) => name.endsWith('Seconds'))) {
            assertMatches(`ADMIN.${ path } must be at least 60`, catchError(() => assertValidAdminConfig(withValue(path, 59)))?.message);
            assertEqual(null, catchError(() => assertValidAdminConfig(withValue(path, 60))));
        }
    });

    it('reads the password hashing iterations, and never falls back', () => {
        assertEqual(50000, getPasswordHashingIterations({ config: { env: readDefaults() } }));

        for (const config of [ undefined, {}, { env: {} }, { env: { ADMIN: {} } }, { env: withValue('passwordHashing.iterations', '5') } ]) {
            assertMatches('ADMIN.passwordHashing.iterations', catchError(() => getPasswordHashingIterations({ config }))?.message);
        }
    });

    it('refuses a missing or malformed block, and names its path', () => {
        for (const path of OBJECT_PATHS) {
            for (const value of [ undefined, null, [], 5 ]) {
                const error = catchError(() => assertValidAdminConfig(withValue(path, value)));

                assertEqual('AssertionError', error?.name, `${ path }: ${ value }`);
                assertMatches(`ADMIN.${ path } `, error.message);
            }
        }

        assertMatches('ADMIN ', catchError(() => assertValidAdminConfig({}))?.message);
        assertMatches('ADMIN ', catchError(() => assertValidAdminConfig())?.message);
    });
});
