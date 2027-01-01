// Mounted at /visits-summary, at the top level, and only when the panel plugin
// is installed.

function showSummary(_context, _request, response) {
    return response.respondWithJSON(200, { summary: 'visits' });
}

export default [
    {
        pattern: '{/}',
        name: 'show',
        targets: [
            { name: 'show', methods: [ 'GET' ], requestHandlers: [ showSummary ] },
        ],
    },
];
