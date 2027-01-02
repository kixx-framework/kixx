// Nested in the panel's shell, at /panel/visits, and only when a plugin hosts a
// panel. So it may import that plugin.

import { PANEL_NAME } from '../panel/mod.js';


function showVisitsPanel(_context, _request, response) {
    return response.respondWithJSON(200, { panel: 'visits', host: PANEL_NAME });
}

export default [
    {
        pattern: '{/}',
        name: 'show',
        targets: [
            { name: 'show', methods: [ 'GET' ], requestHandlers: [ showVisitsPanel ] },
        ],
    },
];
