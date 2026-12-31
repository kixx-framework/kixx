import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import routeModule from '../../../plugins/job-queue/routes.js';
import { getJob } from '../../../plugins/job-queue/lib/request-handlers/get-job.js';
import { listJobSchedules } from '../../../plugins/job-queue/lib/request-handlers/list-job-schedules.js';
import { listJobs } from '../../../plugins/job-queue/lib/request-handlers/list-jobs.js';
import { retryJob } from '../../../plugins/job-queue/lib/request-handlers/retry-job.js';
import { requireDeployKey } from '../../../kixx/deploy-key/mod.js';
import { mountRoutes } from '../../../kixx/http-router/mount-routes.js';
import VirtualHost from '../../../kixx/http-router/virtual-host.js';


const MANIFEST_FILE = fileURLToPath(new URL('../../../plugins/job-queue/plugin.json', import.meta.url));
const ID = '0b9f6f0e-6d0f-4c35-9a53-5b1c1f6f0a11';

// The routes as a project's manifests mount them.
function mountedRoutes() {
    const [ entry ] = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8')).routes;

    return VirtualHost.fromSpecification({
        hostname: 'example.com',
        routes: mountRoutes({ plugin: 'job-queue', module: entry.module, mount: entry.mount, name: entry.name, routes: routeModule }),
    }).routes;
}


describe('job-queue routes', ({ it }) => {

    it('puts the deploy key check, and only it, on the mount (ADM-12)', () => {
        assertEqual('inboundMiddleware,routes', Object.keys(routeModule).join(','));
        assertEqual(1, routeModule.inboundMiddleware.length);
        assertEqual(requireDeployKey, routeModule.inboundMiddleware[0]);
    });

    it('gives each path its route, method, and one handler', () => {
        const cases = [
            [ '/admin-api/v1/jobs', 'list', 'GET', listJobs ],
            [ '/admin-api/v1/jobs/', 'list', 'GET', listJobs ],
            [ '/admin-api/v1/jobs/schedules', 'schedules', 'GET', listJobSchedules ],
            [ '/admin-api/v1/jobs/schedules/', 'schedules', 'GET', listJobSchedules ],
            [ `/admin-api/v1/jobs/${ ID }`, 'get', 'GET', getJob ],
            [ `/admin-api/v1/jobs/${ ID }/retry`, 'retry', 'POST', retryJob ],
        ];

        for (const [ pathname, name, method, handler ] of cases) {
            // The router takes the first route that matches.
            const index = mountedRoutes().findIndex((route) => route.matchPathname(pathname));
            const { targets } = routeModule.routes[index];

            assertEqual(`admin-api-jobs/${ name }`, mountedRoutes()[index].name, pathname);
            assertEqual(1, targets.length);
            assertEqual(method, targets[0].methods.join(','));
            assertEqual(1, targets[0].requestHandlers.length);
            assertEqual(handler, targets[0].requestHandlers[0]);
        }
    });
});
