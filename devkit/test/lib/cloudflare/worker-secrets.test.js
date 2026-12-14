import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches, assertNotMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    assertServesNewestVersion,
    putSecrets,
    readDeployment,
    readDeploymentAfterWrite,
    readServedWorker,
} from '../../../lib/cloudflare/worker-secrets.js';
import CloudflareApiError from '../../../lib/cloudflare/cloudflare-api-error.js';
import { CloudflareUnreachableError } from '../../../lib/cloudflare/errors.js';
import createFakeCloudflareAccount from '../../helpers/fake-cloudflare-account.js';


function makeAccount(deployments, versions = [ 'v2', 'v1' ]) {
    return createFakeCloudflareAccount({ scripts: { 'my-site': { versions, deployments, secrets: [] } } });
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('cloudflare/worker-secrets', ({ describe }) => {

    describe('assertServesNewestVersion()', ({ it }) => {
        it('resolves the newest version when the newest deployment serves only it, at 100%', async () => {
            const client = makeAccount([ { id: 'd', versions: [ { version_id: 'v2', percentage: 100 } ] } ]);

            assertEqual('v2', await assertServesNewestVersion({ client, workerName: 'my-site', environment: 'production' }));
        });

        it('refuses with exit 22 and data otherwise', async () => {
            const cases = [
                [ { id: 'd', versions: [ { version_id: 'v1', percentage: 100 } ] } ],
                [ { id: 'd', versions: [ { version_id: 'v2', percentage: 50 }, { version_id: 'v1', percentage: 50 } ] } ],
                [],
            ];

            for (const deployments of cases) {
                const client = makeAccount(deployments);

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => {
                    return assertServesNewestVersion({ client, workerName: 'my-site', environment: 'staging' });
                });

                assertEqual('WorkerVersionNotDeployedError', error?.name);
                assertEqual('my-site', error.data.worker);
                assertEqual('v2', error.data.latestVersionId);
                assertEqual(deployments[0]?.versions.map(({ version_id }) => version_id).join(',') ?? '', error.data.servedVersionIds.join(','));
                assertMatches('so a secret change would put that version live', error.message);
                assertMatches('In the Cloudflare dashboard, deploy the newest version, then run this again', error.message);
            }
        });

        it('names deploy --allow-downtime only when the Worker serves one version', async () => {
            const rolledBack = makeAccount([ { id: 'd', versions: [ { version_id: 'v1', percentage: 100 } ] } ]);
            const split = makeAccount([
                { id: 'd', versions: [ { version_id: 'v2', percentage: 50 }, { version_id: 'v1', percentage: 50 } ] },
            ]);
            const neverDeployed = makeAccount([]);

            const read = (client) => {
                return catchAsyncError(() => assertServesNewestVersion({ client, workerName: 'my-site', environment: 'staging' }));
            };

            assertMatches(
                'then run this again, or run "kixx-dev deploy -e staging --allow-downtime" to replace it.',
                (await read(rolledBack)).message,
            );
            assertNotMatches('--allow-downtime', (await read(split)).message);
            assertNotMatches('--allow-downtime', (await read(neverDeployed)).message);
        });

        it('requires the environment\'s name', async () => {
            const client = makeAccount([ { id: 'd', versions: [ { version_id: 'v2', percentage: 100 } ] } ]);
            const error = await catchAsyncError(() => assertServesNewestVersion({ client, workerName: 'my-site' }));

            assertEqual('AssertionError', error?.name);
            assertEqual(0, client.calls.length);
        });
    });

    describe('putSecrets()', ({ it }) => {
        it('sends one bulk write with only the named secrets', async () => {
            const client = makeAccount([ { id: 'd', versions: [ { version_id: 'v2', percentage: 100 } ] } ]);

            assertEqual('A,B', (await putSecrets({ client, workerName: 'my-site', secrets: { B: 'b', A: 'a' } })).join(','));
            assertEqual(1, client.callsTo('patchScriptSecrets').length);
        });

        it('writes secrets named constructor and __proto__', async () => {
            const client = makeAccount([]);
            const secrets = Object.fromEntries([ [ 'constructor', 'a' ], [ '__proto__', 'b' ] ]);

            const names = await putSecrets({ client, workerName: 'my-site', secrets });

            assertEqual('__proto__,constructor', names.join(','));
        });

        it('refuses no secrets, or an empty value', async () => {
            const client = makeAccount([]);

            assert(await catchAsyncError(() => putSecrets({ client, workerName: 'my-site', secrets: {} })), 'no error for none');
            assert(await catchAsyncError(() => putSecrets({ client, workerName: 'my-site', secrets: { A: '' } })), 'no error for empty');
            assertEqual(0, client.callsTo('patchScriptSecrets').length);
        });
    });

    describe('readDeployment()', ({ it }) => {
        it('reports the newest version and whether it serves', async () => {
            const serving = makeAccount([ { id: 'd', versions: [ { version_id: 'v2', percentage: 100 } ] } ]);
            const notServing = makeAccount([ { id: 'd', versions: [ { version_id: 'v1', percentage: 100 } ] } ]);

            assertEqual('v2:true', Object.values(await readDeployment({ client: serving, workerName: 'my-site' })).join(':'));
            assertEqual('v2:false', Object.values(await readDeployment({ client: notServing, workerName: 'my-site' })).join(':'));
        });
    });

    describe('readDeploymentAfterWrite()', ({ it }) => {
        it('reports like readDeployment() when the read works', async () => {
            const client = makeAccount([ { id: 'd', versions: [ { version_id: 'v2', percentage: 100 } ] } ]);
            const result = await readDeploymentAfterWrite({ client, workerName: 'my-site' });

            assertEqual('v2:true:false', [ result.versionId, result.deployed, result.readBackFailed ].join(':'));
        });

        it('resolves nulls when Cloudflare fails the read, and rethrows a defect', async () => {
            const failures = [
                new CloudflareApiError('API error', { status: 500, method: 'GET', url: 'https://example.test/' }),
                new CloudflareUnreachableError('Could not reach Cloudflare'),
            ];

            for (const error of failures) {
                const client = makeAccount([]);
                client.failures.getLatestScriptVersionId = error;

                // eslint-disable-next-line no-await-in-loop
                const result = await readDeploymentAfterWrite({ client, workerName: 'my-site' });

                assertEqual('null:null:true', [ result.versionId, result.deployed, result.readBackFailed ].map(String).join(':'));
            }

            const client = makeAccount([]);
            client.failures.getLatestScriptVersionId = new TypeError('a defect');

            const caught = await catchAsyncError(() => readDeploymentAfterWrite({ client, workerName: 'my-site' }));

            assertEqual('TypeError', caught.name);
        });
    });

    describe('readServedWorker()', ({ it }) => {
        const SERVING = [ { id: 'd', versions: [ { version_id: 'v2', percentage: 100 } ] } ];

        function makeServing(bindings, secrets = [ 'DEPLOY_KEY_HASH', 'API_KEY' ]) {
            return createFakeCloudflareAccount({
                scripts: { 'my-site': { versions: [ { id: 'v2', bindings }, 'v1' ], deployments: SERVING, secrets } },
            });
        }

        it('returns the served build, its environment, and the secret names', async () => {
            const client = makeServing([
                { type: 'plain_text', name: 'ENVIRONMENT', text: 'production' },
                { type: 'plain_text', name: 'BUILD_ID', text: 'build-7' },
                { type: 'kv_namespace', name: 'KEY_VALUE_STORE', namespace_id: 'kv' },
            ]);

            const served = await readServedWorker({ client, workerName: 'my-site' });

            assertEqual('versionId,newestVersionId,secretNames,buildId,environment', Object.keys(served).join(','));
            assertEqual('v2', served.versionId);
            assertEqual('v2', served.newestVersionId);
            assertEqual('API_KEY,DEPLOY_KEY_HASH', served.secretNames.join(','));
            assertEqual('build-7', served.buildId);
            assertEqual('production', served.environment);
            assert(Object.isFrozen(served), 'frozen');
            assertEqual('v2', client.callsTo('getScriptVersion')[0].args[1]);
        });

        it('returns a null build for the placeholder, which binds only secrets', async () => {
            const served = await readServedWorker({ client: makeServing([]), workerName: 'my-site' });

            assertEqual('v2', served.versionId);
            assertEqual(null, served.buildId);
            assertEqual(null, served.environment);
            assertEqual('API_KEY,DEPLOY_KEY_HASH', served.secretNames.join(','));
        });

        it('returns a null version for a Worker that is missing or has no version, after one read', async () => {
            const missing = createFakeCloudflareAccount();
            const empty = createFakeCloudflareAccount({ scripts: { 'my-site': {} } });

            for (const client of [ missing, empty ]) {
                // eslint-disable-next-line no-await-in-loop
                const served = await readServedWorker({ client, workerName: 'my-site' });

                assertEqual(null, served.versionId);
                assertEqual(null, served.buildId);
                assertEqual(0, served.secretNames.length);
                assertEqual('getLatestScriptVersionId', client.calls.map(({ method }) => method).join(','));
            }
        });

        it('refuses with exit 22 when the newest version is not the one served, before it reads a secret name', async () => {
            const client = makeAccount([ { id: 'd', versions: [ { version_id: 'v1', percentage: 100 } ] } ]);

            const error = await catchAsyncError(() => readServedWorker({ client, workerName: 'my-site' }));

            assertEqual('WorkerVersionNotDeployedError', error?.name);
            assertEqual('WorkerVersionNotDeployed', error.constructor.code);
            assertEqual('v2', error.data.latestVersionId);
            assertEqual('v1', error.data.servedVersionIds.join(','));
            assertMatches('so an upload would carry the secrets of a version that isn\'t live', error.message);
            assertMatches('In the Cloudflare dashboard, deploy the newest version, then run this again.', error.message);
            assertMatches('Or run this again with --allow-downtime', error.message);
            assertEqual(0, client.callsTo('listScriptSecretNames').length);
            assertEqual(0, client.callsTo('getScriptVersion').length);
        });

        it('reads a rolled-back Worker with allowDowntime: the served version\'s build, the newest version\'s secrets', async () => {
            const client = createFakeCloudflareAccount({
                scripts: {
                    'my-site': {
                        versions: [
                            { id: 'v2', bindings: [ { type: 'plain_text', name: 'BUILD_ID', text: 'build-broken' } ] },
                            {
                                id: 'v1',
                                bindings: [
                                    { type: 'plain_text', name: 'BUILD_ID', text: 'build-good' },
                                    { type: 'plain_text', name: 'ENVIRONMENT', text: 'production' },
                                ],
                            },
                        ],
                        deployments: [ { id: 'd', versions: [ { version_id: 'v1', percentage: 100 } ] } ],
                        secrets: [ 'DEPLOY_KEY_HASH' ],
                    },
                },
            });

            const served = await readServedWorker({ client, workerName: 'my-site', allowDowntime: true });

            assertEqual('v1', served.versionId);
            assertEqual('v2', served.newestVersionId);
            assertEqual('build-good', served.buildId);
            assertEqual('production', served.environment);
            assertEqual('DEPLOY_KEY_HASH', served.secretNames.join(','));
            assertEqual('v1', client.callsTo('getScriptVersion').map(({ args }) => args[1]).join(','));
        });

        it('refuses a Worker split across two versions, or with nothing deployed, with allowDowntime too', async () => {
            const cases = [
                [ { id: 'd', versions: [ { version_id: 'v2', percentage: 50 }, { version_id: 'v1', percentage: 50 } ] } ],
                [ { id: 'd', versions: [ { version_id: 'v1', percentage: 90 } ] } ],
                [],
            ];

            for (const deployments of cases) {
                for (const allowDowntime of [ true, false ]) {
                    const client = makeAccount(deployments);

                    // eslint-disable-next-line no-await-in-loop
                    const error = await catchAsyncError(() => readServedWorker({ client, workerName: 'my-site', allowDowntime }));

                    assertEqual('WorkerVersionNotDeployedError', error?.name);
                    assertMatches('In the Cloudflare dashboard, deploy the newest version, then run this again.', error.message);
                    assertNotMatches('--allow-downtime', error.message);
                    assertEqual(0, client.callsTo('listScriptSecretNames').length);
                    assertEqual(0, client.callsTo('getScriptVersion').length);
                }
            }
        });

        it('changes nothing for a Worker that serves its newest version, with allowDowntime', async () => {
            const bindings = [ { type: 'plain_text', name: 'BUILD_ID', text: 'build-7' } ];

            const plain = await readServedWorker({ client: makeServing(bindings), workerName: 'my-site' });
            const allowed = await readServedWorker({ client: makeServing(bindings), workerName: 'my-site', allowDowntime: true });

            assertEqual(JSON.stringify(plain), JSON.stringify(allowed));
        });

        it('never returns or reads the text of a binding that is not plain text', async () => {
            const sentinel = `sentinel-secret-text-${ Math.random().toString(16).slice(2) }`;
            const account = makeServing([]);

            // A client that hands back what Cloudflare's schema allows: a text on a secret.
            const client = {
                ...account,
                async getScriptVersion() {
                    return {
                        id: 'v2',
                        resources: {
                            bindings: [
                                { type: 'secret_text', name: 'BUILD_ID', text: sentinel },
                                { type: 'secret_text', name: 'ENVIRONMENT', text: sentinel },
                                { type: 'secret_text', name: 'DEPLOY_KEY_HASH', text: sentinel },
                                null,
                            ],
                        },
                    };
                },
            };

            const served = await readServedWorker({ client, workerName: 'my-site' });

            assertEqual(null, served.buildId);
            assertEqual(null, served.environment);
            assertNotMatches(sentinel, JSON.stringify(served));
        });

        it('fails, and never reads a first deploy, when the version doesn\'t list its bindings', async () => {
            for (const version of [ { id: 'v2', resources: {} }, { id: 'v2' }, null, { id: 'v2', resources: { bindings: {} } } ]) {
                const client = { ...makeServing([]), getScriptVersion: async () => version };

                // eslint-disable-next-line no-await-in-loop
                const error = await catchAsyncError(() => readServedWorker({ client, workerName: 'my-site' }));

                assertEqual('CloudflareApiError', error?.name);
                assertMatches('can\'t read what the Worker serves', error.message);
            }
        });
    });
});
