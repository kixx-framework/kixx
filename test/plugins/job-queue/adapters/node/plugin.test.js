import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import { register, start, stop } from '../../../../../plugins/job-queue/adapters/node/plugin.js';
import { validateJobRegistry } from '../../../../../plugins/job-queue/lib/job-registry.js';
import ApplicationContext from '../../../../../kixx/context/application-context.js';
import Logger from '../../../../../kixx/logger/logger.js';


function makeContext(root, overrides = {}) {
    return new ApplicationContext({
        runtime: {},
        env: { BOOT_ENV: 'yes' },
        logger: new Logger({ name: 'Test', level: 'NONE' }),
        config: {
            env: {
                JOB_QUEUE: {
                    enabled: true,
                    path: 'data/job-queue.sqlite',
                    pollIntervalSeconds: 1,
                    concurrency: 4,
                    drainTimeoutSeconds: 8,
                    retention: { completedMaxAgeDays: 7, failedMaxAgeDays: 30 },
                    ...overrides,
                },
            },
            resolveFilepath: (filepath) => path.join(root, ...filepath.split('/')),
        },
    });
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function useDirectory(fn) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kixx-job-queue-'));

    try {
        await fn(root);
    } finally {
        await fsp.rm(root, { recursive: true, force: true });
    }
}


describe('job-queue Node.js adapter', ({ it }) => {
    it('names the path of an invalid setting', () => {
        const cases = [
            [ 'concurrency', 0 ],
            [ 'path', '' ],
            [ 'pollIntervalSeconds', 0 ],
            [ 'drainTimeoutSeconds', -1 ],
            [ 'drainTimeoutSeconds', 8.5 ],
            [ 'retention.completedMaxAgeDays', { completedMaxAgeDays: 0.5, failedMaxAgeDays: 30 }, 'retention' ],
        ];

        for (const [ name, value, key = name ] of cases) {
            const error = catchError(() => register(makeContext('/nowhere', { [key]: value })));

            assertMatches(`context.config.env.JOB_QUEUE.${ name }`, error?.message);
        }
    });

    it('opens no database when it is registered and stopped but never started (PLUG-2)', async () => {
        await useDirectory(async (root) => {
            const context = makeContext(root);

            register(context);
            context.getService('JobQueue').setRegistry(new Map());

            await stop(context);
            await context.close();

            assertEqual(false, fs.existsSync(path.join(root, 'data')));
        });
    });

    it('runs a job with a context that reaches services, over the boot environment', async () => {
        await useDirectory(async (root) => {
            const context = makeContext(root);
            const seen = {};

            const handler = async (jobContext) => {
                seen.mailer = jobContext.getService('Mailer');
                seen.env = jobContext.env;
            };

            const mailer = {};
            context.registerService('Mailer', mailer);
            register(context);

            const queue = context.getService('JobQueue');
            queue.setRegistry(validateJobRegistry(new Map([ [ 'one', { name: 'one', description: 'One.', handler } ] ])));

            try {
                await queue.enqueue(context, 'one', null);
                await queue.processDueJobs();
            } finally {
                await context.close();
            }

            assertEqual(mailer, seen.mailer);
            assertEqual('yes', seen.env.BOOT_ENV);
        });
    });

    it('hands start() and stop() on to the queue, with onUnexpectedError', async () => {
        const calls = [];
        const onUnexpectedError = () => {};

        const context = {
            getService(name) {
                assertEqual('JobQueue', name);

                return {
                    start: (options) => calls.push(options.onUnexpectedError),
                    stop: async () => calls.push('stopped'),
                };
            },
        };

        assertEqual(undefined, start(context, { onUnexpectedError }));
        await stop(context);

        assertEqual(onUnexpectedError, calls[0]);
        assertEqual('stopped', calls[1]);
    });
});
