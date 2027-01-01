import HyperviewPageHandler from '../../../kixx/hyperview/hyperview-page-handler.js';
import authorize from '../lib/middleware/authorize.js';
import {
    getAdminInvites,
    postCreateAdminInvite,
    postRevokeAdminInvite,
} from '../lib/request-handlers/admin-invites.js';


const INVITES_RESOURCE = 'urn:kixx:admin:user-invites';

const invitesDecision = (action) => [ { action: `urn:kixx:${ action }`, resource: INVITES_RESOURCE } ];

// Every render mints a fresh, session-bound CSRF token, and one of them shows a
// new invite's link, so the rendered page cache must never store or serve one
// of these pages.
const renderPage = HyperviewPageHandler({ baseTemplateId: 'admin.html', usePageCache: false });


export default [
    {
        // The suffix keeps "/admin.json" in the panel. Without it, a project's
        // catch-all route would answer it, to anyone, when JSON responses are on.
        pattern: '{.:suffix}{/}',
        name: 'admin-directory',
        targets: [
            {
                name: 'render-admin-directory',
                methods: [ 'GET', 'HEAD' ],
                requestHandlers: [ renderPage ],
            },
        ],
    },
    {
        pattern: '/style-guide{.:suffix}',
        name: 'style-guide',
        targets: [
            {
                name: 'render-style-guide-page',
                methods: [ 'GET', 'HEAD' ],
                requestHandlers: [ renderPage ],
            },
        ],
    },
    {
        // Revoke is its own route because it shares the POST method
        // with create-invite; one route cannot host two POST targets.
        pattern: '/invites/revoke',
        name: 'invites-revoke',
        targets: [
            {
                name: 'revoke',
                methods: [ 'POST' ],
                requestHandlers: [
                    authorize(invitesDecision('revoke')),
                    postRevokeAdminInvite,
                ],
            },
        ],
    },
    {
        // Without the suffix, the shell's last route would answer
        // "/invites.json", to every signed-in user, when JSON responses are on.
        pattern: '/invites{.:suffix}',
        name: 'invites',
        targets: [
            {
                name: 'render-invite-list',
                methods: [ 'GET', 'HEAD' ],
                requestHandlers: [
                    authorize(invitesDecision('list')),
                    getAdminInvites,
                    renderPage,
                ],
            },
            {
                name: 'create-invite',
                methods: [ 'POST' ],
                requestHandlers: [
                    authorize(invitesDecision('create')),
                    postCreateAdminInvite,
                    renderPage,
                ],
            },
        ],
    },
];
