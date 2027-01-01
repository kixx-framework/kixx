import path from 'node:path';
import process from 'node:process';
import { requireOrigin, resolveDeployKey, resolveEnvironment } from '../../lib/environments/resolve-environment.js';
import AdminAPIClient from '../../lib/admin/admin-api-client.js';
import {
    LIST_FILTERS,
    listJobs,
    listJobSchedules,
    renderJob,
    renderJobList,
    renderRetry,
    renderScheduleList,
    retryJob,
    showJob,
} from '../../lib/admin/jobs.js';
import { wrapText } from '../../lib/text-wrap.js';
import UsageError from '../../lib/usage-error.js';
import { isNonEmptyString, isUndefined } from '../../lib/vendor/kixx-assert/mod.js';


export default class AdminJobsCommand {

    static description = `
        List an environment's background jobs, newest first, with filters.
        When there are more, the last line is the command for the next page.
        With --show, print one job; with --retry, queue a failed job again;
        with --schedules, list the recurring schedules.
    `;

    // Reads the environment's origin and deploy key from the project's settings.
    static requiresProject = true;

    static options = {
        environment: {
            type: 'string',
            short: 'e',
            description: 'The environment to use, such as production',
        },
        status: {
            type: 'string',
            description: 'List only jobs that are pending, running, completed, or failed',
        },
        name: {
            type: 'string',
            description: 'List only jobs with this name',
        },
        limit: {
            type: 'string',
            description: 'The most jobs to list, from 1 to 200; 50 by default',
        },
        cursor: {
            type: 'string',
            description: 'List the next page: the cursor the previous one printed',
        },
        show: {
            type: 'string',
            description: 'Print the job with this id',
        },
        retry: {
            type: 'string',
            description: 'Queue the failed job with this id again',
        },
        schedules: {
            type: 'boolean',
            description: 'List the recurring schedules',
        },
    };

    #projectDirectory;
    #config;
    #secrets;
    #cwd;
    #output;
    #env;
    #createClient;

    constructor(args) {
        const {
            projectDirectory,
            config,
            secrets,
            cwd = process.cwd(),
            output = process.stdout,
            env = process.env,
            createClient = (options) => new AdminAPIClient(options),
        } = args ?? {};

        this.#projectDirectory = projectDirectory;
        this.#config = config;
        this.#secrets = secrets;
        this.#cwd = cwd;
        this.#output = output;
        this.#env = env;
        this.#createClient = createClient;
    }

    async run(options) {
        const filters = readFilters(options);

        checkOptions(options, filters);

        const environment = resolveEnvironment({ environment: options?.environment, config: this.#config });
        const origin = requireOrigin(environment);

        const { deployKey, source } = resolveDeployKey({
            environment: environment.name,
            secrets: this.#secrets,
            env: this.#env,
        });

        const client = this.#createClient({ origin, deployKey });
        const target = { environment: environment.name, origin, deployKeySource: source };

        if (!isUndefined(options?.show)) {
            const data = await showJob({ client, target, id: options.show });
            this.#output.write(renderJob(data.job));
            return data;
        }

        if (!isUndefined(options?.retry)) {
            // Information, not a prompt: it names where the retry is written,
            // so a wrong -e shows in the transcript.
            this.#output.write(wrapText(`Retrying on ${ environment.name } (${ origin })\n`));

            const data = await retryJob({ client, target, id: options.retry });
            this.#output.write(renderRetry(data));
            return data;
        }

        if (options?.schedules === true) {
            const data = await listJobSchedules({ client, target });
            this.#output.write(renderScheduleList(data));
            return data;
        }

        const data = await listJobs({ client, target, filters });
        this.#output.write(renderJobList(data, { filters, directory: this.#directoryArgument() }));
        return data;
    }

    // The directory a printed command must name, when it was run from outside
    // the project.
    #directoryArgument() {
        if (isUndefined(this.#projectDirectory)) {
            return undefined;
        }

        const relative = path.relative(this.#projectDirectory, this.#cwd);
        const isInside = relative !== '..' && !relative.startsWith(`..${ path.sep }`) && !path.isAbsolute(relative);

        return isInside ? undefined : this.#projectDirectory;
    }
}

function readFilters(options) {
    const given = LIST_FILTERS.filter((name) => !isUndefined(options?.[name]));
    return Object.fromEntries(given.map((name) => [ name, options[name] ]));
}

function checkOptions(options, filters) {
    const modes = [
        isUndefined(options?.show) ? null : '--show',
        isUndefined(options?.retry) ? null : '--retry',
        options?.schedules === true ? '--schedules' : null,
    ].filter(Boolean);

    if (modes.length > 1) {
        throw new UsageError(`Pass only one of ${ modes.join(' and ') }.`);
    }

    const given = Object.keys(filters).map((name) => `--${ name }`);

    if (modes.length === 1 && given.length > 0) {
        throw new UsageError(
            `${ given.join(', ') } ${ given.length === 1 ? 'filters' : 'filter' } the list of jobs, and can't be used with ${ modes[0] }.`,
        );
    }

    for (const name of [ 'show', 'retry' ]) {
        if (options?.[name] === '') {
            throw new UsageError(`--${ name } needs a job id. "kixx-dev admin jobs -e <environment>" lists them.`);
        }
    }

    // The server reads an empty filter as none, and would list every job.
    for (const [ name, value ] of Object.entries(filters)) {
        if (!isNonEmptyString(value)) {
            throw new UsageError(`--${ name } needs a value.`);
        }
    }
}
