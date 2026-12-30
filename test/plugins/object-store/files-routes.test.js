import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import routes from '../../../plugins/object-store/files-routes.js';

describe('Public file routes', ({ it }) => {
    it('reserves the stable file namespace for GET and HEAD', () => {
        assertEqual('routes', Object.keys(routes).join(','), 'no middleware');
        assertEqual('/:fileId', routes.routes.map(({ pattern }) => pattern).join(','));
        assertEqual('GET,HEAD', routes.routes[0].targets.flatMap(({ methods }) => methods).join(','));
    });
});
