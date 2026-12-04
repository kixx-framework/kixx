import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    BRANCH_NAME_RULE,
    ENVIRONMENT_NAME_RULE,
    LOCAL_ENVIRONMENT,
    ORIGIN_RULE,
    isBranchName,
    isEnvironmentName,
    isLocalEnvironment,
    normalizeOrigin,
} from '../../../lib/environments/environment-name.js';


function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('environments/environment-name', ({ describe }) => {

    describe('isEnvironmentName()', ({ it }) => {
        it('accepts lowercase letters, digits, and hyphens, starting with a letter', () => {
            for (const name of [ 'production', 'staging', 'a', 'qa2', 'preview-eu-1', 'development', 'constructor', 'a'.repeat(32) ]) {
                assertEqual(true, isEnvironmentName(name), name);
            }
        });

        it('refuses anything else', () => {
            const names = [
                '', 'Production', 'STAGING', '2fast', '-a', 'a-', 'a_b', 'a.b', 'a b', 'a/b', '../etc', 'été',
                'a'.repeat(33), ' production', 'production\n', null, undefined, 7, [ 'production' ],
            ];

            for (const name of names) {
                assertEqual(false, isEnvironmentName(name), JSON.stringify(name));
            }
        });

        it('has its rule in words', () => {
            assertMatches('1 to 32 lowercase letters, digits, and hyphens', ENVIRONMENT_NAME_RULE);
        });
    });

    describe('isLocalEnvironment()', ({ it }) => {
        it('is true for development alone', () => {
            assertEqual('development', LOCAL_ENVIRONMENT);
            assertEqual(true, isLocalEnvironment('development'));
            assertEqual(false, isLocalEnvironment('production'));
            assertEqual(false, isLocalEnvironment('Development'));
            assertEqual(false, isLocalEnvironment(undefined));
        });
    });

    describe('isBranchName()', ({ it }) => {
        it('accepts letters, digits, dots, underscores, hyphens, and slashes', () => {
            for (const name of [ 'main', 'staging', 'release/7.0', 'feature/New_Design-2', 'v1.2.3', 'a', 'a'.repeat(255) ]) {
                assertEqual(true, isBranchName(name), name);
            }
        });

        it('refuses a name git would read as an option', () => {
            for (const name of [ '-f', '--upload-pack=x', '--all', '-' ]) {
                assertEqual(false, isBranchName(name), name);
            }
        });

        it('refuses a name that breaks the rule', () => {
            const names = [
                '', 'a b', 'a\tb', 'a\nb', 'a..b', 'a//b', '/a', 'a/', '.a', 'a.', 'a.lock', 'main.lock',
                'a~1', 'a^', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'a@{b', 'été', 'a'.repeat(256),
                null, undefined, 7, [ 'main' ],
            ];

            for (const name of names) {
                assertEqual(false, isBranchName(name), JSON.stringify(name));
            }
        });

        it('refuses a part of the path that starts with a dot, as git does', () => {
            for (const name of [ 'a/.b', 'feature/.hidden/x', 'a/.b/c' ]) {
                assertEqual(false, isBranchName(name), name);
            }

            assertEqual(true, isBranchName('a/b.c'));
        });

        it('refuses a part of the path that ends with .lock, as git does', () => {
            for (const name of [ 'a.lock/b', 'feature/x.lock/y', '.lock/a' ]) {
                assertEqual(false, isBranchName(name), name);
            }

            assertEqual(true, isBranchName('a.locked/b'));
            assertEqual(true, isBranchName('lock/a'));
        });

        it('has its rule in words', () => {
            assertMatches('letters, digits, ".", "_", "-", and "/"', BRANCH_NAME_RULE);
        });
    });

    describe('normalizeOrigin()', ({ it }) => {
        it('returns the scheme, the host, and a port that is not the default', () => {
            const origins = [
                [ 'https://www.example.com', 'https://www.example.com' ],
                [ 'https://www.example.com/', 'https://www.example.com' ],
                [ 'HTTPS://WWW.Example.COM', 'https://www.example.com' ],
                [ 'https://www.example.com:443', 'https://www.example.com' ],
                [ 'https://www.example.com:8443', 'https://www.example.com:8443' ],
                [ 'http://localhost:3000', 'http://localhost:3000' ],
                [ 'http://192.168.1.20', 'http://192.168.1.20' ],
                [ 'http://[::1]:3000/', 'http://[::1]:3000' ],
            ];

            for (const [ value, expected ] of origins) {
                assertEqual(expected, normalizeOrigin(value), value);
            }
        });

        it('accepts plain http with no complaint', () => {
            assertEqual('http://www.example.com', normalizeOrigin('http://www.example.com'));
        });

        it('refuses a path, a query, or a fragment', () => {
            const values = [
                'https://www.example.com/blog',
                'https://www.example.com/?a=1',
                'https://www.example.com?a=1',
                'https://www.example.com?',
                'https://www.example.com/#top',
                'https://www.example.com#',
                'https://www.example.com//',
            ];

            for (const value of values) {
                const error = catchError(() => normalizeOrigin(value));

                assertEqual('UsageError', error?.name, value);
                assertEqual(`"${ value }" has a path, a query, or a fragment. A site origin is ${ ORIGIN_RULE }.`, error.message);
            }
        });

        it('refuses a URL that holds credentials, and keeps them out of the message', () => {
            const values = [
                'https://someone:hunter2@www.example.com',
                'https://ghp_token@www.example.com',
                'https://:hunter2@www.example.com/path',
                'ftp://someone:hunter2@www.example.com',
            ];

            for (const value of values) {
                const error = catchError(() => normalizeOrigin(value));

                assertEqual('UsageError', error?.name, value);
                assertMatches('holds a user name or a password', error.message);
                assertMatches('://***@www.example.com', error.message);
                assert(!/someone|hunter2|ghp_token/.test(error.message), error.message);
            }
        });

        it('refuses a URL of another scheme', () => {
            for (const value of [ 'ftp://www.example.com', 'ws://www.example.com', 'localhost:3000', 'file:///srv/site' ]) {
                const error = catchError(() => normalizeOrigin(value));

                assertEqual('UsageError', error?.name, value);
                assertMatches(`"${ value }" is not an http: or https: URL.`, error.message);
            }
        });

        it('refuses what is not a URL', () => {
            for (const value of [ 'www.example.com', '/blog', 'https://', 'not a url' ]) {
                const error = catchError(() => normalizeOrigin(value));

                assertEqual('UsageError', error?.name, value);
                assertMatches(`"${ value }" is not a URL.`, error.message);
                assertMatches('such as https://www.example.com.', error.message);
            }

            for (const value of [ '', null, undefined, 7, {} ]) {
                assertEqual('UsageError', catchError(() => normalizeOrigin(value))?.name, String(value));
            }
        });
    });
});
