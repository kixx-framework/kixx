import HyperviewPageHandler from '../../../kixx/hyperview/hyperview-page-handler.js';
import adminAuthErrorHandler from '../lib/error-handlers/admin-auth-error-handler.js';
import {
    getAdminUserLoginForm,
    getNewAdminUserForm,
    postAdminLogout,
    postAdminUserLoginForm,
    postNewAdminUserForm,
} from '../lib/request-handlers/admin-users.js';


// Every render mints a fresh, session-bound CSRF token, so the rendered page
// cache must never store or serve one of these pages.
const renderPage = HyperviewPageHandler({ baseTemplateId: 'admin-login.html', usePageCache: false });


export default [
    {
        pattern: '/login/admin/new{.:suffix}',
        name: 'admin-login-form',
        errorHandlers: [
            adminAuthErrorHandler,
        ],
        targets: [
            {
                name: 'render-form',
                methods: [ 'GET', 'HEAD' ],
                requestHandlers: [
                    getAdminUserLoginForm,
                    renderPage,
                ],
            },
            {
                name: 'post-form',
                methods: [ 'POST' ],
                requestHandlers: [
                    postAdminUserLoginForm,
                    renderPage,
                ],
            },
        ],
    },
    {
        pattern: '/users/admin/new{.:suffix}',
        name: 'new-admin-user-form',
        errorHandlers: [
            adminAuthErrorHandler,
        ],
        targets: [
            {
                name: 'render-form',
                methods: [ 'GET', 'HEAD' ],
                requestHandlers: [
                    getNewAdminUserForm,
                    renderPage,
                ],
            },
            {
                name: 'post-form',
                methods: [ 'POST' ],
                requestHandlers: [
                    postNewAdminUserForm,
                    renderPage,
                ],
            },
        ],
    },
    {
        pattern: '/logout/admin',
        name: 'admin-logout',
        errorHandlers: [
            adminAuthErrorHandler,
        ],
        targets: [
            {
                name: 'logout',
                methods: [ 'POST' ],
                requestHandlers: [
                    postAdminLogout,
                ],
            },
        ],
    },
];
