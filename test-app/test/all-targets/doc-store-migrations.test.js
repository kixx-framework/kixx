/**
 * doc-store's migrations endpoints, behind the deploy key, with the two
 * migrations the integration-probe plugin declares: one creates a table,
 * the other fills it in two batches.
 *
 * The target's ledger and table outlive a run, so every step works from
 * whatever an earlier run left: a migration that is already applied is run
 * again with `force`, and the writes replace their rows. The steps run in
 * order, and one that fails stops the ones after it.
 */
import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import { fetchWithDeployKey, getBaseUrl } from '../test-helpers/target.js';


const API = '/admin-api/v1/migrations';
const JSON_API = 'application/vnd.api+json';

const CREATE = '2026-12-18-create-probe-rows';
const FILL = '2026-12-18-fill-probe-rows';


describe('doc-store migrations', ({ it }) => {
    let failedStep = null;

    step('lists the probe\'s migrations with their owner and description', async () => {
        const migrations = await listMigrations();

        for (const id of [ CREATE, FILL ]) {
            const migration = migrations.get(id);

            assert(migration, `the list has no migration ${ id }`);
            assertEqual('integration-probe', migration.owner, id);
            assert(typeof migration.description === 'string' && migration.description.length > 0, `${ id } has no description`);
        }

        // A run that stopped half way leaves the fill migration running,
        // and a forced run resumes a running migration rather than restart
        // it. Finish it, so the steps below start from a known state.
        for (let batch = 0; batch < 3 && migrations.get(FILL).status === 'running'; batch += 1) {
            // eslint-disable-next-line no-await-in-loop
            const result = await runBatch(FILL, {});

            migrations.get(FILL).status = result.status;
        }

        assert(migrations.get(FILL).status !== 'running', 'the fill migration is still running');
    });

    step('a dry run of the table migration writes nothing and is done', async () => {
        const result = await runBatch(CREATE, { dryRun: true });

        assertEqual('dry-run', result.status);
        assertEqual(true, result.dryRun);
        assertEqual(true, result.done);
        assertEqual(null, result.cursor);
    });

    step('a forced real run of the table migration applies it', async () => {
        const result = await runBatch(CREATE, { force: true });

        assertEqual('applied', result.status);
        assertEqual(true, result.done);
        assertEqual('applied', (await listMigrations()).get(CREATE).status);
    });

    step('a real run of an applied migration without force is a 409', async () => {
        const response = await sendRun(CREATE, {});
        const body = await response.json();

        assertEqual(409, response.status);
        assertEqual('MigrationAlreadyAppliedError', body.errors?.[0]?.code);
    });

    step('dry runs of the fill migration follow its cursor, and a bad cursor is a 400', async () => {
        const first = await runBatch(FILL, { dryRun: true });

        assertEqual(false, first.done);
        assertEqual('2', first.cursor);
        assertEqual(2, first.stats?.rows);

        const second = await runBatch(FILL, { dryRun: true, cursor: first.cursor });

        assertEqual(true, second.done);
        assertEqual(null, second.cursor);
        assertEqual(1, second.stats?.rows);

        const refused = await sendRun(FILL, { dryRun: true, cursor: 'not-a-cursor' });

        await refused.arrayBuffer();

        assertEqual(400, refused.status);
    });

    step('a forced real run of the fill migration restarts it and runs one batch', async () => {
        const result = await runBatch(FILL, { force: true });

        assertEqual('running', result.status);
        assertEqual(false, result.done);
        assertEqual('2', result.cursor);
    });

    step('the next real run finishes it, and the ledger holds both batches', async () => {
        const result = await runBatch(FILL, {});

        assertEqual('applied', result.status);
        assertEqual(true, result.done);

        const migration = (await listMigrations()).get(FILL);

        assertEqual('applied', migration.status);
        assertEqual(2, migration.batchCount);
        assertEqual(3, migration.stats?.rows);
    });

    step('refuses a request with no deploy key', async () => {
        // A made-up client address, so the failure is counted against no
        // one else where the target trusts X-Forwarded-For.
        const [ a, b, c ] = crypto.getRandomValues(new Uint8Array(3));
        const response = await fetch(`${ getBaseUrl() }${ API }`, {
            headers: { 'x-forwarded-for': `10.${ a }.${ b }.${ c }` },
            redirect: 'manual',
        });
        const body = await response.json();

        assertEqual(401, response.status);
        assertEqual('DeployKeyRequired', body.errors?.[0]?.code);
    });

    // A test that fails stops the ones after it, which need what it left.
    function step(name, fn) {
        it(name, async () => {
            assert(failedStep === null, `Not run: it needs what the step "${ failedStep }" left, and that step failed`);

            try {
                await fn();
            } catch (error) {
                failedStep = name;
                throw error;
            }
        });
    }
});


// The declared migrations, by id: `owner`, `description`, and the ledger's
// attributes.
async function listMigrations() {
    const response = await fetchWithDeployKey(API, { headers: { accept: JSON_API } });
    const text = await response.text();

    assertEqual(200, response.status, `GET ${ API }: ${ text.slice(0, 500) }`);

    return new Map(JSON.parse(text).data.map(({ id, attributes }) => [ id, attributes ]));
}

function sendRun(id, attributes) {
    return fetchWithDeployKey(`${ API }/${ encodeURIComponent(id) }/run`, {
        method: 'POST',
        headers: { accept: JSON_API, 'content-type': JSON_API },
        body: JSON.stringify({ data: { type: 'MigrationRun', attributes } }),
    });
}

// One batch that must succeed: its `done`, `cursor`, `stats`, `status`, and
// `dryRun`.
async function runBatch(id, attributes) {
    const response = await sendRun(id, attributes);
    const text = await response.text();

    assertEqual(200, response.status, `POST ${ API }/${ id }/run ${ JSON.stringify(attributes) }: ${ text.slice(0, 500) }`);

    return JSON.parse(text).data.attributes;
}
