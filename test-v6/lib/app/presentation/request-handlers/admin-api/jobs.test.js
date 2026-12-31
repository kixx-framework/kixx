import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { deriveRolePermissions } from '../../../../../app/permissions/roles.js';
import { evaluatePermissions } from '../../../../../kixx/permissions/permission-validation.js';


describe('Admin API job permissions', ({ it }) => {
    it('grants the developer role all job actions and denies unknown roles', () => {
        const resource = 'urn:kixx:admin:jobs';

        for (const action of [ 'urn:kixx:list', 'urn:kixx:get', 'urn:kixx:update' ]) {
            assertEqual(true, evaluatePermissions(deriveRolePermissions([ 'developer' ]), { action, resource }));
            assertEqual(false, evaluatePermissions(deriveRolePermissions([ 'unknown-role' ]), { action, resource }));
        }
    });
});
