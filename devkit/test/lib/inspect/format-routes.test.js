import { describe } from 'kixx-test';
import { assertEqual } from '../../../lib/vendor/kixx-assert/mod.js';
import { formatRoutes } from '../../../lib/inspect/format-routes.js';


function makeTarget(qualifiedName, methods, requestHandlers) {
    return {
        name: qualifiedName.split('/').at(-1),
        qualifiedName,
        methods,
        tags: [],
        requestHandlers,
        errorHandlers: [],
    };
}

const VIRTUAL_HOSTS = Object.freeze([
    {
        name: 'app',
        hostname: '*',
        pattern: null,
        routes: [
            {
                name: 'api/items',
                pattern: '/api/items/:id',
                inboundMiddleware: [ 'requireUser', '(anonymous)' ],
                outboundMiddleware: [ 'addHeaders' ],
                errorHandlers: [ 'handleApiError' ],
                targets: [
                    makeTarget('api/items/get', [ 'GET', 'HEAD' ], [ 'getItem' ]),
                    makeTarget('api/items/delete', [ 'DELETE' ], [ 'checkOwner', 'deleteItem' ]),
                ],
            },
            {
                name: 'catch-all',
                pattern: '*',
                inboundMiddleware: [],
                outboundMiddleware: [],
                errorHandlers: [],
                targets: [ makeTarget('catch-all/serve', [ 'GET' ], [ 'servePage' ]) ],
            },
        ],
    },
    {
        name: 'admin.example.com',
        hostname: null,
        pattern: ':tenant.example.com',
        routes: [],
    },
]);


describe('formatRoutes()', ({ it }) => {

    it('names each host and writes one padded line per target, in order', () => {
        assertEqual([
            'app  (hostname *)',
            '  GET,HEAD  /api/items/:id  api/items/get     requireUser -> (anonymous) -> getItem',
            '  DELETE    /api/items/:id  api/items/delete  requireUser -> (anonymous) -> checkOwner -> deleteItem',
            '  GET       *               catch-all/serve   servePage',
            '',
            'admin.example.com  (pattern :tenant.example.com)',
            '  (no routes)',
        ].join('\n'), formatRoutes(VIRTUAL_HOSTS).join('\n'));
    });

    it('writes one line per target', () => {
        const lines = formatRoutes(VIRTUAL_HOSTS);
        const targetCount = VIRTUAL_HOSTS.flatMap((host) => host.routes).flatMap((route) => route.targets).length;

        assertEqual(targetCount, lines.filter((line) => /^ {2}[A-Z]/.test(line)).length);
    });

    it('leaves no trailing space on a target with nothing to run', () => {
        const lines = formatRoutes([ {
            name: 'app',
            hostname: 'example.com',
            pattern: null,
            routes: [ {
                name: 'empty',
                pattern: '/empty',
                inboundMiddleware: [],
                targets: [ makeTarget('empty/get', [ 'GET' ], []) ],
            } ],
        } ]);

        assertEqual('app  (hostname example.com)\n  GET  /empty  empty/get', lines.join('\n'));
    });

    it('returns no line for no host, and does not throw for a value that is not an Array', () => {
        assertEqual(0, formatRoutes([]).length);
        assertEqual(0, formatRoutes(null).length);
    });
});
