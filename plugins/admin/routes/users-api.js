import * as AdminAPI from '../app/presentation/request-handlers/admin-api/mod.js';


export default [
    {
        pattern: '/users/invite{/}',
        name: 'accept-invite',
        targets: [
            {
                name: 'post',
                methods: [ 'POST' ],
                requestHandlers: [
                    AdminAPI.acceptAdminInvite,
                ],
            },
        ],
    },
];
