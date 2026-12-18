import process from 'node:process';
import { requireOrigin, resolveDeployKey, resolveEnvironment } from '../../lib/environments/resolve-environment.js';
import AdminAPIClient from '../../lib/admin/admin-api-client.js';
import {
    listMigrations as defaultListMigrations,
    renderBatchResult,
    renderMigrationList,
    runMigrationBatch as defaultRunMigrationBatch,
} from '../../lib/admin/migrations.js';
import { wrapText } from '../../lib/text-wrap.js';
import UsageError from '../../lib/usage-error.js';
import { isNonEmptyString, isUndefined } from '../../lib/vendor/kixx-assert/mod.js';


export default class AdminMigrationsCommand {

    static description = `
        List the migrations an environment's app and its plugins declare, with
        each one's status. With --run, run one batch of one migration: a dry
        run with --dry-run, or a real run that records its progress. When the
        migration is not done, the last line is the command for the next
        batch.
    `;

    // Reads the environment's origin and deploy key from the project's settings.
    static requiresProject = true;

    static options = {
        environment: {
            type: 'string',
            short: 'e',
            description: 'The environment to use, such as production',
        },
        run: {
            type: 'string',
            description: 'Run one batch of the migration with this id',
        },
        'dry-run': {
            type: 'boolean',
            description: 'With --run: preview the batch; nothing is written',
        },
        force: {
            type: 'boolean',
            description: 'With --run: restart an applied or failed migration from the beginning',
        },
        cursor: {
            type: 'string',
            description: 'With --run --dry-run: the cursor the previous dry-run batch printed',
        },
    };

    #config;
    #secrets;
    #output;
    #env;
    #createClient;
    #listMigrations;
    #runMigrationBatch;

    constructor(args) {
        const {
            config,
            secrets,
            output = process.stdout,
            env = process.env,
            createClient = (options) => new AdminAPIClient(options),
            listMigrations = defaultListMigrations,
            runMigrationBatch = defaultRunMigrationBatch,
        } = args ?? {};

        this.#config = config;
        this.#secrets = secrets;
        this.#output = output;
        this.#env = env;
        this.#createClient = createClient;
        this.#listMigrations = listMigrations;
        this.#runMigrationBatch = runMigrationBatch;
    }

    async run(options) {
        const id = options?.run;
        const dryRun = options?.['dry-run'] === true;
        const force = options?.force === true;
        const cursor = options?.cursor;

        checkOptions({ id, dryRun, force, cursor });

        const environment = resolveEnvironment({ environment: options?.environment, config: this.#config });
        const origin = requireOrigin(environment);

        const { deployKey, source } = resolveDeployKey({
            environment: environment.name,
            secrets: this.#secrets,
            env: this.#env,
        });

        const client = this.#createClient({ origin, deployKey });
        const target = { environment: environment.name, origin, deployKeySource: source };

        if (isUndefined(id)) {
            const data = await this.#listMigrations({ client, target });
            this.#output.write(renderMigrationList(data));
            return data;
        }

        if (!dryRun) {
            // Information, not a prompt: it names where a run that writes
            // goes, so a wrong -e shows in the transcript.
            this.#output.write(wrapText(`Running on ${ environment.name } (${ origin })\n`));
        }

        const data = await this.#runMigrationBatch({ client, target, id, dryRun, force, cursor });

        this.#output.write(renderBatchResult(data));

        return data;
    }
}

function checkOptions({ id, dryRun, force, cursor }) {
    if (isUndefined(id)) {
        const given = [
            dryRun ? '--dry-run' : null,
            force ? '--force' : null,
            isUndefined(cursor) ? null : '--cursor',
        ].filter(Boolean);

        if (given.length > 0) {
            throw new UsageError(`${ given.join(', ') } ${ given.length === 1 ? 'needs' : 'need' } --run <id>.`);
        }

        return;
    }

    if (!isNonEmptyString(id)) {
        throw new UsageError('--run needs a migration id, such as --run 2026-12-18-add-tags.');
    }

    if (dryRun && force) {
        throw new UsageError('Pass --dry-run or --force, not both.');
    }

    if (!isUndefined(cursor) && !dryRun) {
        throw new UsageError('--cursor works only with --dry-run. A real run continues from the cursor the server stored.');
    }

    if (!isUndefined(cursor) && !isNonEmptyString(cursor)) {
        throw new UsageError('--cursor needs the cursor the previous dry-run batch printed.');
    }
}
