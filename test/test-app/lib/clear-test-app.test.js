import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';

import { parseJsonc } from '../../../kixx/config/parse-jsonc.js';
import { clearTestApp, USAGE } from '../../../test-app/lib/clear-test-app.js';


// Sentinels. Nothing accepts the token, and it may never be printed.
const API_TOKEN = `suite-token-${ crypto.randomUUID() }`;

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const OTHER_ACCOUNT_ID = 'fedcba9876543210fedcba9876543210';

const KV_ID = '11111111111111111111111111111111';
const CONTENT_ID = '22222222222222222222222222222222';

const TRACKED_CONFIG = fileURLToPath(new URL('../../../test-app/cloudflare-config.jsonc', import.meta.url));


function makeConfig(change = () => {}) {
    const config = {
        name: 'kixx-test-app',
        accountId: ACCOUNT_ID,
        environments: {
            production: {
                WORKER: { name: 'kixx-test-app' },
                KEY_VALUE_STORE: { namespaceName: 'kixx-test-app-key-value-store', namespaceId: KV_ID },
                CONTENT_STORE: { kvNamespace: { namespaceName: 'kixx-test-app-content-store', namespaceId: CONTENT_ID } },
            },
        },
    };

    change(config);

    return JSON.stringify(config);
}

/**
 * A stand-in for the client of cloudflare-api.js. It sends nothing: it
 * records each call in `calls`, and answers from `state`.
 */
function createFakeApi(state) {
    const calls = [];

    const api = {
        async getKvNamespace(id) {
            calls.push([ 'getKvNamespace', id ]);

            return state.namespaces[id] ? { id, title: state.namespaces[id].title } : null;
        },

        async deleteWorker(name) {
            calls.push([ 'deleteWorker', name ]);

            if (state.failOn === 'deleteWorker') {
                throw new Error('The Cloudflare API refused the request: DELETE /accounts/{account_id}/workers/scripts/kixx-test-app: HTTP 403');
            }

            const had = state.workers.includes(name);

            state.workers = state.workers.filter((worker) => worker !== name);

            return had;
        },

        async listKvKeys(id) {
            calls.push([ 'listKvKeys', id ]);

            return [ ...state.namespaces[id].keys ];
        },

        async deleteKvKeys(id, names) {
            calls.push([ 'deleteKvKeys', id, names.length ]);

            if (state.failOn === `deleteKvKeys ${ id }`) {
                throw new Error('The Cloudflare API could not delete 1 of 2 keys');
            }

            state.namespaces[id].keys = state.namespaces[id].keys.filter((key) => !names.includes(key));

            return names.length;
        },
    };

    return { api, calls };
}

function makeState(change = () => {}) {
    const state = {
        workers: [ 'kixx-test-app', 'another-worker' ],
        namespaces: {
            [KV_ID]: { title: 'kixx-test-app-key-value-store', keys: [ 'a', 'b', 'c' ] },
            [CONTENT_ID]: { title: 'kixx-test-app-content-store', keys: [ 'only' ] },
            '33333333333333333333333333333333': { title: 'another-namespace', keys: [ 'not-ours' ] },
        },
        failOn: null,
    };

    change(state);

    return state;
}

async function run({ argv = [ '--yes' ], env, config = makeConfig(), state = makeState(), readConfig } = {}) {
    const printed = [];
    const created = [];
    const { api, calls } = createFakeApi(state);

    const exitCode = await clearTestApp({
        argv,
        env: env ?? { INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN: API_TOKEN },
        readConfig: readConfig ?? (async () => config),
        parseJsonc,
        createApi(options) {
            created.push(options);
            return api;
        },
        print: (line) => printed.push(line),
    });

    const output = printed.join('\n');

    assertFalsy(output.includes(API_TOKEN), 'the token was printed');

    return { exitCode, printed, output, calls, created, state };
}

function assertNothingAsked(result) {
    assertEqual(1, result.exitCode);
    assertEqual(0, result.created.length, 'a client was made');
    assertEqual(0, result.calls.length, 'a request was made');
    assertMatches('Nothing was deleted', result.output);
}

function assertNothingDeleted(result) {
    assertEqual(1, result.exitCode);
    assertEqual('[]', JSON.stringify(result.calls.filter(([ name ]) => name.startsWith('delete'))));
    assertMatches('Nothing was deleted', result.output);
}


describe('test-app/lib/clear-test-app.js', ({ describe, it }) => {

    describe('with --yes', ({ before, it }) => {
        let result;

        before(async () => {
            result = await run();
        });

        it('exits with 0', () => {
            assertEqual(0, result.exitCode);
        });

        it('makes one client, with the token and the recorded account', () => {
            assertEqual(JSON.stringify([ { apiToken: API_TOKEN, accountId: ACCOUNT_ID } ]), JSON.stringify(result.created));
        });

        it('reads both namespaces, then deletes the Worker, then the keys of each, and nothing else', () => {
            assertEqual(
                JSON.stringify([
                    [ 'getKvNamespace', KV_ID ],
                    [ 'getKvNamespace', CONTENT_ID ],
                    [ 'deleteWorker', 'kixx-test-app' ],
                    [ 'listKvKeys', KV_ID ],
                    [ 'deleteKvKeys', KV_ID, 3 ],
                    [ 'listKvKeys', CONTENT_ID ],
                    [ 'deleteKvKeys', CONTENT_ID, 1 ],
                ]),
                JSON.stringify(result.calls),
            );
        });

        it('leaves every other Worker and namespace as it was, and keeps the two namespaces', () => {
            assertEqual('["another-worker"]', JSON.stringify(result.state.workers));
            assertEqual('["not-ours"]', JSON.stringify(result.state.namespaces['33333333333333333333333333333333'].keys));
            assertEqual(0, result.state.namespaces[KV_ID].keys.length);
            assertEqual(0, result.state.namespaces[CONTENT_ID].keys.length);
        });

        it('prints the counts, and what to run next', () => {
            assertMatches('Deleted the kixx-test-app Worker and its Durable Objects.', result.output);
            assertMatches('Deleted 3 keys from the kixx-test-app-key-value-store namespace. The namespace stays.', result.output);
            assertMatches('Deleted 1 key from the kixx-test-app-content-store namespace.', result.output);
            assertMatches('kixx-dev cloudflare provision -e production', result.output);
            assertMatches('node test-app/deploy-cloudflare.js', result.output);
            assertMatches('--force --reason "<why>" to the second only if test-app/deployed/ was removed too', result.output);
        });
    });

    it('a Worker that is gone and namespaces that are empty: says so, deletes no key, and exits 0', async () => {
        const result = await run({
            state: makeState((state) => {
                state.workers = [];
                state.namespaces[KV_ID].keys = [];
                state.namespaces[CONTENT_ID].keys = [];
            }),
        });

        assertEqual(0, result.exitCode);
        assertMatches('The kixx-test-app Worker was already gone.', result.output);
        assertMatches('Deleted 0 keys from the kixx-test-app-key-value-store namespace.', result.output);
        assertEqual('[]', JSON.stringify(result.calls.filter(([ name ]) => name === 'deleteKvKeys')));
    });

    it('takes the account from the variable when the config records none', async () => {
        const result = await run({
            env: { INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN: API_TOKEN, INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID: OTHER_ACCOUNT_ID },
            config: makeConfig((config) => {
                delete config.accountId;
            }),
        });

        assertEqual(0, result.exitCode);
        assertEqual(OTHER_ACCOUNT_ID, result.created[0].accountId);
    });

    it('accepts the tracked cloudflare-config.jsonc of the test app', async () => {
        const config = fs.readFileSync(TRACKED_CONFIG, 'utf8');
        const recorded = parseJsonc(config).environments.production;

        const state = makeState((made) => {
            made.namespaces = {
                [recorded.KEY_VALUE_STORE.namespaceId]: { title: 'kixx-test-app-key-value-store', keys: [] },
                [recorded.CONTENT_STORE.kvNamespace.namespaceId]: { title: 'kixx-test-app-content-store', keys: [] },
            };
        });

        assertEqual(0, (await run({ config, state })).exitCode);
    });

    describe('what it refuses, before it makes a client', ({ it }) => {
        it('no --yes', async () => {
            const result = await run({
                argv: [],
                readConfig() {
                    throw new Error('the config was read');
                },
            });

            assertNothingAsked(result);
            assertMatches('pass --yes', result.output);
            assertMatches(USAGE, result.output);
        });

        it('--yes with anything else, and anything in place of it', async () => {
            for (const argv of [ [ '--yes', '--all' ], [ '--yes', '--yes' ], [ '-y' ], [ 'yes' ], [ '--yes=true' ], [ '--dry-run' ] ]) {
                // eslint-disable-next-line no-await-in-loop
                assertNothingAsked(await run({ argv }));
            }
        });

        it('no token: names the variable', async () => {
            const result = await run({ env: {} });

            assertEqual(1, result.exitCode);
            assertEqual(0, result.created.length);
            assertMatches('Missing in the environment: INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN', result.output);
        });

        it('another Worker name', async () => {
            const result = await run({
                config: makeConfig((config) => {
                    config.environments.production.WORKER.name = 'kixx-test-app-2';
                }),
            });

            assertNothingAsked(result);
            assertMatches('names a Worker other than kixx-test-app', result.output);
        });

        it('another namespace name, for either store', async () => {
            const first = await run({
                config: makeConfig((config) => {
                    config.environments.production.KEY_VALUE_STORE.namespaceName = 'my-site-key-value-store';
                }),
            });

            const second = await run({
                config: makeConfig((config) => {
                    config.environments.production.CONTENT_STORE.kvNamespace.namespaceName = 'kixx-test-app-key-value-store';
                }),
            });

            assertNothingAsked(first);
            assertNothingAsked(second);
            assertMatches('names a KV namespace other than kixx-test-app-content-store', second.output);
        });

        it('a namespace id that is not 32 hex characters, or is missing', async () => {
            for (const value of [ 'replace-with-your-namespace-id', KV_ID.toUpperCase().replace('1', 'A'), '', undefined, 7 ]) {
                // eslint-disable-next-line no-await-in-loop
                const result = await run({
                    config: makeConfig((config) => {
                        config.environments.production.KEY_VALUE_STORE.namespaceId = value;
                    }),
                });

                assertNothingAsked(result);
            }
        });

        it('one id for both namespaces', async () => {
            assertNothingAsked(await run({
                config: makeConfig((config) => {
                    config.environments.production.CONTENT_STORE.kvNamespace.namespaceId = KV_ID;
                }),
            }));
        });

        it('no production environment, and a config that is not an object', async () => {
            assertNothingAsked(await run({
                config: makeConfig((config) => {
                    config.environments = { staging: config.environments.production };
                }),
            }));

            assertNothingAsked(await run({ config: '[]' }));
        });

        it('an account variable that names another account than the config', async () => {
            const result = await run({
                env: { INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN: API_TOKEN, INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID: OTHER_ACCOUNT_ID },
            });

            assertNothingAsked(result);
            assertFalsy(result.output.includes(OTHER_ACCOUNT_ID));
        });

        it('no account id anywhere, and a malformed one', async () => {
            assertNothingAsked(await run({
                config: makeConfig((config) => {
                    delete config.accountId;
                }),
            }));

            assertNothingAsked(await run({
                config: makeConfig((config) => {
                    config.accountId = 'replace-with-your-account-id';
                }),
            }));
        });
    });

    describe('what it refuses after reading Cloudflare, before any delete', ({ it }) => {
        it('a recorded id whose namespace has another title', async () => {
            const result = await run({
                state: makeState((state) => {
                    state.namespaces[CONTENT_ID].title = 'my-site-content-store';
                }),
            });

            assertNothingDeleted(result);
            assertMatches('has another title on Cloudflare', result.output);
            assertEqual('["only"]', JSON.stringify(result.state.namespaces[CONTENT_ID].keys));
            assertEqual(true, result.state.workers.includes('kixx-test-app'));
        });

        it('a recorded id the account has no namespace for', async () => {
            const result = await run({
                state: makeState((state) => {
                    delete state.namespaces[KV_ID];
                }),
            });

            assertNothingDeleted(result);
            assertMatches('has no KV namespace with the id recorded for "kixx-test-app-key-value-store"', result.output);
        });
    });

    describe('a request that fails', ({ it }) => {
        it('the Worker delete: stops, deletes no key, and exits 1', async () => {
            const result = await run({
                state: makeState((state) => {
                    state.failOn = 'deleteWorker';
                }),
            });

            assertEqual(1, result.exitCode);
            assertMatches('Stopped: The Cloudflare API refused the request', result.output);
            assertMatches('Running this again is safe', result.output);
            assertEqual(3, result.state.namespaces[KV_ID].keys.length);
            assertEqual(undefined, result.calls.find(([ name ]) => name === 'listKvKeys'));
        });

        it('a key delete: reports what was done before it, and exits 1', async () => {
            const result = await run({
                state: makeState((state) => {
                    state.failOn = `deleteKvKeys ${ CONTENT_ID }`;
                }),
            });

            assertEqual(1, result.exitCode);
            assertMatches('Deleted 3 keys from the kixx-test-app-key-value-store namespace.', result.output);
            assertMatches('Stopped: ', result.output);
            assertFalsy(result.output.includes('To bring the target back'));
        });
    });

    it('--help: prints the usage, reads nothing, and makes no client', async () => {
        const result = await run({
            argv: [ '--yes', '--help' ],
            env: {},
            readConfig() {
                throw new Error('the config was read');
            },
        });

        assertEqual(0, result.exitCode);
        assertEqual(USAGE, result.printed[0]);
        assertEqual(0, result.created.length);
        assert(result.calls.length === 0);
    });
});
