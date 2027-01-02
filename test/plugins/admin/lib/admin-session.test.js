import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { ADMIN_SESSION_TTL_SECONDS, isAdminSessionId } from '../../../../plugins/admin/lib/admin-session.js';
import { generateSecretToken } from '../../../../kixx/utils/crypto.js';
import { MALFORMED_IDS } from '../helpers/admin-context.js';


describe('admin session', ({ it }) => {
    it('lasts three days', () => {
        assertEqual(259200, ADMIN_SESSION_TTL_SECONDS);
    });

    it('recognizes the ids a session gets, and nothing else', () => {
        assertEqual(true, isAdminSessionId(generateSecretToken()));

        for (const value of MALFORMED_IDS) {
            assertEqual(false, isAdminSessionId(value), JSON.stringify(value));
        }
    });
});
