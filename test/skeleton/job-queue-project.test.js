// Projects whose one first-party plugin is job-queue: one that declares no
// job, and one where the app and a plugin of its own each declare one.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import { createFakeDurableObjectNamespace, fireFakeAlarm } from '../fakes/durable-object.js';
import { settlePromises } from '../plugins/job-queue/helpers/manual-timers.js';
import { assembleProject } from '../../tools/lib/assemble-project.js';
import {
    BUILD_ID,
    DEPLOY_KEY,
    DEPLOY_KEY_HASH,
    assembleAndLoad,
    bootOnCloudflare,
    bootOnNode,
} from './assembled-project-boot.js';


const HOUR_MS = 60 * 60 * 1000;

// Each job tells the test it ran through a service only the application has.
const HANDLER = `export async function handler(context, job) {
    if (job.payload?.fail) {
        throw Object.assign(new Error('nope'), { name: 'OperationalError', expected: true, retryable: false });
    }
    context.logger.info('test job ran');
    context.getService('JobRecorder').record(job);
}
`;

const JOB_FILES = {
    'app/app.json': JSON.stringify({ jobs: [ { name: 'tidy-pages', module: './jobs/tidy-pages.js' } ] }),
    'app/jobs/tidy-pages.js': `export const description = 'Tidies pages.';\nexport const schedule = { cron: '*/15 * * * *' };\n${ HANDLER }`,
    'plugins/visits/plugin.json': JSON.stringify({
        name: 'visits',
        version: '1.0.0',
        core: '7.0.0',
        description: 'Counts visits.',
        dependencies: [ 'job-queue' ],
        jobs: [ { name: 'count-visits', module: './jobs/count-visits.js' } ],
    }),
    'plugins/visits/jobs/count-visits.js': `export const description = 'Counts visits.';\n${ HANDLER }`,
};

function assembleWithJobQueue(files = {}) {
    return assembleAndLoad(async (targetDirectory) => {
        const sourceDirectory = path.join(path.dirname(targetDirectory), 'overlay');

        for (const [ name, content ] of Object.entries(files)) {
            const filepath = path.join(sourceDirectory, name);
            await fsp.mkdir(path.dirname(filepath), { recursive: true });
            await fsp.writeFile(filepath, content);
        }

        return assembleProject({
            targetDirectory,
            name: 'my-site',
            plugins: [ 'job-queue' ],
            overlays: Object.keys(files).map((name) => ({ from: path.join(sourceDirectory, name), to: name })),
        });
    });
}

// The project with an app that keeps the application context and registers the
// recorder. `initialize` runs last, before a server starts its loops.
function withRecorder(project, initialize = async () => {}) {
    const recorder = { appContext: null, jobs: [], waiting: [] };

    recorder.record = (job) => {
        recorder.jobs.push(job);
        recorder.waiting = recorder.waiting.filter(({ count, resolve }) => {
            if (recorder.jobs.length < count) {
                return true;
            }
            resolve();
            return false;
        });
    };

    // Resolves once that many jobs have run.
    recorder.ran = (count) => new Promise((resolve) => {
        recorder.waiting.push({ count, resolve });
        if (recorder.jobs.length >= count) {
            resolve();
        }
    });

    const app = {
        ...project.app,
        register(context) {
            context.registerService('JobRecorder', recorder);
            return project.app.register?.(context);
        },
        async initialize(context) {
            recorder.appContext = context;
            await project.app.initialize?.(context);
            await initialize(context);
        },
    };

    return { recorder, project: { ...project, app } };
}

// Boots the project as a Worker over the plain class of its own Durable
// Object, whose clock the test moves.
async function bootWorker(project) {
    const modulePath = path.join(project.directory, 'plugins/job-queue/adapters/cloudflare/lib/job-queue-store-core.js');
    const { default: JobQueueStoreCore } = await import(pathToFileURL(modulePath).href);

    const clock = { ms: Date.now() };
    const objects = [];

    const worker = bootOnCloudflare(project, {
        env: {
            ENVIRONMENT: 'production',
            BUILD_ID,
            DEPLOY_KEY_HASH,
            JOB_QUEUE_DURABLE_OBJECT: createFakeDurableObjectNamespace((state) => {
                const object = new JobQueueStoreCore({ ctx: state, env: worker.env, now: () => new Date(clock.ms) });
                objects.push({ state, object });
                return object;
            }),
        },
    });

    return { worker, objects, clock };
}

// Each job's own log line must name the job.
function assertStampedLogs(logLines, jobs) {
    const lines = logLines.filter((line) => line.includes('test job ran'));

    assertEqual(jobs.length, lines.length);

    for (const { id, name } of jobs) {
        const line = lines.find((candidate) => candidate.includes(id));

        assertMatches('jobId', line);
        assertMatches('jobName', line);
        assertMatches(name, line);
    }
}


// Every answer of the jobs endpoints. `runDueJobs(id)` runs what is due,
// that job included, and `tidy-pages` has a schedule. `count-visits` fails when its payload says so.
async function assertJobsEndpoints({ fetchPath, queue, context, runDueJobs }) {
    async function request(pathname, { method = 'GET', key = DEPLOY_KEY } = {}) {
        const headers = key ? { authorization: `Bearer ${ key }` } : {};
        const response = await fetchPath(`/admin-api/v1/jobs${ pathname }`, { method, headers });
        const text = await response.text();

        assertEqual(false, text.includes(DEPLOY_KEY));
        return { status: response.status, allow: response.headers.get('allow'), ...JSON.parse(text) };
    }

    const failing = await queue.enqueue(context, 'count-visits', { fail: true }, { key: 'visits' });
    const later = await queue.enqueue(context, 'tidy-pages', null, { delaySeconds: 3600 });
    await runDueJobs(failing.id);

    // The key is checked first, whatever the path names.
    for (const [ pathname, method ] of [ [ '', 'GET' ], [ '/schedules', 'GET' ], [ `/${ later.id }`, 'GET' ], [ `/${ failing.id }/retry`, 'POST' ] ]) {
        for (const key of [ null, 'kxdk_wrong' ]) {
            const { status, errors } = await request(pathname, { method, key });

            assertEqual('401 DeployKeyRequired', `${ status } ${ errors[0].code }`);
        }
    }

    // The list, its filters, and its pages.
    const list = await request('?name=tidy-pages&status=pending');
    assertEqual(200, list.status);
    assertEqual(true, list.data.some(({ id }) => id === later.id));
    assertEqual(true, list.data.every(({ attributes }) => attributes.name === 'tidy-pages' && attributes.status === 'pending'));
    assertEqual('Job', list.data[0].type);
    assertEqual(null, list.meta.cursor);

    const first = await request('?limit=1');
    const second = await request(`/?limit=1&cursor=${ first.meta.cursor }`);
    assertEqual(1, first.data.length);
    assertEqual(1, second.data.length);
    assertEqual(false, first.data[0].id === second.data[0].id);

    for (const query of [ 'status=done', 'limit=0', 'limit=201', 'cursor=x', 'name=a&name=b' ]) {
        assertEqual(400, (await request(`?${ query }`)).status, query);
    }

    // The schedules, which are never read as an id.
    for (const pathname of [ '/schedules', '/schedules/' ]) {
        const schedules = await request(pathname);

        assertEqual(200, schedules.status);
        assertEqual('JobSchedule tidy-pages', `${ schedules.data[0].type } ${ schedules.data[0].id }`);
    }
    assertEqual('405 GET', Object.values(await request('/schedules', { method: 'POST' })).slice(0, 2).join(' '));

    // One job.
    const job = await request(`/${ failing.id }`);
    assertEqual(200, job.status);
    assertEqual(failing.id, job.data.id);
    assertEqual('failed', job.data.attributes.status);
    assertEqual('OperationalError', job.data.attributes.lastError.name);

    for (const id of [ crypto.randomUUID(), 'not-a-uuid', '%00', `${ failing.id }%0A` ]) {
        assertEqual(404, (await request(`/${ id }`)).status, id);
        assertEqual(404, (await request(`/${ id }/retry`, { method: 'POST' })).status, id);
    }

    // A retry. The job fails again, so the second one finds its key taken.
    const pending = await request(`/${ later.id }/retry`, { method: 'POST' });
    assertEqual('409 CONFLICT_ERROR', `${ pending.status } ${ pending.errors[0].code }`);

    const retried = await request(`/${ failing.id }/retry`, { method: 'POST' });
    assertEqual(200, retried.status);
    assertEqual(failing.id, retried.data.id);
    assertEqual(0, retried.data.attributes.attempt);

    await runDueJobs(failing.id);
    await queue.enqueue(context, 'count-visits', null, { key: 'visits', delaySeconds: 3600 });
    assertEqual(409, (await request(`/${ failing.id }/retry`, { method: 'POST' })).status);
}


describe('a project with only the job-queue plugin', ({ before, after, it }) => {
    let project;

    // Copying the whole project takes longer than the default timeout on a
    // busy machine.
    before(async () => {
        project = await assembleWithJobQueue();
    }, { timeout: 20000 });

    after(() => project?.remove());

    it('declares no job, and exports the Durable Object class (PLUG-1, CF-2)', () => {
        assertEqual('job-queue', fs.readdirSync(path.join(project.directory, 'plugins')).join(','));
        assertEqual(0, project.nodeRegistry.jobs.length);
        assertMatches('JobQueueStore', project.readFile('cloudflare-durable-objects.generated.js'));
    });

    it('boots on the Node.js adapters with no jobs (DATA-4)', async () => {
        const { recorder, project: recording } = withRecorder(project);
        const dataDirectory = path.join(project.temporaryDirectory, 'data-directory');
        const app = await bootOnNode(recording, { env: { DATA_DIRECTORY: dataDirectory, DEPLOY_KEY_HASH } });

        try {
            assertEqual(200, (await fetch(`${ app.origin }/`)).status);

            const context = recorder.appContext;
            const { jobs } = await context.getService('JobQueue').list(context);

            assertEqual(0, jobs.length);
            assertEqual(true, fs.existsSync(path.join(dataDirectory, 'data/job-queue.sqlite')));
        } finally {
            await app.close();
        }
    }, { timeout: 10000 });

    it('boots as a Worker with no jobs (DATA-4)', async () => {
        const { project: recording } = withRecorder(project);
        const { worker, objects } = await bootWorker(recording);

        await worker.fetch(`${ worker.origin }/`);
        await worker.settle();

        assertEqual(1, objects.length);
        assertEqual(0, (await objects[0].object.listSchedules()).length);
    }, { timeout: 10000 });
});

describe('a project whose app and plugin declare jobs', ({ before, after, it }) => {
    let project;

    before(async () => {
        project = await assembleWithJobQueue(JOB_FILES);
    }, { timeout: 20000 });

    after(() => project?.remove());

    it('runs both jobs on the Node.js adapters (DATA-4)', async () => {
        // Recorded before the loop starts, so its first pass finds both.
        const { recorder, project: recording } = withRecorder(project, async (context) => {
            const queue = context.getService('JobQueue');

            await queue.enqueue(context, 'tidy-pages', null);
            await queue.enqueue(context, 'count-visits', { page: '/' });
        });

        const dataDirectory = path.join(project.temporaryDirectory, 'data-directory');
        const app = await bootOnNode(recording, { env: { DATA_DIRECTORY: dataDirectory, DEPLOY_KEY_HASH } });

        try {
            await recorder.ran(2);
        } finally {
            await app.close();
        }

        assertEqual('count-visits,tidy-pages', recorder.jobs.map(({ name }) => name).sort().join(','));
        assertEqual('/', recorder.jobs.find(({ name }) => name === 'count-visits').payload.page);
        assertEqual(2, app.logLines.filter((line) => line.includes('Job completed')).length);
        assertStampedLogs(app.logLines, recorder.jobs);
        assertEqual(0, app.fakeProcess.exitCodes.at(0));
    }, { timeout: 10000 });

    it('fails the boot on a bad job module, naming the job and its owner (PLUG-1)', () => {
        const jobs = [ { owner: 'visits', name: 'count-visits', module: { description: 'Counts.', handler() {}, retries: 3 } } ];
        let error = null;

        try {
            bootOnCloudflare({ ...project, cloudflareRegistry: { ...project.cloudflareRegistry, jobs } }, {
                env: { ENVIRONMENT: 'production', BUILD_ID, DEPLOY_KEY_HASH },
            });
        } catch (caught) {
            error = caught;
        }

        assertMatches('Job "count-visits" (declared by visits) exports "retries"', error?.message);
    });

    it('starts the schedule as a Worker after the first request, and runs both jobs from the alarm (DATA-4, PLUG-2)', async () => {
        const { recorder, project: recording } = withRecorder(project);
        const { worker, objects, clock } = await bootWorker(recording);

        assertEqual(0, objects.length);

        await worker.fetch(`${ worker.origin }/`);
        await worker.settle();

        assertEqual(1, objects.length, 'wake() creates the object');

        const [ { state, object } ] = objects;

        assertEqual('tidy-pages', (await object.listSchedules()).map(({ name }) => name).join(','));
        assertEqual('number', typeof await state.storage.getAlarm());

        const context = recorder.appContext.createRequestContext(worker.env);
        const { id } = await context.getService('JobQueue').enqueue(context, 'count-visits', null);

        clock.ms += HOUR_MS;
        const fired = await fireFakeAlarm({ state, object, now: () => clock.ms });

        assertEqual(null, fired.error);
        assertEqual('count-visits,tidy-pages', recorder.jobs.map(({ name }) => name).sort().join(','));
        assertEqual('completed', (await context.getService('JobQueue').get(context, id)).status);
        assertStampedLogs(worker.logLines, recorder.jobs);
    }, { timeout: 10000 });

    it('answers the jobs endpoints on the Node.js adapters (ADM-12)', async () => {
        const { recorder, project: recording } = withRecorder(project);
        const dataDirectory = path.join(project.temporaryDirectory, 'endpoints-data');
        const app = await bootOnNode(recording, { env: { DATA_DIRECTORY: dataDirectory, DEPLOY_KEY_HASH } });

        try {
            const context = recorder.appContext;
            const queue = context.getService('JobQueue');

            await assertJobsEndpoints({
                queue,
                context,
                fetchPath: (pathname, options) => fetch(`${ app.origin }${ pathname }`, options),
                // The server's own loop may have the job already.
                async runDueJobs(id) {
                    while (![ 'completed', 'failed' ].includes((await queue.get(context, id)).status)) {
                        await queue.processDueJobs();
                        await settlePromises();
                    }
                },
            });
        } finally {
            await app.close();
        }
    }, { timeout: 10000 });

    it('answers the jobs endpoints as a Worker (ADM-12)', async () => {
        const { recorder, project: recording } = withRecorder(project);
        const { worker, objects, clock } = await bootWorker(recording);
        const context = recorder.appContext.createRequestContext(worker.env);

        await assertJobsEndpoints({
            context,
            queue: context.getService('JobQueue'),
            fetchPath: (pathname, options) => worker.fetch(`${ worker.origin }${ pathname }`, options),
            async runDueJobs() {
                const [ { state, object } ] = objects;

                clock.ms += 1000;
                await fireFakeAlarm({ state, object, now: () => clock.ms });
            },
        });
    }, { timeout: 10000 });
});
