import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import ServerResponse from '../../../../../kixx/http-router/server-response.js';
import provideAdminNavigation from '../../../../../plugins/admin/lib/middleware/provide-admin-navigation.js';


describe('provideAdminNavigation middleware', ({ it }) => {
    it('adds the navigation of the signed-in user, for any method', () => {
        const user = { id: 'a-user' };

        // A POST can render a page too: the one that shows a new invite does.
        for (const method of [ 'GET', 'HEAD', 'POST' ]) {
            const calls = [];
            const context = {
                user,
                getService(name) {
                    assertEqual('AdminNavigation', name);
                    return {
                        forUser(...args) {
                            calls.push(args);
                            return { groups: [] };
                        },
                    };
                },
            };
            const response = new ServerResponse();
            const request = { method, url: new URL('https://www.example.com/admin/invites?cursor=a') };

            assertEqual(response, provideAdminNavigation(context, request, response));
            assertEqual(1, calls.length);
            assertEqual(user, calls[0][0]);
            assertEqual('/admin/invites', calls[0][1]);
            assertEqual(0, response.props.adminNav.groups.length);
        }
    });
});
