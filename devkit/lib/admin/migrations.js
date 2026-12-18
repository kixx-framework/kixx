/**
 * The logic behind `kixx-dev admin migrations`: list an environment's
 * migrations, or run one batch of one, through the Admin API with the
 * deploy key. It turns the server's answers into the refusals a command
 * throws, and renders what a person reads.
 * @module admin/migrations
 */

import AdminApiError from './admin-api-error.js';
import formatTable from '../format-table.js';
import { describeDeployKeySource } from '../environments/resolve-environment.js';
import { DeployKeyRejectedError, ServerOverloadedError, ServerUnreachableError } from '../publishing/refusals.js';
import { wrapText } from '../text-wrap.js';
import UsageError from '../usage-error.js';
import { assert, isNonEmptyString, isPlainObject } from '../vendor/kixx-assert/mod.js';


const MIGRATION_ALREADY_APPLIED = 'MigrationAlreadyAppliedError';
const MIGRATION_CURSOR_CONFLICT = 'MigrationCursorConflictError';
const MIGRATION_CONCURRENCY = 'MigrationConcurrencyError';
const TOO_MANY_FAILED_ATTEMPTS = 'TooManyFailedAttempts';
const BAD_REQUEST = 'BAD_REQUEST_ERROR';

// Not exported: nothing throws it, so it is never an `error.code`.
class MigrationRefusal extends UsageError {
    constructor(message, options) {
        super(message, options);

        if (isPlainObject(options?.data)) {
            this.data = options.data;
        }
    }
}

/**
 * The environment's app declares no migration with the id.
 */
export class MigrationNotFoundError extends MigrationRefusal {
    static code = 'MigrationNotFound';
}

/**
 * The migration's ledger refuses the batch: it is already applied, its
 * stored cursor is invalid, or another run advanced it first.
 */
export class MigrationConflictError extends MigrationRefusal {
    static code = 'MigrationConflict';
}

/**
 * A batch of the migration failed on the server. After a real batch the
 * ledger records the migration as failed.
 */
export class MigrationFailedError extends MigrationRefusal {
    static code = 'MigrationFailed';
}

/**
 * @typedef {Object} MigrationsTarget
 * @property {string} environment - The environment's name
 * @property {string} origin - Its site origin
 * @property {'environment-variable'|'secrets-file'} [deployKeySource] - Where the deploy key was read from. Never the key
 */

/**
 * Lists the migrations the environment's app and its plugins declare, with
 * each one's ledger status.
 * @param {Object} args
 * @param {Object} args.client - An `AdminAPIClient` made with the deploy key
 * @param {MigrationsTarget} args.target
 * @returns {Promise<{environment: string, origin: string, migrations: Object[]}>} `migrations` as the server sent them, in id order
 * @throws {UsageError} When the server can't be reached, refuses the deploy key, or has no migrations endpoint
 */
export async function listMigrations(args) {
    const { client, target } = args ?? {};

    assertTarget(client, target, 'listMigrations()');

    let migrations;
    try {
        migrations = await client.listMigrations();
    } catch (error) {
        throw translateMigrationsError(error, target, { listing: true });
    }

    return { environment: target.environment, origin: target.origin, migrations };
}

/**
 * Runs one batch of one migration.
 * @param {Object} args
 * @param {Object} args.client - An `AdminAPIClient` made with the deploy key
 * @param {MigrationsTarget} args.target
 * @param {string} args.id - The migration id
 * @param {boolean} [args.dryRun] - Preview the batch; nothing is written
 * @param {boolean} [args.force] - Restart an applied or failed migration from the beginning
 * @param {string} [args.cursor] - The cursor a prior dry-run batch returned
 * @returns {Promise<{environment: string, origin: string, migration: {id: string, status: string}, batch: {dryRun: boolean, done: boolean, cursor: ?string, stats: Object}}>}
 * @throws {MigrationNotFoundError} When no migration has the id
 * @throws {MigrationConflictError} When the ledger refuses the batch
 * @throws {MigrationFailedError} When the batch failed on the server
 * @throws {UsageError} When the server can't be reached, refuses the deploy key, or refuses the dry-run cursor
 */
export async function runMigrationBatch(args) {
    const { client, target, id, dryRun = false, force = false, cursor } = args ?? {};

    assertTarget(client, target, 'runMigrationBatch()');
    assert(isNonEmptyString(id), 'runMigrationBatch() requires a migration id');
    assert(!(dryRun && force), 'runMigrationBatch() cannot pass both dryRun and force');

    const options = { dryRun, force };

    if (isNonEmptyString(cursor)) {
        options.cursor = cursor;
    }

    let result;
    try {
        result = await client.runMigration(id, options);
    } catch (error) {
        throw await translateRunError(error, { client, target, id, dryRun, cursor });
    }

    return {
        environment: target.environment,
        origin: target.origin,
        migration: { id, status: result.status },
        batch: {
            dryRun: result.dryRun === true,
            done: result.done === true,
            cursor: result.cursor ?? null,
            stats: result.stats ?? {},
        },
    };
}

/**
 * Renders the list `listMigrations()` resolved: one row per migration, and
 * the stored error under a failed one.
 * @param {{migrations: Object[]}} data
 * @returns {string}
 */
export function renderMigrationList(data) {
    const { migrations } = data;

    if (migrations.length === 0) {
        return 'No migrations are registered.\n';
    }

    const rows = [ [ 'ID', 'OWNER', 'STATUS', 'DESCRIPTION' ] ];

    for (const migration of migrations) {
        rows.push([
            String(migration.id),
            String(migration.owner ?? ''),
            String(migration.status ?? ''),
            String(migration.description ?? ''),
        ]);
    }

    let text = formatTable(rows);

    const failed = migrations.filter((migration) => migration.status === 'failed' && isNonEmptyString(migration.error));

    for (const migration of failed) {
        text += `\n${ wrapText(`${ migration.id } failed: ${ migration.error }`) }\n`;
    }

    return text;
}

/**
 * Renders what `runMigrationBatch()` resolved. When the migration is not
 * done, the last line is the exact command for the next batch, unwrapped so
 * it can be copied whole.
 * @param {Object} data - What `runMigrationBatch()` resolved
 * @returns {string}
 */
export function renderBatchResult(data) {
    const { environment, migration, batch } = data;

    const lines = [
        `${ batch.dryRun ? 'Dry-run batch' : 'Batch' } of ${ migration.id }:`,
        `  done: ${ batch.done }`,
        `  status: ${ migration.status }`,
        `  stats: ${ JSON.stringify(batch.stats) }`,
    ];

    if (batch.dryRun) {
        lines.push(`  cursor: ${ batch.cursor }`);
    }

    let text = `${ lines.join('\n') }\n`;

    if (!batch.done) {
        const next = batch.dryRun
            ? `kixx-dev admin migrations -e ${ environment } --run ${ migration.id } --dry-run --cursor ${ batch.cursor }`
            : `kixx-dev admin migrations -e ${ environment } --run ${ migration.id }`;

        text += `\nNext: ${ next }\n`;
    } else if (batch.dryRun) {
        text += `\n${ wrapText('The dry run is done. Nothing was written.') }\n`;
    }

    return text;
}

async function translateRunError(error, context) {
    const { client, target, id, dryRun, cursor } = context;

    // A devkit class, so instanceof is safe, and matches its subclasses.
    if (!(error instanceof AdminApiError)) {
        return error;
    }

    const site = describeSite(target);
    const data = { id };
    const { status, apiCode } = error;

    if (status === 404) {
        return new MigrationNotFoundError(
            `No migration "${ id }" is declared in ${ site }. `
            + `"kixx-dev admin migrations -e ${ target.environment }" lists the migrations it declares.`,
            { cause: error, data },
        );
    }

    if (status === 409 && apiCode === MIGRATION_ALREADY_APPLIED) {
        return new MigrationConflictError(
            `Migration "${ id }" is already applied in ${ site }. Pass --force to run it again from the beginning.`,
            { cause: error, data: { id, conflict: 'already-applied' } },
        );
    }

    if (status === 409 && apiCode === MIGRATION_CURSOR_CONFLICT) {
        return new MigrationConflictError(
            `Migration "${ id }" has an invalid stored cursor in ${ site }, and is now failed. `
            + 'Restart it with --force.',
            { cause: error, data: { id, conflict: 'cursor' } },
        );
    }

    if (status === 409 && apiCode === MIGRATION_CONCURRENCY) {
        return new MigrationConflictError(
            `Another run advanced migration "${ id }" in ${ site } first. `
            + `List the migrations with "kixx-dev admin migrations -e ${ target.environment }", `
            + 'then try again without --force.',
            { cause: error, data: { id, conflict: 'concurrency' } },
        );
    }

    if (dryRun && status === 400 && apiCode === BAD_REQUEST && isNonEmptyString(cursor)) {
        return new UsageError(
            `${ capitalize(site) } refused the dry-run cursor of migration "${ id }". `
            + 'Start the dry run again without --cursor.',
            { cause: error },
        );
    }

    const common = translateCommonError(error, target);

    if (common !== error) {
        return common;
    }

    if (!Number.isInteger(status) || status < 400) {
        return error;
    }

    const detail = readDetail(error);

    if (dryRun) {
        return new MigrationFailedError(
            `The dry-run batch of migration "${ id }" failed in ${ site } (HTTP ${ status }${ detail }). `
            + 'Nothing was written.',
            { cause: error, data: { id, status: 'dry-run', error: null } },
        );
    }

    // The answer alone can't say whether the batch ran: read the ledger.
    const ledger = await readLedgerEntry(client, id);

    if (ledger?.status === 'failed') {
        const reason = isNonEmptyString(ledger.error) ? ` The ledger records: ${ ledger.error }` : '';

        return new MigrationFailedError(
            `A batch of migration "${ id }" failed in ${ site }, and the ledger records it as failed.${ reason } `
            + 'Fix the migration, deploy it, and run it again to resume from its last committed batch, '
            + 'or pass --force to restart it from the beginning.',
            { cause: error, data: { id, status: 'failed', error: ledger.error ?? null } },
        );
    }

    return new MigrationFailedError(
        `A batch of migration "${ id }" failed in ${ site } (HTTP ${ status }${ detail }). `
        + `List the migrations with "kixx-dev admin migrations -e ${ target.environment }" to see its status.`,
        { cause: error, data: { id, status: ledger?.status ?? null, error: ledger?.error ?? null } },
    );
}

function translateMigrationsError(error, target, options) {
    // A devkit class, so instanceof is safe, and matches its subclasses.
    if (!(error instanceof AdminApiError)) {
        return error;
    }

    // Only the list request reaches the endpoint with no id in its path,
    // so a 404 means the app has no migrations endpoint.
    if (options?.listing && error.status === 404) {
        return new ServerUnreachableError(
            `No migrations endpoint answered at ${ target.origin }, the site origin of the "${ target.environment }" `
            + 'environment. Check that the app running there installs the doc-store plugin, and that '
            + `app.environments.${ target.environment }.origin in .kixx/config.json is its site origin.`,
            { cause: error },
        );
    }

    return translateCommonError(error, target);
}

// The answers every Admin API request with the deploy key can meet. Returns
// the error itself for any other.
function translateCommonError(error, target) {
    const { status, apiCode } = error;
    const site = describeSite(target);
    const keySource = target.deployKeySource
        ? ` The key was read from ${ describeDeployKeySource(target.deployKeySource, target.environment) }.`
        : '';

    if (status === null) {
        return new ServerUnreachableError(
            `Could not reach ${ site }. Check that the app is running, and that `
            + `app.environments.${ target.environment }.origin in .kixx/config.json is its site origin.`,
            { cause: error },
        );
    }

    if (status === 401) {
        return new DeployKeyRejectedError(
            `${ capitalize(site) } refused the deploy key.${ keySource } `
            + 'The server\'s DEPLOY_KEY_HASH must be the hash of this key.',
            { cause: error },
        );
    }

    if (status === 429 && apiCode === TOO_MANY_FAILED_ATTEMPTS) {
        return new UsageError(
            `${ capitalize(site) } is refusing requests from this address, because too many had a wrong deploy key. `
            + `Fix the key first.${ keySource } The server's DEPLOY_KEY_HASH must be the hash of this key. `
            + `Then wait ${ describeWait(error.retryAfterSeconds) } and try again.`,
            { cause: error },
        );
    }

    if (status === 503) {
        return new ServerOverloadedError(
            `${ capitalize(site) } is overloaded and did not take the request. Try again later.`,
            { cause: error },
        );
    }

    return error;
}

async function readLedgerEntry(client, id) {
    try {
        const migrations = await client.listMigrations();
        return migrations.find((migration) => migration.id === id) ?? null;
    } catch {
        // The batch's own failure is what the operator needs; a failed
        // read only means the ledger can't be quoted.
        return null;
    }
}

function readDetail(error) {
    const detail = error.errors?.find((item) => isNonEmptyString(item?.detail))?.detail;
    return detail ? `: ${ detail }` : '';
}

function assertTarget(client, target, caller) {
    assert(client, `${ caller } requires an Admin API client`);
    assert(
        isNonEmptyString(target?.environment) && isNonEmptyString(target?.origin),
        `${ caller } requires a target with an environment and an origin`,
    );
}

function describeSite(target) {
    return `the "${ target.environment }" environment at ${ target.origin }`;
}

function describeWait(seconds) {
    if (!Number.isInteger(seconds) || seconds < 0) {
        return 'a few minutes';
    }

    if (seconds < 120) {
        return seconds === 1 ? '1 second' : `${ seconds } seconds`;
    }

    return `about ${ Math.ceil(seconds / 60) } minutes`;
}

function capitalize(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
}
