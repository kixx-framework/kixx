// The panel's shell, mounted at /panel by the plugin's manifest. Exporting an
// object, not an array, puts the middleware on the mount: it runs for every
// route below, and for every panel route another manifest adds. Those are
// placed before these routes, so the last one here hides none of them.

function markPanelResponse(_context, _request, response) {
    response.setHeader('x-fixture-panel', 'yes');
    return response;
}

function showPanel(context, _request, response) {
    return response.respondWithJSON(200, { title: context.getService('Panel').title });
}

function answerNotFound(_context, _request, response) {
    return response.respondWithJSON(404, { panel: 'not found' });
}

export default {
    inboundMiddleware: [ markPanelResponse ],
    routes: [
        {
            pattern: '{/}',
            name: 'home',
            targets: [
                { name: 'home', methods: [ 'GET' ], requestHandlers: [ showPanel ] },
            ],
        },
        {
            pattern: '*',
            name: 'not-found',
            targets: [
                { name: 'not-found', methods: [ 'GET' ], requestHandlers: [ answerNotFound ] },
            ],
        },
    ],
};
