/**
 * The logic behind `kixx-dev admin jobs`: list an environment's background
 * jobs and schedules, show one job, or retry a failed one, through the Admin
 * API with the deploy key. It turns the server's answers into the refusals a
 * command throws, and renders what a person reads.
 * @module admin/jobs
 */

import AdminApiError from './admin-api-error.js';
import { capitalize, describeSite, translateAdminApiError } from './translate-admin-api-error.js';
import formatTable from '../format-table.js';
import { ServerUnreachableError } from '../publishing/refusals.js';
import { formatShellOption, quoteShellArgument } from '../quote-shell-argument.js';
import UsageError from '../usage-error.js';
import { assert, isNonEmptyString, isObjectNotNull, isPlainObject, isString } from '../vendor/kixx-assert/mod.js';


const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * The options that filter the list, in the order the next page's command has them.
 * @type {ReadonlyArray<string>}
 */
export const LIST_FILTERS = Object.freeze([ 'status', 'name', 'limit', 'cursor' ]);

// Not exported: nothing throws it, so it is never an `error.code`.
class JobRefusal extends UsageError {
    constructor(message, options) {
        super(message, options);

        if (isPlainObject(options?.data)) {
            this.data = options.data;
        }
    }
}

/**
 * The environment's queue holds no job with the id.
 */
export class JobNotFoundError extends JobRefusal {
    static code = 'JobNotFound';
}

/**
 * The job can't be retried: it is not failed, or an active job holds its key
 * or its schedule.
 */
export class JobConflictError extends JobRefusal {
    static code = 'JobConflict';
}

/**
 * @typedef {import('./translate-admin-api-error.js').AdminApiTarget} AdminApiTarget
 */

/**
 * Lists one page of the environment's jobs, newest first.
 * @param {Object} args
 * @param {Object} args.client - An `AdminAPIClient` made with the deploy key
 * @param {AdminApiTarget} args.target
 * @param {{status?: string, name?: string, limit?: string, cursor?: string}} [args.filters] - Sent as given; the server checks them
 * @returns {Promise<{environment: string, origin: string, jobs: Object[], cursor: ?string}>} `jobs` as the server sent them; `cursor` is null on the last page
 * @throws {UsageError} When the server can't be reached, refuses the deploy key or a filter, or has no jobs endpoint
 */
export async function listJobs(args) {
    const { client, target, filters } = args ?? {};

    assertTarget(client, target, 'listJobs()');

    let page;
    try {
        page = await client.listJobs(filters);
    } catch (error) {
        throw translateListError(error, target);
    }

    return { environment: target.environment, origin: target.origin, jobs: page.jobs, cursor: page.cursor };
}

/**
 * Lists the schedules the environment's app and its plugins declare.
 * @param {Object} args
 * @param {Object} args.client - An `AdminAPIClient` made with the deploy key
 * @param {AdminApiTarget} args.target
 * @returns {Promise<{environment: string, origin: string, schedules: Object[]}>} Each schedule with its job's `name`, in name order
 * @throws {UsageError} When the server can't be reached, refuses the deploy key, or has no jobs endpoint
 */
export async function listJobSchedules(args) {
    const { client, target } = args ?? {};

    assertTarget(client, target, 'listJobSchedules()');

    let records;
    try {
        records = await client.listJobSchedules();
    } catch (error) {
        throw translateListError(error, target);
    }

    // A schedule has no id of its own: the resource's id is its job's name.
    const schedules = records.map(({ id, ...attributes }) => ({ name: id, ...attributes }));

    return { environment: target.environment, origin: target.origin, schedules };
}

/**
 * Reads one job.
 * @param {Object} args
 * @param {Object} args.client - An `AdminAPIClient` made with the deploy key
 * @param {AdminApiTarget} args.target
 * @param {string} args.id - The job's id
 * @returns {Promise<{environment: string, origin: string, job: Object}>}
 * @throws {JobNotFoundError} When no job has the id
 * @throws {UsageError} When the server can't be reached or refuses the deploy key
 */
export async function showJob(args) {
    const { client, target, id } = args ?? {};

    assertTarget(client, target, 'showJob()');
    assertJobId(id, target, 'showJob()');

    let job;
    try {
        job = await client.getJob(id);
    } catch (error) {
        throw translateJobError(error, { target, id });
    }

    return { environment: target.environment, origin: target.origin, job };
}

/**
 * Queues a failed job again, from its first attempt.
 * @param {Object} args
 * @param {Object} args.client - An `AdminAPIClient` made with the deploy key
 * @param {AdminApiTarget} args.target
 * @param {string} args.id - The job's id
 * @returns {Promise<{environment: string, origin: string, job: Object}>} The job as the server queued it
 * @throws {JobNotFoundError} When no job has the id
 * @throws {JobConflictError} When the job can't be retried
 * @throws {UsageError} When the server can't be reached or refuses the deploy key
 */
export async function retryJob(args) {
    const { client, target, id } = args ?? {};

    assertTarget(client, target, 'retryJob()');
    assertJobId(id, target, 'retryJob()');

    let job;
    try {
        job = await client.retryJob(id);
    } catch (error) {
        throw translateRetryError(error, { target, id });
    }

    return { environment: target.environment, origin: target.origin, job };
}

/**
 * Renders the page `listJobs()` resolved: one row per job and, when there is
 * another page, the exact command for it, unwrapped so it can be copied whole.
 * @param {Object} data - What `listJobs()` resolved
 * @param {Object} [options]
 * @param {Object} [options.filters] - The filters the page was read with
 * @param {string} [options.directory] - The project's directory, when the command needs it to find the project
 * @returns {string}
 */
export function renderJobList(data, options) {
    const { environment, jobs, cursor } = data;
    const { filters = {}, directory } = options ?? {};

    if (jobs.length === 0) {
        return 'No jobs found.\n';
    }

    const rows = [ [ 'ID', 'NAME', 'STATUS', 'ATTEMPT', 'RUN AT' ] ];

    for (const job of jobs) {
        rows.push([
            toText(job.id),
            toText(job.name),
            toText(job.status),
            `${ toText(job.attempt) }/${ toText(job.maxAttempts) }`,
            toText(job.runAt),
        ]);
    }

    const table = formatTable(rows);

    if (!isNonEmptyString(cursor)) {
        return table;
    }

    const words = [ 'kixx-dev admin jobs', formatShellOption('-e', environment) ];
    const next = { ...filters, cursor };

    for (const name of LIST_FILTERS) {
        if (isString(next[name])) {
            words.push(formatShellOption(`--${ name }`, next[name]));
        }
    }

    if (isNonEmptyString(directory)) {
        words.push(quoteShellArgument(directory));
    }

    return `${ table }\nNext: ${ words.join(' ') }\n`;
}

/**
 * Renders the schedules `listJobSchedules()` resolved, one row each.
 * @param {{schedules: Object[]}} data
 * @returns {string}
 */
export function renderScheduleList(data) {
    const { schedules } = data;

    if (schedules.length === 0) {
        return 'No schedules are declared.\n';
    }

    const rows = [ [ 'NAME', 'CRON (UTC)', 'NEXT RUN', 'LAST ENQUEUED', 'LAST JOB' ] ];

    for (const schedule of schedules) {
        rows.push([
            toText(schedule.name),
            toText(schedule.cron),
            toText(schedule.nextRunAt),
            toText(schedule.lastEnqueuedAt),
            toText(schedule.lastJobId),
        ]);
    }

    return formatTable(rows);
}

/**
 * Renders every field of a job. The payload is printed as JSON, and the last
 * error with its stack. No line is wrapped.
 * @param {Object} job
 * @returns {string}
 */
export function renderJob(job) {
    const { id, payload, lastError, ...fields } = job;
    const lines = [ `Job ${ id }:` ];

    for (const [ name, value ] of Object.entries(fields)) {
        lines.push(`  ${ name }: ${ toText(value) }`);
    }

    lines.push(`  payload: ${ JSON.stringify(payload ?? null) }`);

    if (!isObjectNotNull(lastError)) {
        lines.push('  lastError: none');
        return `${ lines.join('\n') }\n`;
    }

    const { stack, ...errorFields } = lastError;

    lines.push('  lastError:');

    for (const [ name, value ] of Object.entries(errorFields)) {
        lines.push(`    ${ name }: ${ toText(value) }`);
    }

    if (isNonEmptyString(stack)) {
        lines.push('    stack:', ...stack.split('\n').map((line) => `      ${ line }`));
    }

    return `${ lines.join('\n') }\n`;
}

/**
 * Renders what `retryJob()` resolved.
 * @param {{environment: string, job: Object}} data
 * @returns {string}
 */
export function renderRetry(data) {
    const { environment, job } = data;

    return `Queued job ${ job.id } (${ toText(job.name) }) again.\n`
        + `\nTo see how it went: kixx-dev admin jobs ${ formatShellOption('-e', environment) } --show ${ job.id }\n`;
}

function translateListError(error, target) {
    // A devkit class, so instanceof is safe, and matches its subclasses.
    if (!(error instanceof AdminApiError)) {
        return error;
    }

    // No id is in the path, so a 404 means the app has no jobs endpoint.
    if (error.status === 404) {
        return new ServerUnreachableError(
            `No jobs endpoint answered at ${ target.origin }, the site origin of the "${ target.environment }" `
            + 'environment. Check that the app running there installs the job-queue plugin, and that '
            + `app.environments.${ target.environment }.origin in .kixx/config.json is its site origin.`,
            { cause: error },
        );
    }

    if (error.status === 400) {
        const detail = readDetail(error);

        return new UsageError(
            `${ capitalize(describeSite(target)) } refused a filter${ detail ? `: ${ detail }` : '.' }`,
            { cause: error },
        );
    }

    return translateAdminApiError(error, target);
}

function translateJobError(error, { target, id }) {
    if (error instanceof AdminApiError && error.status === 404) {
        return createNotFoundError(target, id, { cause: error });
    }

    return translateAdminApiError(error, target);
}

function translateRetryError(error, { target, id }) {
    if (!(error instanceof AdminApiError)) {
        return error;
    }

    if (error.status === 409) {
        const detail = readDetail(error);

        return new JobConflictError(
            `Job "${ id }" can't be retried in ${ describeSite(target) }${ detail ? `: ${ detail }` : '.' }`,
            { cause: error, data: { id } },
        );
    }

    const translated = translateJobError(error, { target, id });

    // The request may have arrived even though its answer didn't.
    if (error.status === null) {
        return new ServerUnreachableError(
            `${ translated.message } The retry was sent once, and may have been queued: `
            + `"kixx-dev admin jobs -e ${ target.environment } --show ${ id }" shows the job.`,
            { cause: error },
        );
    }

    return translated;
}

function createNotFoundError(target, id, options) {
    return new JobNotFoundError(
        `No job "${ id }" is in the queue of ${ describeSite(target) }. `
        + 'It may have been purged: finished jobs are deleted after some days. '
        + `"kixx-dev admin jobs -e ${ target.environment }" lists the jobs it holds.`,
        { ...options, data: { id } },
    );
}

// Anything but a UUID names no job, and one such as "schedules" or "." would
// ask another endpoint.
function assertJobId(id, target, caller) {
    assert(isNonEmptyString(id), `${ caller } requires a job id`);

    if (!UUID_PATTERN.test(id)) {
        throw createNotFoundError(target, id);
    }
}

function toText(value) {
    if (value === null || value === undefined) {
        return 'none';
    }

    return isString(value) ? value : JSON.stringify(value);
}

function readDetail(error) {
    return error.errors?.find((item) => isNonEmptyString(item?.detail))?.detail ?? null;
}

function assertTarget(client, target, caller) {
    assert(client, `${ caller } requires an Admin API client`);
    assert(
        isNonEmptyString(target?.environment) && isNonEmptyString(target?.origin),
        `${ caller } requires a target with an environment and an origin`,
    );
}
