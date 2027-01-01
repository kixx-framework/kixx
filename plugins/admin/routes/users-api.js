import { acceptAdminInvite } from '../lib/request-handlers/accept-invite.js';


export default [
    {
        pattern: '/invite{/}',
        name: 'accept-invite',
        targets: [
            {
                name: 'post',
                methods: [ 'POST' ],
                requestHandlers: [
                    acceptAdminInvite,
                ],
            },
        ],
    },
];
