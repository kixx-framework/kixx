import getMedia from './lib/media/request-handlers/get-media.js';


// Media, mounted at /media by the manifest. Anyone may read it.
export default {
    routes: [
        {
            pattern: '/:filename',
            name: 'file',
            targets: [
                {
                    name: 'get',
                    methods: [ 'GET', 'HEAD' ],
                    requestHandlers: [ getMedia ],
                },
            ],
        },
    ],
};
