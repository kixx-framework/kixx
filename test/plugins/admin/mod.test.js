import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import * as admin from '../../../plugins/admin/mod.js';


describe('admin mod.js', ({ it }) => {
    // A public entry can't shrink after a release, so a new export is a
    // decision.
    it('exports exactly its three public functions', () => {
        assertEqual('authorize,evaluatePermissions,requirePermission', Object.keys(admin).sort().join(','));
    });
});
