import fs from 'node:fs';
import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import routes from '../../../plugins/object-store/admin-media-routes.js';
import { requireDeployKey } from '../../../kixx/deploy-key/mod.js';
import { mountRoutes } from '../../../kixx/http-router/mount-routes.js';
import VirtualHost from '../../../kixx/http-router/virtual-host.js';


const manifest = JSON.parse(fs.readFileSync(new URL('../../../plugins/object-store/plugin.json', import.meta.url), 'utf8'));


describe('object-store admin media routes', ({ it }) => {
    it('takes the deploy key and nothing else, and only POST (DATA-3, SEC-5)', () => {
        assertEqual('inboundMiddleware,routes', Object.keys(routes).join(','));
        assertEqual(1, routes.inboundMiddleware.length);
        assertEqual(requireDeployKey, routes.inboundMiddleware[0]);

        assertEqual(1, routes.routes.length);
        assertEqual('POST', routes.routes[0].targets.flatMap(({ methods }) => methods).join(','));
    });

    it('is mounted at /admin-api/v1/media by the manifest', () => {
        const { module, mount, name } = manifest.routes.find((entry) => entry.module === './admin-media-routes.js');
        const [ route ] = VirtualHost.fromSpecification({
            hostname: 'example.com',
            routes: mountRoutes({ plugin: 'object-store', module, mount, name, routes }),
        }).routes;

        assertEqual('admin-api-media/upload', route.name);
        assertEqual(true, route.matchPathname('/admin-api/v1/media') !== null);
        assertEqual(null, route.matchPathname('/admin-api/v1/media/abc.png'));
    });
});
