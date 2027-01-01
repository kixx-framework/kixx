import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { createContextForJob } from '../../../../plugins/job-queue/lib/job-context.js';
import ApplicationContext from '../../../../kixx/context/application-context.js';


const JOB = { id: 'job-1', name: 'expire-admin-invite' };

function makeApplicationContext() {
    const entries = [];
    const record = (message, info) => entries.push({ message, info });

    const logger = {
        name: 'app',
        info: record,
        error: record,
        // As the application logger does once it is finalized after boot.
        createChild() {
            throw new Error('finalized');
        },
    };

    const context = new ApplicationContext({ config: { name: 'job-app' }, runtime: {}, env: { APP_ONLY: 'yes' }, logger });

    return { context, entries };
}


describe('createContextForJob()', ({ it }) => {
    it('reaches the application\'s services, over the job\'s environment, with no request', () => {
        const { context } = makeApplicationContext();
        context.registerService('Mailer', { id: 1 });

        const jobContext = createContextForJob(context, { JOB_ONLY: 'yes' }, JOB);

        assertEqual(1, jobContext.getService('Mailer').id);
        assertEqual(context.config, jobContext.config);
        assertEqual('yes', jobContext.env.JOB_ONLY);
        assertEqual(undefined, jobContext.env.APP_ONLY);
        assertEqual(undefined, jobContext.requestId);
        assertEqual(null, jobContext.user);
    });

    it('logs through the application logger, stamped with the job id and name', () => {
        const { context, entries } = makeApplicationContext();
        const { logger } = createContextForJob(context, {}, JOB);

        logger.info('sending', { to: 'a@example.com' });
        logger.error('failed');

        assertEqual('sending', entries[0].message);
        assertEqual('job-1', entries[0].info.jobId);
        assertEqual('expire-admin-invite', entries[0].info.jobName);
        assertEqual('a@example.com', entries[0].info.to);
        assertEqual('job-1', entries[1].info.jobId);
    });
});
