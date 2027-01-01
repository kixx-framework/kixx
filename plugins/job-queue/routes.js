import { requireDeployKey } from '../../kixx/deploy-key/mod.js';
import { getJob } from './lib/request-handlers/get-job.js';
import { listJobSchedules } from './lib/request-handlers/list-job-schedules.js';
import { listJobs } from './lib/request-handlers/list-jobs.js';
import { retryJob } from './lib/request-handlers/retry-job.js';


// The jobs endpoints, mounted at /admin-api/v1/jobs by the manifest. A valid
// deploy key grants all of them, so the key is checked once, on the mount, and
// no route carries its own grant.
export default {
    inboundMiddleware: [ requireDeployKey ],
    routes: [
        {
            pattern: '{/}',
            name: 'list',
            targets: [
                {
                    name: 'get',
                    methods: [ 'GET' ],
                    requestHandlers: [ listJobs ],
                },
            ],
        },
        // Before /:id, which would take "schedules" for an id.
        {
            pattern: '/schedules{/}',
            name: 'schedules',
            targets: [
                {
                    name: 'get',
                    methods: [ 'GET' ],
                    requestHandlers: [ listJobSchedules ],
                },
            ],
        },
        {
            pattern: '/:id/retry',
            name: 'retry',
            targets: [
                {
                    name: 'post',
                    methods: [ 'POST' ],
                    requestHandlers: [ retryJob ],
                },
            ],
        },
        {
            pattern: '/:id',
            name: 'get',
            targets: [
                {
                    name: 'get',
                    methods: [ 'GET' ],
                    requestHandlers: [ getJob ],
                },
            ],
        },
    ],
};
