import { describe } from 'kixx-test';
import { assert, assertEqual, assertMatches } from '../../../lib/vendor/kixx-assert/mod.js';
import {
    assertServesNewestVersion,
    putSecrets,
    readDeployment,
    readDeploymentAfterWrite,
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

            assertEqual('v2', await assertServesNewestVersion({ client, workerName: 'my-site' }));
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
                const error = await catchAsyncError(() => assertServesNewestVersion({ client, workerName: 'my-site' }));

                assertEqual('WorkerVersionNotDeployedError', error?.name);
                assertEqual('my-site', error.data.worker);
                assertEqual('v2', error.data.latestVersionId);
                assertEqual(deployments[0]?.versions.map(({ version_id }) => version_id).join(',') ?? '', error.data.servedVersionIds.join(','));
                assertMatches('deploy', error.message);
            }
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
});
