import { getPublicFile } from './lib/files/request-handlers/file-content.js';


// Files, mounted at /files by the manifest when doc-store is installed.
// Anyone may read a published one.
export default {
    routes: [
        {
            pattern: '/:fileId',
            name: 'file',
            targets: [
                {
                    name: 'download',
                    methods: [ 'GET', 'HEAD' ],
                    requestHandlers: [ getPublicFile ],
                },
            ],
        },
    ],
};
