import { requireDeployKey } from '../../kixx/deploy-key/mod.js';
import postMedia from './lib/media/request-handlers/post-media.js';


// The upload endpoint, mounted at /admin-api/v1/media by the manifest. The
// deploy key is the only credential it takes.
export default {
    inboundMiddleware: [ requireDeployKey ],
    routes: [
        {
            pattern: '{/}',
            name: 'upload',
            targets: [
                {
                    name: 'post',
                    methods: [ 'POST' ],
                    requestHandlers: [ postMedia ],
                },
            ],
        },
    ],
};
