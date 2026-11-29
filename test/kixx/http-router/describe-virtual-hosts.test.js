import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';

import { describeVirtualHosts } from '../../../kixx/http-router/describe-virtual-hosts.js';
import HttpRouter from '../../../kixx/http-router/http-router.js';
import VirtualHost from '../../../kixx/http-router/virtual-host.js';
import * as tooling from '../../../kixx/tooling/mod.js';


function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

// Builds specifications whose functions record every call, so a test can
// prove that describing a route table runs none of them.
function makeSpecifications() {
    const calls = [];

    function record(name) {
        return { [name]: () => calls.push(name) }[name];
    }

    const authenticate = record('authenticate');
    const parseBody = record('parseBody');
    const addHeaders = record('addHeaders');
    const logResponse = record('logResponse');
    const handleApiError = record('handleApiError');
    const handleUserError = record('handleUserError');
    const listUsers = record('listUsers');
    const createUser = record('createUser');
    const handleCreateError = record('handleCreateError');
    const servePage = record('servePage');
    const serveTenant = record('serveTenant');

    const virtualHosts = [
        {
            name: 'main',
            hostname: 'www.example.com',
            routes: [
                {
                    name: 'home',
                    pattern: '/',
                    targets: [
                        { name: 'view', methods: [ 'GET', 'HEAD' ], requestHandlers: [ servePage ] },
                    ],
                },
                {
                    name: 'api',
                    pattern: '/api',
                    inboundMiddleware: [ authenticate ],
                    outboundMiddleware: [ logResponse ],
                    errorHandlers: [ handleApiError ],
                    routes: [
                        {
                            name: 'users',
                            pattern: '/users/:id',
                            inboundMiddleware: [ parseBody ],
                            outboundMiddleware: [ addHeaders ],
                            errorHandlers: [ handleUserError ],
                            targets: [
                                {
                                    name: 'list',
                                    methods: [ 'GET' ],
                                    tags: [ 'read' ],
                                    requestHandlers: [ listUsers ],
                                },
                                {
                                    name: 'create',
                                    methods: [ 'POST' ],
                                    tags: [ 'write', 'admin' ],
                                    requestHandlers: [ parseBody, createUser ],
                                    errorHandlers: [ handleCreateError ],
                                },
                            ],
                        },
                        {
                            pattern: '*',
                            targets: [
                                { name: 'any', methods: '*', requestHandlers: [ () => {} ] },
                            ],
                        },
                    ],
                },
                {
                    name: 'mounted',
                    pattern: '*',
                    routes: [
                        {
                            pattern: '/docs/:page',
                            targets: [
                                { name: 'view', methods: [ 'GET' ], requestHandlers: [ servePage ] },
                            ],
                        },
                    ],
                },
            ],
        },
        {
            pattern: ':tenant.example.com',
            routes: [
                {
                    pattern: '*',
                    targets: [
                        { name: 'serve', methods: [ 'GET' ], requestHandlers: [ serveTenant ] },
                    ],
                },
            ],
        },
    ];

    return { virtualHosts, calls };
}

// A copy of a specification tree in which each function is replaced by a
// marker object, so two snapshots compare by value and by function identity.
function snapshot(value, functions) {
    if (typeof value === 'function') {
        if (!functions.includes(value)) {
            functions.push(value);
        }
        return `function#${ functions.indexOf(value) }`;
    }
    if (Array.isArray(value)) {
        return value.map((item) => snapshot(item, functions));
    }
    if (value && typeof value === 'object') {
        const copy = {};
        for (const key of Object.keys(value)) {
            copy[key] = snapshot(value[key], functions);
        }
        return copy;
    }
    return value;
}


describe('describeVirtualHosts', ({ it }) => {

    it('describes a host with a flat route', () => {
        const { virtualHosts } = makeSpecifications();

        const [ host ] = describeVirtualHosts(virtualHosts);

        assertEqual('main', host.name);
        assertEqual('www.example.com', host.hostname);
        assertEqual(null, host.pattern);

        assertEqual(JSON.stringify({
            name: 'home',
            pattern: '/',
            inboundMiddleware: [],
            outboundMiddleware: [],
            errorHandlers: [],
            targets: [
                {
                    name: 'view',
                    qualifiedName: 'home/view',
                    methods: [ 'GET', 'HEAD' ],
                    tags: [],
                    requestHandlers: [ 'servePage' ],
                    errorHandlers: [],
                },
            ],
        }), JSON.stringify(host.routes[0]));
    });

    it('keeps hosts and routes in the order of the specification', () => {
        const { virtualHosts } = makeSpecifications();

        const hosts = describeVirtualHosts(virtualHosts);

        assertEqual('main,:tenant.example.com', hosts.map((host) => host.name).join(','));
        assertEqual(
            'home,api/users,api/*,mounted/docs/:page',
            hosts[0].routes.map((route) => route.name).join(','),
        );
    });

    it('merges a nested route as the router merges it', () => {
        const { virtualHosts } = makeSpecifications();

        const [ host ] = describeVirtualHosts(virtualHosts);
        const users = host.routes[1];

        assertEqual('api/users', users.name);
        assertEqual('/api/users/:id', users.pattern);

        // Inbound runs parent first; outbound and error handlers child first.
        assertEqual('authenticate,parseBody', users.inboundMiddleware.join(','));
        assertEqual('addHeaders,logResponse', users.outboundMiddleware.join(','));
        assertEqual('handleUserError,handleApiError', users.errorHandlers.join(','));

        assertEqual(2, users.targets.length);

        assertEqual('list', users.targets[0].name);
        assertEqual('api/users/list', users.targets[0].qualifiedName);
        assertEqual('read', users.targets[0].tags.join(','));
        assertEqual('listUsers', users.targets[0].requestHandlers.join(','));
        assertEqual(0, users.targets[0].errorHandlers.length);

        assertEqual('create', users.targets[1].name);
        assertEqual('POST', users.targets[1].methods.join(','));
        assertEqual('write,admin', users.targets[1].tags.join(','));
        assertEqual('parseBody,createUser', users.targets[1].requestHandlers.join(','));
        assertEqual('handleCreateError', users.targets[1].errorHandlers.join(','));
    });

    it('extends the parent pattern for a "*" child', () => {
        const { virtualHosts } = makeSpecifications();

        const [ host ] = describeVirtualHosts(virtualHosts);
        const wildcard = host.routes[2];

        assertEqual('api/*', wildcard.name);
        assertEqual('/api{/*path}', wildcard.pattern);
    });

    it('keeps the child pattern under a "*" parent', () => {
        const { virtualHosts } = makeSpecifications();

        const [ host ] = describeVirtualHosts(virtualHosts);
        const mounted = host.routes[3];

        assertEqual('mounted/docs/:page', mounted.name);
        assertEqual('/docs/:page', mounted.pattern);
    });

    it('expands methods "*" to every HTTP method', () => {
        const { virtualHosts } = makeSpecifications();

        const [ host ] = describeVirtualHosts(virtualHosts);
        const [ target ] = host.routes[2].targets;

        assertEqual('GET,HEAD,POST,PUT,PATCH,DELETE', target.methods.join(','));
    });

    it('reports a function with no name as "(anonymous)"', () => {
        const { virtualHosts } = makeSpecifications();

        const [ host ] = describeVirtualHosts(virtualHosts);
        const [ target ] = host.routes[2].targets;

        assertEqual('(anonymous)', target.requestHandlers.join(','));
    });

    it('describes a pattern host, named for its pattern', () => {
        const { virtualHosts } = makeSpecifications();

        const host = describeVirtualHosts(virtualHosts)[1];

        assertEqual(':tenant.example.com', host.name);
        assertEqual(null, host.hostname);
        assertEqual(':tenant.example.com', host.pattern);
        assertEqual('*', host.routes[0].name);
        assertEqual('*', host.routes[0].pattern);
        assertEqual('*/serve', host.routes[0].targets[0].qualifiedName);
    });

    it('names a host for its hostname when it has no name', () => {
        const { virtualHosts } = makeSpecifications();
        delete virtualHosts[0].name;

        const [ host ] = describeVirtualHosts(virtualHosts);

        assertEqual('www.example.com', host.name);
        assertEqual('www.example.com', host.hostname);
    });

    it('names the same routes, patterns, and targets as VirtualHost.fromSpecification()', () => {
        const { virtualHosts } = makeSpecifications();

        const descriptions = describeVirtualHosts(virtualHosts);

        assertEqual(virtualHosts.length, descriptions.length);

        for (let i = 0; i < virtualHosts.length; i += 1) {
            const vhost = VirtualHost.fromSpecification(virtualHosts[i]);
            const description = descriptions[i];

            assertEqual(vhost.name, description.name);
            assertEqual(vhost.routes.length, description.routes.length);

            for (let j = 0; j < vhost.routes.length; j += 1) {
                const route = vhost.routes[j];
                const routeDescription = description.routes[j];

                assertEqual(route.name, routeDescription.name);
                assertEqual(route.pattern, routeDescription.pattern);
                assertEqual(route.targets.length, routeDescription.targets.length);

                for (let k = 0; k < route.targets.length; k += 1) {
                    const target = route.targets[k];
                    const targetDescription = routeDescription.targets[k];

                    assertEqual(target.name, targetDescription.qualifiedName);
                    assertEqual(target.allowedMethods.join(','), targetDescription.methods.join(','));
                    assertEqual(target.tags.join(','), targetDescription.tags.join(','));
                }
            }
        }
    });

    it('returns plain data which survives JSON.stringify() unchanged', () => {
        const { virtualHosts } = makeSpecifications();

        const result = describeVirtualHosts(virtualHosts);
        const copy = JSON.parse(JSON.stringify(result));
        const functions = [];

        // snapshot() walks every own key, so a value JSON drops (undefined,
        // a function) would make the two differ.
        assertEqual(JSON.stringify(snapshot(copy, functions)), JSON.stringify(snapshot(result, functions)));
        assertEqual(0, functions.length);
        assert(JSON.stringify(result).includes('"qualifiedName":"api/users/create"'));
    });

    it('returns lists the caller can change without changing core', () => {
        const { virtualHosts } = makeSpecifications();

        const [ host ] = describeVirtualHosts(virtualHosts);
        host.routes[2].targets[0].methods.push('TRACE');

        const [ again ] = describeVirtualHosts(virtualHosts);

        assertEqual('GET,HEAD,POST,PUT,PATCH,DELETE', again.routes[2].targets[0].methods.join(','));
    });

    it('calls no handler and changes no specification', () => {
        const { virtualHosts, calls } = makeSpecifications();
        const functions = [];
        const before = JSON.stringify(snapshot(virtualHosts, functions));

        describeVirtualHosts(virtualHosts);

        assertEqual(0, calls.length);
        assertEqual(before, JSON.stringify(snapshot(virtualHosts, functions)));
    });

    it('throws ValidationError for no virtual hosts, as the router refuses them', () => {
        const caught = catchError(() => describeVirtualHosts([]));

        assertEqual('ValidationError', caught.name);
        assertEqual('virtual hosts must not be empty', caught.message);
        assert(catchError(() => new HttpRouter([])), 'expected the router to refuse no virtual hosts');
    });

    it('throws ValidationError for a route pattern the router cannot compile', () => {
        const { virtualHosts } = makeSpecifications();
        virtualHosts[0].routes[0].pattern = '/files/*';

        const caught = catchError(() => describeVirtualHosts(virtualHosts));

        assertEqual('ValidationError', caught.name);
        assert(caught.message.startsWith('route "home" pattern "/files/*" is invalid: '), caught.message);
        assert(caught.cause, 'expected the compile error as the cause');
        assert(catchError(() => new HttpRouter(virtualHosts)), 'expected the router to refuse the pattern');
    });

    it('throws ValidationError for a flattened route pattern the router cannot compile', () => {
        const { virtualHosts } = makeSpecifications();
        virtualHosts[0].routes[1].pattern = '/api/:';

        const caught = catchError(() => describeVirtualHosts(virtualHosts));

        assertEqual('ValidationError', caught.name);
        assert(caught.message.startsWith('route "api/users" pattern "/api/:/users/:id" is invalid: '), caught.message);
    });

    it('throws ValidationError for a host pattern the router cannot compile', () => {
        const caught = catchError(() => describeVirtualHosts([
            {
                pattern: '*.example.com',
                routes: [{ pattern: '/', targets: [{ name: 'view', methods: [ 'GET' ], requestHandlers: [ () => null ] }] }],
            },
        ]));

        assertEqual('ValidationError', caught.name);
        assert(caught.message.startsWith('virtual host "*.example.com" pattern "*.example.com" is invalid: '), caught.message);
    });

    it('throws ValidationError for a value which is not an Array', () => {
        for (const value of [ undefined, null, {}, 'hosts', () => [] ]) {
            const caught = catchError(() => describeVirtualHosts(value));

            assert(caught, 'expected an error to be thrown');
            assertEqual('ValidationError', caught.name);
        }
    });

    it('throws ValidationError for a host with neither hostname nor pattern', () => {
        const { virtualHosts } = makeSpecifications();
        delete virtualHosts[0].hostname;

        const caught = catchError(() => describeVirtualHosts(virtualHosts));

        assertEqual('ValidationError', caught.name);
        assertEqual('vhost.pattern or vhost.hostname must be provided', caught.message);
    });

    it('throws ValidationError for a host with both hostname and pattern', () => {
        const { virtualHosts } = makeSpecifications();
        virtualHosts[0].pattern = ':sub.example.com';

        const caught = catchError(() => describeVirtualHosts(virtualHosts));

        assertEqual('ValidationError', caught.name);
        assertEqual('vhost.pattern and vhost.hostname cannot be defined together', caught.message);
    });

    it('throws ValidationError for a host which is not an object', () => {
        const caught = catchError(() => describeVirtualHosts([ null ]));

        assertEqual('ValidationError', caught.name);
    });

    it('throws ValidationError for a host with no routes', () => {
        const { virtualHosts } = makeSpecifications();
        virtualHosts[0].routes = [];

        const caught = catchError(() => describeVirtualHosts(virtualHosts));

        assertEqual('ValidationError', caught.name);
        assertEqual('vhost.routes must not be empty', caught.message);
    });

    it('throws the router\'s ValidationError for an invalid route', () => {
        const { virtualHosts } = makeSpecifications();
        delete virtualHosts[0].routes[1].routes[0].pattern;

        const caught = catchError(() => describeVirtualHosts(virtualHosts));
        const expected = catchError(() => VirtualHost.fromSpecification(virtualHosts[0]));

        assertEqual('ValidationError', caught.name);
        assertEqual(expected.message, caught.message);
    });

    it('throws the router\'s ValidationError for an invalid target', () => {
        const { virtualHosts } = makeSpecifications();
        virtualHosts[0].routes[0].targets[0].methods = [ 'FETCH' ];

        const caught = catchError(() => describeVirtualHosts(virtualHosts));
        const expected = catchError(() => VirtualHost.fromSpecification(virtualHosts[0]));

        assertEqual('ValidationError', caught.name);
        assertEqual('home target "view" has an invalid HTTP method: FETCH', caught.message);
        assertEqual(expected.message, caught.message);
    });

    it('is exported from the tooling entry', () => {
        assertEqual(describeVirtualHosts, tooling.describeVirtualHosts);
    });
});
