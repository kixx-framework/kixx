import HyperviewPageHandler from '../../../kixx/hyperview/hyperview-page-handler.js';
import adminErrorHandler from '../lib/error-handlers/admin-error-handler.js';
import authenticateAdminUser from '../lib/middleware/authenticate-admin-user.js';
import provideAdminLogoutForm from '../lib/middleware/provide-admin-logout-form.js';
import provideAdminNavigation from '../lib/middleware/provide-admin-navigation.js';


// Every page of the panel, whichever manifest adds it, is nested in this
// mount, ahead of the route below. So each one is behind the sign-in, and has
// the navigation and the sign-out form.
export default {
    inboundMiddleware: [
        authenticateAdminUser,
        provideAdminLogoutForm,
        provideAdminNavigation,
    ],
    errorHandlers: [
        adminErrorHandler,
    ],
    routes: [
        {
            // Matches what no other panel route does, so it must stay last. It
            // serves a published page that needs no route of its own, and
            // answers 404 in the panel for anything else.
            pattern: '*',
            name: 'static-pages',
            targets: [
                {
                    name: 'render-static-page',
                    methods: [ 'GET', 'HEAD' ],
                    requestHandlers: [
                        HyperviewPageHandler({ baseTemplateId: 'admin.html', usePageCache: false }),
                    ],
                },
            ],
        },
    ],
};
