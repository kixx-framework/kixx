import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import routes from '../../../plugins/object-store/media-routes.js';


describe('object-store media routes', ({ it }) => {
    it('serves a file to anyone, with GET and HEAD only (DATA-3, SEC-5)', () => {
        assertEqual('routes', Object.keys(routes).join(','), 'no middleware');
        assertEqual('/:filename', routes.routes.map(({ pattern }) => pattern).join(','));
        assertEqual('GET,HEAD', routes.routes[0].targets.flatMap(({ methods }) => methods).join(','));
    });
});
