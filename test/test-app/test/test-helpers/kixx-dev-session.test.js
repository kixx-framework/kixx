import { describe } from 'kixx-test';
import { assert, assertEqual, assertFalsy, assertMatches } from 'kixx-assert';

import {
    createKixxDevEnvironment,
    createKixxDevSession,
    createRunId,
    dataOf,
    deleteRunResources,
    nameRunResources,
    readCloudflareCredentials,
    refusalOf,
    SHARED_MEDIA_BUCKET_NAME,
    THROWAWAY_WORKER_PREFIX,
} from '../../../../test-app/test/test-helpers/kixx-dev-session.js';
import { createFakeSpawn } from '../../lib/process-fakes.js';


// Sentinels. None may show up in a reported line or an error.
const API_TOKEN = `token-${ crypto.randomUUID() }`;
const DEPLOY_KEY = `kxdk_${ 'ab'.repeat(32) }`;
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';

const RUN_ID = 'm1abcd23wxyz';
const PROJECT = '/made-up/project';
const KIXX_DEV = '/made-up/devkit/kixx-dev.js';

function createSession(overrides = {}) {
    const reported = [];
    const commands = [];

    const spawn = createFakeSpawn((call) => {
        call.child.onKill = (signal) => call.child.exit(null, signal);
    });

    const session = createKixxDevSession({
        title: 'a title',
        runId: RUN_ID,
        runtimeName: 'Node.js 24.0.0',
        runtime: { command: '/made-up/deno', args: [ 'run', '-A' ] },
        kixxDevFile: KIXX_DEV,
        async runCommand(options) {
            commands.push(options);

            return overrides.respond ? overrides.respond(options) : { exitCode: 0, stdout: '{"ok":true,"data":{"n":1}}', stderr: '' };
        },
        spawn,
        kill: spawn.kill,
        report: (line) => reported.push(line),
        now: () => 1000,
    });

    session.hideSecret('the API token', API_TOKEN);
    session.hideSecret('the deploy key', DEPLOY_KEY);
    session.hideValue(ACCOUNT_ID);
    session.useProject(PROJECT, { PATH: '/bin', CLOUDFLARE_API_TOKEN: API_TOKEN });

    return { session, reported, commands, spawn };
}

// Collects the tests a session registers, and runs them in order.
function createFakeIt() {
    const tests = [];
    const it = (name, fn) => tests.push({ name, fn });

    it.run = async () => {
        const results = [];

        for (const { name, fn } of tests) {
            try {
                // eslint-disable-next-line no-await-in-loop
                await fn();
                results.push({ name, error: null });
            } catch (error) {
                results.push({ name, error });
            }
        }

        return results;
    };

    return it;
}

function createFakeApi({ fail = [] } = {}) {
    const calls = [];

    const call = (name, value, result) => {
        calls.push(`${ name } ${ value }`);

        if (fail.includes(name)) {
            throw new Error(`The Cloudflare API refused the request: ${ name } near ${ ACCOUNT_ID }`);
        }

        return result;
    };

    return {
        calls,
        listWorkerDomains: async (hostname) => call('listWorkerDomains', hostname, [
            { id: 'domain-1', service: `${ THROWAWAY_WORKER_PREFIX }${ RUN_ID }` },
            { id: 'domain-2', service: 'another-worker' },
        ]),
        deleteWorkerDomain: async (id) => call('deleteWorkerDomain', id, true),
        deleteWorker: async (name) => call('deleteWorker', name, true),
        findKvNamespacesByTitle: async (titles) => call('findKvNamespacesByTitle', titles.join('+'), [ { id: 'ns-1' }, { id: 'ns-2' } ]),
        deleteKvNamespace: async (id) => call('deleteKvNamespace', id, true),
        findD1DatabasesByName: async (names) => call('findD1DatabasesByName', names.join('+'), [ { id: 'db-1' } ]),
        deleteD1Database: async (id) => call('deleteD1Database', id, true),
        deleteR2Bucket: async (name) => call('deleteR2Bucket', name, true),
    };
}


describe('test-app/test/test-helpers/kixx-dev-session.js', ({ describe }) => {

    describe('names and credentials', ({ it }) => {
        it('createRunId() makes a short id of lowercase letters and digits, new each time', () => {
            const first = createRunId();

            assertMatches(/^[a-z0-9]{8,16}$/, first);
            assert(first !== createRunId());
        });

        it('nameRunResources() names everything with the run id, under the throwaway prefix', () => {
            const names = nameRunResources(RUN_ID);

            assertEqual(`it-${ RUN_ID }`, names.environment);
            assertEqual(`kixx-test-app-it-${ RUN_ID }`, names.worker);
            assert(names.worker.startsWith(THROWAWAY_WORKER_PREFIX));
            assertEqual(
                `kixx-test-app-it-${ RUN_ID }-content-store,kixx-test-app-it-${ RUN_ID }-key-value-store`,
                names.namespaceTitles.join(','),
            );
            assertEqual(`kixx-test-app-it-${ RUN_ID }-document-store`, names.databaseName);
            assertEqual(`kixx-test-app-it-${ RUN_ID }-files`, names.bucketNames.join(','));
            assertFalsy(names.bucketNames.includes(SHARED_MEDIA_BUCKET_NAME));
            assert(nameRunResources(createRunId()).environment.length <= 32);
        });

        it('nameRunResources() refuses an id that is empty or not lowercase letters and digits', () => {
            for (const runId of [ '', 'abc', 'Has-Upper', 'has_underscore', undefined ]) {
                let error = null;

                try {
                    nameRunResources(runId);
                } catch (caught) {
                    error = caught;
                }

                assert(error, `expected a throw for ${ runId }`);
            }
        });

        it('readCloudflareCredentials() reads the two variables, and names them when one is missing', () => {
            const read = readCloudflareCredentials({
                INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN: ` ${ API_TOKEN }\n`,
                INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
            });

            assertEqual(API_TOKEN, read.apiToken);
            assertEqual(ACCOUNT_ID, read.accountId);

            for (const env of [
                {},
                { INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN: API_TOKEN },
                { INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN: API_TOKEN, INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID: 'not-hex' },
                { INTEGRATION_TESTS_CLOUDFLARE_API_TOKEN: `${ API_TOKEN } x`, INTEGRATION_TESTS_CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
            ]) {
                let error = null;

                try {
                    readCloudflareCredentials(env);
                } catch (caught) {
                    error = caught;
                }

                assert(error, 'expected a throw');
                assertMatches('INTEGRATION_TESTS_CLOUDFLARE_', error.message);
                assertFalsy(error.message.includes(API_TOKEN));
            }
        });

        it('createKixxDevEnvironment() gives kixx-dev the run\'s credentials, and nothing of the developer\'s', () => {
            const env = createKixxDevEnvironment({
                PATH: '/bin',
                INTEGRATION_TESTS_DEPLOY_KEY: 'another-key',
                CLOUDFLARE_API_TOKEN: 'the-developers-own',
                CLOUDFLARE_ZONE_ID: 'x',
                KIXX_DEPLOY_KEY: 'the-developers-key',
            }, { apiToken: API_TOKEN, accountId: ACCOUNT_ID }, { GIT_CONFIG_GLOBAL: '/made-up' });

            assertEqual(
                JSON.stringify({ PATH: '/bin', GIT_CONFIG_GLOBAL: '/made-up', CLOUDFLARE_API_TOKEN: API_TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID }),
                JSON.stringify(env),
            );
        });
    });

    describe('a run', ({ it }) => {
        it('kixxDev() runs kixx-dev with --json and the project last, and resolves the envelope', async () => {
            const { session, commands, reported } = createSession();

            const run = await session.kixxDev([ 'deploy', '-e', `it-${ RUN_ID }` ], { timeout: 9000, input: 'x' });

            assertEqual(1, commands.length);
            assertEqual('/made-up/deno', commands[0].command);
            assertEqual(
                JSON.stringify([ 'run', '-A', KIXX_DEV, 'deploy', '-e', `it-${ RUN_ID }`, '--json', PROJECT ]),
                JSON.stringify(commands[0].args),
            );
            assertEqual(PROJECT, commands[0].cwd);
            assertEqual(API_TOKEN, commands[0].env.CLOUDFLARE_API_TOKEN);
            assertEqual(9000, commands[0].timeout);
            assertEqual('x', commands[0].input);

            assertEqual(1, dataOf(run).n);
            assertEqual('[a title] on Node.js 24.0.0: kixx-dev deploy -e it-<run id> exited 0 in 0 ms', reported[0]);
        });

        it('a run that is killed at its timeout rejects with what it wrote, and no hidden value', async () => {
            const { session, reported } = createSession({
                respond() {
                    throw Object.assign(new Error('The command did not exit within 4500 ms and was killed'), {
                        stdout: `wrote ${ DEPLOY_KEY }`,
                        stderr: `account ${ ACCOUNT_ID }`,
                    });
                },
            });

            let error = null;

            try {
                await session.kixxDev([ 'publish' ]);
            } catch (caught) {
                error = caught;
            }

            assert(error, 'expected a rejection');
            assertMatches('stdout: wrote [hidden]', error.message);
            assertMatches('stderr: account [hidden]', error.message);
            assertEqual(undefined, error.cause);
            assertMatches('did not finish', reported[0]);
        });

        it('dataOf() and refusalOf() read an envelope, and fail on the wrong one', async () => {
            const refused = { exitCode: 15, envelope: { ok: false, error: { code: 'WorkingTreeDirty', exitCode: 15 } } };

            assertEqual('WorkingTreeDirty', refusalOf(refused, 15, 'WorkingTreeDirty').error.code);

            for (const check of [ () => dataOf(refused), () => refusalOf(refused, 16, 'CommitNotPushed'), () => dataOf({ exitCode: 0, envelope: null }) ]) {
                let error = null;

                try {
                    check();
                } catch (caught) {
                    error = caught;
                }

                assert(error, 'expected a failure');
            }
        });

        it('assertShowsNothingHidden() says which secret a run printed, and never the secret', () => {
            const { session } = createSession();

            session.assertShowsNothingHidden({ stdout: `the account ${ ACCOUNT_ID }`, stderr: '' });

            let error = null;

            try {
                session.assertShowsNothingHidden({ stdout: '', stderr: `key: ${ DEPLOY_KEY }` });
            } catch (caught) {
                error = caught;
            }

            assert(error, 'expected a failure');
            assertMatches('the deploy key to stderr', error.message);
            assertFalsy(error.message.includes(DEPLOY_KEY));
        });
    });

    describe('steps', ({ it }) => {
        it('a failed step shows its last run with hidden values out, and stops the steps after it', async () => {
            const { session } = createSession({
                respond: () => ({ exitCode: 2, stdout: `{"ok":false} ${ API_TOKEN }`, stderr: `for ${ ACCOUNT_ID }` }),
            });

            const fakeIt = createFakeIt();
            const ran = [];

            session.step(fakeIt, 'first', async () => {
                ran.push('first');
            });

            session.step(fakeIt, 'second', async () => {
                ran.push('second');
                await session.kixxDev([ 'publish' ]);

                throw new Error(`it went wrong with ${ DEPLOY_KEY }`);
            });

            session.step(fakeIt, 'third', async () => {
                ran.push('third');
            });

            const results = await fakeIt.run();

            assertEqual('first,second', ran.join(','));
            assertEqual(null, results[0].error);
            assertEqual('second', session.failedStep());

            const { message } = results[1].error;

            assertMatches('it went wrong with [hidden]', message);
            assertMatches('kixx-dev publish\nexit code: 2\nstdout: {"ok":false} [hidden]\nstderr: for [hidden]', message);
            assertEqual(undefined, results[1].error.cause);

            assertMatches('Not run: it needs what the step "second" left', results[2].error.message);
        });
    });

    describe('a long run', ({ it }) => {
        it('startRun() starts kixx-dev and finish() reads it once it has ended', async () => {
            const { session, spawn, reported } = createSession();
            const handle = session.startRun([ 'deploy', '-e', `it-${ RUN_ID }` ]);
            const [ call ] = spawn.calls;

            assertEqual('/made-up/deno', call.command);
            assertEqual(
                JSON.stringify([ 'run', '-A', KIXX_DEV, 'deploy', '-e', `it-${ RUN_ID }`, '--json', PROJECT ]),
                JSON.stringify(call.args),
            );
            assertEqual(API_TOKEN, call.options.env.CLOUDFLARE_API_TOKEN);

            let error = null;

            try {
                handle.finish();
            } catch (caught) {
                error = caught;
            }

            assertMatches('is still running', error.message);

            call.child.write('stdout', '{"ok":true,"data":{"mode":"code"}}');
            call.child.exit(0);

            assertEqual(true, await handle.settled(0));
            assertEqual('code', dataOf(handle.finish()).mode);
            assertMatches('kixx-dev deploy -e it-<run id> exited 0 in', reported[0]);
            assertEqual(0, await session.stopLongRuns());
        });

        it('finish() throws for a run that was killed, with what it wrote and no hidden value', async () => {
            const { session, spawn } = createSession();
            const handle = session.startRun([ 'deploy' ], { timeoutMs: 20 });
            const [ call ] = spawn.calls;

            call.child.write('stderr', `uploading as ${ ACCOUNT_ID }`);

            assertEqual(true, await handle.settled(2000));

            let error = null;

            try {
                handle.finish();
            } catch (caught) {
                error = caught;
            }

            assertMatches('was ended by SIGKILL, at its limit of 20 ms', error.message);
            assertMatches('stderr: uploading as [hidden]', error.message);
        });

        it('stopLongRuns() kills what was started and never read', async () => {
            const { session, spawn } = createSession();

            session.startRun([ 'deploy' ]);
            session.startRun([ 'deploy' ]);

            assertEqual(2, await session.stopLongRuns());
            assertEqual('["SIGKILL"]', JSON.stringify(spawn.calls[0].child.signals));
            assertEqual('["SIGKILL"]', JSON.stringify(spawn.calls[1].child.signals));
            assertEqual(0, await session.stopLongRuns());
        });
    });

    describe('deleteRunResources()', ({ it }) => {
        const names = nameRunResources(RUN_ID);

        it('deletes the run\'s domain, Worker, namespaces, database, and bucket, found by the run\'s names', async () => {
            const api = createFakeApi();

            const leftBehind = await deleteRunResources({
                api,
                worker: names.worker,
                namespaceTitles: names.namespaceTitles,
                databaseNames: [ names.databaseName ],
                bucketNames: names.bucketNames,
                hostname: 'it.example.com',
            });

            assertEqual(0, leftBehind.length);
            assertEqual(
                JSON.stringify([
                    'listWorkerDomains it.example.com',
                    'deleteWorkerDomain domain-1',
                    `deleteWorker ${ names.worker }`,
                    `findKvNamespacesByTitle ${ names.namespaceTitles.join('+') }`,
                    'deleteKvNamespace ns-1',
                    'deleteKvNamespace ns-2',
                    `findD1DatabasesByName ${ names.databaseName }`,
                    'deleteD1Database db-1',
                    `deleteR2Bucket ${ names.worker }-files`,
                ]),
                JSON.stringify(api.calls),
            );
        });

        it('goes on after a failure, and resolves what it could not delete', async () => {
            const api = createFakeApi({ fail: [ 'deleteWorker' ] });

            const leftBehind = await deleteRunResources({ api, worker: names.worker, namespaceTitles: names.namespaceTitles, databaseNames: [], bucketNames: [] });

            assertEqual(1, leftBehind.length);
            assertMatches(`the Worker ${ names.worker } (`, leftBehind[0]);
            assert(api.calls.includes('deleteKvNamespace ns-2'));
            assertFalsy(api.calls.some((call) => call.startsWith('listWorkerDomains')));
            assertFalsy(api.calls.some((call) => call.startsWith('findD1DatabasesByName')), 'no database to look for');
            assertFalsy(api.calls.some((call) => call.startsWith('deleteR2Bucket')), 'no bucket to delete');
        });

        it('says which bucket it could not delete, as one that holds an object', async () => {
            const api = createFakeApi({ fail: [ 'deleteR2Bucket' ] });

            const leftBehind = await deleteRunResources({
                api,
                worker: names.worker,
                namespaceTitles: names.namespaceTitles,
                databaseNames: [ names.databaseName ],
                bucketNames: names.bucketNames,
            });

            assertEqual(1, leftBehind.length);
            assertMatches(`the R2 bucket ${ names.worker }-files (`, leftBehind[0]);
        });

        // The shared bucket holds the media of every environment of the test
        // app, so a mistake here can't be undone. Each case names it, or
        // another bucket that isn't the run's, beside the run's own.
        it('refuses the shared media bucket, and any bucket that is not the run\'s, and deletes nothing (CF-1, SEC-5)', async () => {
            const [ own ] = names.bucketNames;

            const cases = [
                { bucketNames: [ SHARED_MEDIA_BUCKET_NAME ], message: 'is never deleted' },
                { bucketNames: [ own, SHARED_MEDIA_BUCKET_NAME ], message: 'is never deleted' },
                { bucketNames: [ own, 'kixx-test-app-files' ], message: 'must start with the Worker\'s name' },
                { bucketNames: [ own, 'another-app-media' ], message: 'must start with the Worker\'s name' },
                { bucketNames: [ own, `${ THROWAWAY_WORKER_PREFIX }another-files` ], message: 'must start with the Worker\'s name' },
                { bucketNames: [ own, names.worker ], message: 'must start with the Worker\'s name' },
                { bucketNames: [ own, '' ], message: 'must start with the Worker\'s name' },
                { bucketNames: [ own, null ], message: 'must start with the Worker\'s name' },
                { bucketNames: SHARED_MEDIA_BUCKET_NAME, message: 'must be an array' },
                { bucketNames: undefined, message: 'must be an array' },
            ];

            for (const { bucketNames, message } of cases) {
                const api = createFakeApi();
                let error = null;

                try {
                    // eslint-disable-next-line no-await-in-loop
                    await deleteRunResources({
                        api,
                        worker: names.worker,
                        namespaceTitles: names.namespaceTitles,
                        databaseNames: [ names.databaseName ],
                        bucketNames,
                        hostname: 'it.example.com',
                    });
                } catch (caught) {
                    error = caught;
                }

                assertEqual('AssertionError', error?.name, JSON.stringify(bucketNames));
                assertMatches(message, error.message);
                assertEqual(0, api.calls.length, JSON.stringify(bucketNames));
            }
        });

        // The one Worker name the shared bucket's name does start with.
        it('refuses the shared media bucket whatever the Worker, and deletes nothing (CF-1, SEC-5)', async () => {
            const api = createFakeApi();
            let error = null;

            try {
                await deleteRunResources({
                    api,
                    worker: 'kixx-test-app',
                    namespaceTitles: [ 'kixx-test-app-content-store' ],
                    databaseNames: [],
                    bucketNames: [ SHARED_MEDIA_BUCKET_NAME ],
                });
            } catch (caught) {
                error = caught;
            }

            assertEqual('AssertionError', error?.name);
            assertMatches(`${ SHARED_MEDIA_BUCKET_NAME } is shared by every environment and is never deleted`, error.message);
            assertEqual(0, api.calls.length);
        });

        it('refuses a Worker or a namespace that is not a throwaway run\'s, and deletes nothing', async () => {
            const cases = [
                { worker: 'kixx-test-app', namespaceTitles: [ 'kixx-test-app-content-store' ] },
                { worker: THROWAWAY_WORKER_PREFIX, namespaceTitles: [ `${ THROWAWAY_WORKER_PREFIX }-content-store` ] },
                { worker: names.worker, namespaceTitles: [ 'kixx-test-app-content-store' ] },
                { worker: names.worker, namespaceTitles: [] },
                { worker: undefined, namespaceTitles: names.namespaceTitles },
                { worker: names.worker, namespaceTitles: names.namespaceTitles, databaseNames: [ 'kixx-test-app-document-store' ] },
                { worker: names.worker, namespaceTitles: names.namespaceTitles, databaseNames: undefined },
            ];

            for (const options of cases) {
                const api = createFakeApi();

                options.databaseNames = Object.hasOwn(options, 'databaseNames') ? options.databaseNames : [ names.databaseName ];
                options.bucketNames = names.bucketNames;

                let error = null;

                try {
                    // eslint-disable-next-line no-await-in-loop
                    await deleteRunResources({ api, ...options });
                } catch (caught) {
                    error = caught;
                }

                assert(error, 'expected a refusal');
                assertEqual(0, api.calls.length);
            }
        });
    });
});
