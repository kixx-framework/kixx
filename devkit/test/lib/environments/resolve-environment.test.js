import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    describeDeployKeySource,
    findDeployKey,
    listEnvironments,
    requireOrigin,
    resolveDeployKey,
    resolveEnvironment,
} from '../../../lib/environments/resolve-environment.js';


const DEPLOY_KEY = 'kdk_0123456789abcdef0123456789abcdef0123456789abcdef';
const OTHER_KEY = 'kdk_fedcba9876543210fedcba9876543210fedcba9876543210';

function makeConfig(environments) {
    return { app: { environments } };
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('environments/resolve-environment', ({ describe }) => {

    describe('resolveEnvironment()', ({ it }) => {
        it('resolves the recorded branch and the normalized origin', () => {
            const config = makeConfig({ staging: { branch: 'release/next', origin: 'https://Staging.Example.com/' } });

            const resolved = resolveEnvironment({ environment: 'staging', config });

            assertEqual(
                JSON.stringify({ name: 'staging', branch: 'release/next', origin: 'https://staging.example.com' }),
                JSON.stringify(resolved),
            );
        });

        it('maps production to main when no branch is recorded, with no settings at all', () => {
            for (const config of [ {}, undefined, null, makeConfig({}), makeConfig({ production: {} }), makeConfig({ production: { branch: null } }) ]) {
                const resolved = resolveEnvironment({ environment: 'production', config });

                assertEqual(JSON.stringify({ name: 'production', branch: 'main', origin: null }), JSON.stringify(resolved));
            }
        });

        it('uses the branch recorded for production', () => {
            const config = makeConfig({ production: { branch: 'live', origin: 'https://www.example.com' } });

            assertEqual('live', resolveEnvironment({ environment: 'production', config }).branch);
        });

        it('resolves a null origin when none is recorded', () => {
            const config = makeConfig({ staging: { branch: 'staging', origin: null } });

            assertEqual(null, resolveEnvironment({ environment: 'staging', config }).origin);
        });

        it('lets two environments record the same branch', () => {
            const config = makeConfig({ production: { branch: 'main' }, mirror: { branch: 'main' } });

            assertEqual('main', resolveEnvironment({ environment: 'mirror', config }).branch);
        });

        it('requires --environment, and shows what to pass', () => {
            for (const environment of [ undefined, null, '' ]) {
                const error = catchError(() => resolveEnvironment({ environment, config: {} }));

                assertEqual('UsageError', error?.name);
                assertEqual('Name the environment with --environment, such as "-e production".', error.message);
            }
        });

        it('refuses a name that fails the rule, and states the rule', () => {
            for (const environment of [ 'Production', 'my env', '../etc', '-e', 'a_b' ]) {
                const error = catchError(() => resolveEnvironment({ environment, config: {} }));

                assertEqual('UsageError', error?.name, environment);
                assertMatches(`"${ environment }" is not an environment name.`, error.message);
                assertMatches('1 to 32 lowercase letters, digits, and hyphens, starting with a letter', error.message);
            }
        });

        it('refuses development as the local environment, whatever is recorded for it', () => {
            const configs = [
                {},
                makeConfig({ development: { branch: 'main', origin: 'http://localhost:3000' } }),
            ];

            for (const config of configs) {
                const error = catchError(() => resolveEnvironment({ environment: 'development', config }));

                assertEqual('UsageError', error?.name);
                assertEqual(
                    '"development" is the local environment that "kixx-dev dev" runs. It has no site to publish to. '
                    + 'Name a deployed environment, such as "-e production".',
                    error.message,
                );
                assert(!error.message.includes('env create'), error.message);
            }
        });

        it('refuses another environment with no branch recorded, and names env create', () => {
            for (const config of [ {}, makeConfig({ production: { branch: 'main' } }), makeConfig({ staging: { origin: 'https://s.example.com' } }) ]) {
                const error = catchError(() => resolveEnvironment({ environment: 'staging', config }));

                assertEqual('UsageError', error?.name);
                assertEqual(
                    'The "staging" environment is not set up: no branch is recorded for it. Run "kixx-dev env create staging".',
                    error.message,
                );
            }
        });

        it('refuses a recorded branch that is not a branch name, naming the file and the key', () => {
            for (const branch of [ '--upload-pack=x', 'a b', 'a..b', '', 7, [ 'main' ] ]) {
                const config = makeConfig({ production: { branch, origin: 'https://www.example.com' } });
                const error = catchError(() => resolveEnvironment({ environment: 'production', config }));

                assertEqual('UsageError', error?.name, JSON.stringify(branch));
                assertEqual(
                    `The branch recorded for the "production" environment, ${ JSON.stringify(branch) }, is not a git branch name. `
                    + 'Edit app.environments.production.branch in .kixx/config.json, in your project or your home directory.',
                    error.message,
                );
            }
        });

        it('refuses a recorded origin that fails its rule, naming the file and the key', () => {
            const origins = [
                [ 'https://www.example.com/admin', 'has a path, a query, or a fragment' ],
                [ 'www.example.com', 'is not a URL' ],
                [ 'ftp://www.example.com', 'is not an http: or https: URL' ],
                [ 7, 'is not a URL' ],
            ];

            for (const [ origin, reason ] of origins) {
                const config = makeConfig({ staging: { branch: 'staging', origin } });
                const error = catchError(() => resolveEnvironment({ environment: 'staging', config }));

                assertEqual('UsageError', error?.name, String(origin));
                assertMatches('The site origin recorded for the "staging" environment is not valid: ', error.message);
                assertMatches(reason, error.message);
                assert(
                    error.message.endsWith('Edit app.environments.staging.origin in .kixx/config.json, in your project or your home directory.'),
                    error.message,
                );
                assertEqual('UsageError', error.cause?.name);
            }
        });

        it('keeps the credentials of a recorded origin out of the message', () => {
            const config = makeConfig({ staging: { branch: 'staging', origin: 'https://someone:hunter2@staging.example.com' } });
            const error = catchError(() => resolveEnvironment({ environment: 'staging', config }));

            assertMatches('holds a user name or a password', error.message);
            assert(!/someone|hunter2/.test(error.message), error.message);
        });

        it('never takes an inherited member for an environment or a setting', () => {
            const inherited = Object.create({ staging: { branch: 'staging' } });
            const error = catchError(() => resolveEnvironment({ environment: 'staging', config: { app: { environments: inherited } } }));

            assertMatches('is not set up', error?.message);

            // "constructor" is a member of every object, and a valid name.
            assertMatches('is not set up', catchError(() => resolveEnvironment({ environment: 'constructor', config: makeConfig({}) }))?.message);

            const named = makeConfig({ constructor: { branch: 'next' } });

            assertEqual('next', resolveEnvironment({ environment: 'constructor', config: named }).branch);

            const settings = Object.create({ branch: 'inherited', origin: 'https://inherited.example.com' });
            const production = resolveEnvironment({ environment: 'production', config: makeConfig({ production: settings }) });

            assertEqual(JSON.stringify({ name: 'production', branch: 'main', origin: null }), JSON.stringify(production));
        });

        it('reads settings that are frozen, as the runner passes them', () => {
            const config = Object.freeze({
                app: Object.freeze({ environments: Object.freeze({ staging: Object.freeze({ branch: 'staging' }) }) }),
            });

            assertEqual('staging', resolveEnvironment({ environment: 'staging', config }).branch);
        });

        it('treats settings of the wrong shape as nothing recorded', () => {
            for (const config of [ { app: 'x' }, { app: { environments: [ 'staging' ] } }, makeConfig({ staging: 'main' }), makeConfig({ staging: [ 'main' ] }) ]) {
                assertMatches('is not set up', catchError(() => resolveEnvironment({ environment: 'staging', config }))?.message);
            }
        });
    });

    describe('requireOrigin()', ({ it }) => {
        it('returns the origin of a resolved environment', () => {
            assertEqual('https://www.example.com', requireOrigin({ name: 'production', branch: 'main', origin: 'https://www.example.com' }));
        });

        it('refuses an environment with no origin, and says how to record one', () => {
            const error = catchError(() => requireOrigin({ name: 'staging', branch: 'staging', origin: null }));

            assertEqual('UsageError', error?.name);
            assertEqual(
                'No site origin is recorded for the "staging" environment. Record it with "kixx-dev env create staging --origin <url>".',
                error.message,
            );
        });
    });

    describe('resolveDeployKey()', ({ it }) => {
        const secrets = { app: { environments: { production: { deployKey: DEPLOY_KEY } } } };

        it('prefers the KIXX_DEPLOY_KEY environment variable, trimmed', () => {
            const result = resolveDeployKey({ environment: 'production', secrets, env: { KIXX_DEPLOY_KEY: `  ${ OTHER_KEY }\n` } });

            assertEqual(JSON.stringify({ deployKey: OTHER_KEY, source: 'environment-variable' }), JSON.stringify(result));
        });

        it('falls back to the secrets file when the variable is unset or empty', () => {
            for (const env of [ {}, { KIXX_DEPLOY_KEY: '' }, { KIXX_DEPLOY_KEY: '   ' }, undefined ]) {
                const result = resolveDeployKey({ environment: 'production', secrets, env });

                assertEqual(JSON.stringify({ deployKey: DEPLOY_KEY, source: 'secrets-file' }), JSON.stringify(result));
            }
        });

        it('reads the key of the named environment only', () => {
            const error = catchError(() => resolveDeployKey({ environment: 'staging', secrets, env: {} }));

            assertEqual('UsageError', error?.name);
        });

        it('ignores the name Kixx 6 kept the key under', () => {
            // In two parts, so a search of the devkit for the v6 name finds
            // nothing: no code and no doc may read it or name it.
            const v6Name = [ 'publishing', 'Token' ].join('');
            const v6 = { app: { environments: { production: { [v6Name]: DEPLOY_KEY } } } };
            const error = catchError(() => resolveDeployKey({ environment: 'production', secrets: v6, env: {} }));

            assertEqual('UsageError', error?.name);
            assert(!error.message.includes(v6Name), error.message);
        });

        it('says where a missing key belongs, and how to make one', () => {
            for (const given of [ {}, undefined, { app: { environments: { production: { deployKey: '' } } } }, { app: { environments: { production: { deployKey: 7 } } } } ]) {
                const error = catchError(() => resolveDeployKey({ environment: 'production', secrets: given, env: {} }));

                assertEqual('UsageError', error?.name);
                assertEqual(
                    'No deploy key for the "production" environment. Set the KIXX_DEPLOY_KEY environment variable, '
                    + 'or app.environments.production.deployKey in .kixx/secrets.json. '
                    + '"kixx-dev deploy-key generate" makes a key and its hash.',
                    error.message,
                );
            }
        });

        it('never takes an inherited member for a key', () => {
            const inherited = { app: { environments: { production: Object.create({ deployKey: DEPLOY_KEY }) } } };

            assertEqual('UsageError', catchError(() => resolveDeployKey({ environment: 'production', secrets: inherited, env: {} }))?.name);
        });
    });

    describe('findDeployKey()', ({ it }) => {
        it('finds the variable first, then the settings, and resolves null for none', () => {
            const secrets = { app: { environments: { production: { deployKey: DEPLOY_KEY } } } };

            assertEqual('environment-variable', findDeployKey({ environment: 'production', secrets, env: { KIXX_DEPLOY_KEY: OTHER_KEY } }).source);
            assertEqual(DEPLOY_KEY, findDeployKey({ environment: 'production', secrets, env: {} }).deployKey);
            assertEqual(null, findDeployKey({ environment: 'staging', secrets, env: { KIXX_DEPLOY_KEY: '  ' } }));
            assertEqual(null, findDeployKey({ environment: 'production', secrets: {}, env: {} }));
        });
    });

    describe('describeDeployKeySource()', ({ it }) => {
        it('names the environment variable', () => {
            assertEqual('the KIXX_DEPLOY_KEY environment variable', describeDeployKeySource('environment-variable', 'production'));
        });

        it('names the key path and both secrets files, since either may hold the key', () => {
            assertEqual(
                'app.environments.staging.deployKey in .kixx/secrets.json (your project\'s, or the one in your home directory)',
                describeDeployKeySource('secrets-file', 'staging'),
            );
        });
    });

    describe('listEnvironments()', ({ it }) => {
        it('lists production alone, on main, for a project with no settings', () => {
            for (const config of [ {}, undefined, makeConfig({}) ]) {
                assertEqual(
                    JSON.stringify({ environments: [ { name: 'production', branch: 'main', origin: null } ] }),
                    JSON.stringify(listEnvironments({ config })),
                );
            }
        });

        it('lists production first and the rest by name, each with what is recorded', () => {
            const config = makeConfig({
                staging: { branch: 'staging', origin: 'https://staging.example.com' },
                preview: { origin: 'https://preview.example.com' },
                production: { branch: 'live', origin: 'https://www.example.com' },
                alpha: { branch: 'alpha' },
            });

            assertEqual(
                JSON.stringify({
                    environments: [
                        { name: 'production', branch: 'live', origin: 'https://www.example.com' },
                        { name: 'alpha', branch: 'alpha', origin: null },
                        { name: 'preview', branch: null, origin: 'https://preview.example.com' },
                        { name: 'staging', branch: 'staging', origin: 'https://staging.example.com' },
                    ],
                }),
                JSON.stringify(listEnvironments({ config })),
            );
        });

        it('leaves development out, whatever is recorded for it', () => {
            const config = makeConfig({ development: { branch: 'main', origin: 'http://localhost:3000' }, staging: { branch: 'staging' } });

            assertEqual('production,staging', listEnvironments({ config }).environments.map(({ name }) => name).join(','));
        });

        it('shows a bad branch or origin as recorded, and never throws for one', () => {
            const config = makeConfig({
                production: { branch: '--upload-pack=x', origin: 'https://www.example.com/admin?x=1' },
                staging: { branch: 7, origin: { url: 'x' } },
                'Not A Name': { branch: 'a b' },
            });

            assertEqual(
                JSON.stringify({
                    environments: [
                        { name: 'production', branch: '--upload-pack=x', origin: 'https://www.example.com/admin?x=1' },
                        { name: 'Not A Name', branch: 'a b', origin: null },
                        { name: 'staging', branch: '7', origin: '{"url":"x"}' },
                    ],
                }),
                JSON.stringify(listEnvironments({ config })),
            );
        });

        it('returns only a name, a branch, and an origin for each', () => {
            const config = makeConfig({ production: { branch: 'main', origin: 'https://www.example.com', deployKey: DEPLOY_KEY, note: 'x' } });
            const [ production ] = listEnvironments({ config }).environments;

            assertEqual('name,branch,origin', Object.keys(production).join(','));
            assert(!JSON.stringify(production).includes(DEPLOY_KEY), 'no deploy key');
        });

        it('lists only own members as environments', () => {
            const environments = Object.create({ inherited: { branch: 'x' } });
            environments.staging = { branch: 'staging' };

            assertEqual(
                'production,staging',
                listEnvironments({ config: { app: { environments } } }).environments.map(({ name }) => name).join(','),
            );
        });
    });
});
