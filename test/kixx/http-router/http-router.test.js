import { describe } from 'kixx-test';
import {
    assert,
    assertEqual,
    assertMatches,
} from 'kixx-assert';

import HttpRouter from '../../../kixx/http-router/http-router.js';
import ServerResponse from '../../../kixx/http-router/server-response.js';
import {
    ConflictError,
    MethodNotAllowedError,
    NotFoundError,
    OperationalError,
    ServiceUnavailableError,
    WrappedError,
} from '../../../kixx/errors/mod.js';


function makeContext(user) {
    return {
        user: user ?? null,
        routes: null,
        useRoutes(routes) {
            this.routes = routes;
            return this;
        },
    };
}

function makeRequest(overrides) {
    const opts = Object.assign({
        id: 'req-1',
        method: 'GET',
        hostname: 'www.example.com',
        pathname: '/',
    }, overrides);

    return {
        id: opts.id,
        method: opts.method,
        url: { hostname: opts.hostname, pathname: opts.pathname },
        hostnameParams: null,
        pathnameParams: null,
        setHostnameParams(params) {
            this.hostnameParams = params;
            return this;
        },
        setPathnameParams(params) {
            this.pathnameParams = params;
            return this;
        },
    };
}

function makeTargetSpec(overrides) {
    return Object.assign({
        name: 'target',
        methods: [ 'GET' ],
        requestHandlers: [ (_ctx, _req, res) => res ],
    }, overrides);
}

function makeRouter(routeSpecs) {
    const router = new HttpRouter([ { hostname: 'www.example.com', routes: routeSpecs } ]);
    // The router emits 'error' before running its cascade, and the EventEmitter
    // throws the payload when 'error' has no listener. Subscribe like the
    // platform server does so the cascade under test can run.
    router.on('error', () => {});
    return router;
}

function makeBasicRouter() {
    return makeRouter([ { pattern: '*', targets: [ makeTargetSpec() ] } ]);
}

function catchError(fn) {
    try {
        fn();
    } catch (error) {
        return error;
    }
    return null;
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}


describe('HttpRouter', ({ describe }) => {

    describe('constructor', ({ it }) => {
        it('throws an AssertionError when config is not an Array', () => {
            const caught = catchError(() => new HttpRouter('nope'));

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
        });

        it('throws an AssertionError when config is empty', () => {
            const caught = catchError(() => new HttpRouter([]));

            assert(caught, 'expected an error to be thrown');
            assertEqual('AssertionError', caught.name);
        });
    });

    describe('on', ({ it }) => {
        it('returns this for chaining', () => {
            const router = makeBasicRouter();

            assertEqual(router, router.on('error', () => {}));
        });
    });

    describe('handleRequest routing', ({ it }) => {
        it('routes a matching request to its target middleware', async () => {
            const handler = (_ctx, _req, res) => res.respondWithJSON(200, { ok: true });
            const router = makeRouter([
                { pattern: '/users/:id', targets: [ makeTargetSpec({ requestHandlers: [ handler ] }) ] },
            ]);

            const response = await router.handleRequest(makeContext(), makeRequest({ pathname: '/users/42' }), new ServerResponse());

            assertEqual(200, response.status);
            assertEqual(true, JSON.parse(response.body).ok);
        });

        it('attaches hostname and pathname params before middleware runs', async () => {
            let seen = null;
            const handler = (_ctx, req, res) => {
                seen = req.pathnameParams;
                return res;
            };
            const router = makeRouter([
                { pattern: '/users/:id', targets: [ makeTargetSpec({ requestHandlers: [ handler ] }) ] },
            ]);
            const request = makeRequest({ pathname: '/users/42' });

            await router.handleRequest(makeContext(), request, new ServerResponse());

            assertEqual('42', seen.id);
            assertEqual('42', request.pathnameParams.id);
        });

        it('injects the matched virtual host routes into the context', async () => {
            const context = makeContext();
            const router = makeRouter([
                { pattern: '/', targets: [ makeTargetSpec() ] },
            ]);

            await router.handleRequest(context, makeRequest({ pathname: '/' }), new ServerResponse());

            assert(context.routes, 'expected routes to be injected');
            assertEqual(1, context.routes.length);
        });

        it('serves a request with an unmatched hostname using the first virtual host', async () => {
            const router = new HttpRouter([
                {
                    hostname: 'first.example.com',
                    routes: [ { pattern: '*', targets: [ makeTargetSpec({ requestHandlers: [ (_ctx, _req, res) => res.respondWithJSON(200, { host: 'default' }) ] }) ] } ],
                },
                {
                    hostname: 'second.example.com',
                    routes: [ { pattern: '*', targets: [ makeTargetSpec() ] } ],
                },
            ]);

            const response = await router.handleRequest(makeContext(), makeRequest({ hostname: 'unknown.test' }), new ServerResponse());

            assertEqual('default', JSON.parse(response.body).host);
        });
    });

    describe('handleRequest error handling', ({ it }) => {
        it('returns a JSON:API 404 when no route matches', async () => {
            const router = makeRouter([
                { pattern: '/users/:id', targets: [ makeTargetSpec() ] },
            ]);

            const response = await router.handleRequest(makeContext(), makeRequest({ pathname: '/missing' }), new ServerResponse());

            assertEqual(404, response.status);
            assertEqual('application/vnd.api+json; charset=utf-8', response.headers.get('content-type'));
            assertEqual('404', JSON.parse(response.body).errors[0].status);
        });

        it('returns a JSON:API 400, and never an unexpected error, when a URL can\'t be decoded', async () => {
            const errors = [];

            const onPathname = makeRouter([ { pattern: '/users/:id', targets: [ makeTargetSpec() ] } ]);
            const onHostname = new HttpRouter([
                { pattern: ':tenant.example.com', routes: [ { pattern: '*', targets: [ makeTargetSpec() ] } ] },
            ]);

            for (const [ router, request ] of [
                [ onPathname, makeRequest({ pathname: '/users/%ff' }) ],
                // A client can send any hostname in an absolute request target
                // with a scheme of its own.
                [ onHostname, makeRequest({ hostname: '%ff.example.com' }) ],
            ]) {
                router.on('error', ({ error }) => errors.push(error));

                // eslint-disable-next-line no-await-in-loop
                const result = await router.handleRequest(makeContext(), request, new ServerResponse());

                assertEqual(400, result.status);
                assertMatches('application/vnd.api+json', result.headers.get('content-type'));
                assertEqual('no-store', result.headers.get('cache-control'));
                assertEqual('400', JSON.parse(result.body).errors[0].status);
            }

            assertEqual(2, errors.length);
            assert(errors.every(({ expected }) => expected));
        });

        it('re-throws any other error from a pattern match', async () => {
            const router = makeRouter([ { pattern: '/users/:id', targets: [ makeTargetSpec() ] } ]);

            // Not a string, so the matcher itself fails.
            const pathname = Symbol('pathname');

            const caught = await catchAsyncError(() => {
                return router.handleRequest(makeContext(), makeRequest({ pathname }), new ServerResponse());
            });

            assertEqual('TypeError', caught.name);
        });

        it('returns a JSON:API 405 with an Allow header when the method is not allowed', async () => {
            const router = makeRouter([
                { pattern: '/users', targets: [ makeTargetSpec({ methods: [ 'GET' ] }) ] },
            ]);

            const response = await router.handleRequest(makeContext(), makeRequest({ method: 'POST', pathname: '/users' }), new ServerResponse());

            assertEqual(405, response.status);
            assertEqual('application/vnd.api+json; charset=utf-8', response.headers.get('content-type'));
            assertMatches('GET', response.headers.get('allow'));
            assertEqual('405', JSON.parse(response.body).errors[0].status);
        });

        it('emits an error event carrying the request id', async () => {
            let event = null;
            const router = makeRouter([
                { pattern: '/users/:id', targets: [ makeTargetSpec() ] },
            ]);
            router.on('error', (payload) => {
                event = payload;
            });

            await router.handleRequest(makeContext(), makeRequest({ pathname: '/missing' }), new ServerResponse());

            assert(event, 'expected an error event');
            assertEqual('req-1', event.requestId);
            assertEqual('NotFoundError', event.error.name);
        });

        it('lets a target error handler resolve the error first', async () => {
            const boom = () => {
                throw new Error('boom');
            };
            const targetHandler = (_ctx, _req, res) => res.respondWithJSON(503, { by: 'target' });
            const router = makeRouter([
                {
                    pattern: '/x',
                    targets: [ makeTargetSpec({ requestHandlers: [ boom ], errorHandlers: [ targetHandler ] }) ],
                },
            ]);

            const response = await router.handleRequest(makeContext(), makeRequest({ pathname: '/x' }), new ServerResponse());

            assertEqual(503, response.status);
            assertEqual('target', JSON.parse(response.body).by);
        });

        it('falls through to a route error handler when the target declines', async () => {
            const boom = () => {
                throw new Error('boom');
            };
            const routeHandler = (_ctx, _req, res) => res.respondWithJSON(503, { by: 'route' });
            const router = makeRouter([
                {
                    pattern: '/x',
                    errorHandlers: [ routeHandler ],
                    targets: [ makeTargetSpec({ requestHandlers: [ boom ], errorHandlers: [ () => false ] }) ],
                },
            ]);

            const response = await router.handleRequest(makeContext(), makeRequest({ pathname: '/x' }), new ServerResponse());

            assertEqual('route', JSON.parse(response.body).by);
        });

        it('re-throws an unexpected error when no handler produces a response', async () => {
            const boom = () => {
                throw new Error('unexpected failure');
            };
            const router = makeRouter([
                { pattern: '/x', targets: [ makeTargetSpec({ requestHandlers: [ boom ] }) ] },
            ]);

            const caught = await catchAsyncError(() => {
                return router.handleRequest(makeContext(), makeRequest({ pathname: '/x' }), new ServerResponse());
            });

            assert(caught, 'expected an error to be thrown');
            assertMatches('unexpected failure', caught.message);
        });

        it('re-throws an unexpected error even when it carries an HTTP status code', async () => {
            const boom = () => {
                throw new WrappedError('impossible state', { httpStatusCode: 500 });
            };
            const router = makeRouter([
                { pattern: '/x', targets: [ makeTargetSpec({ requestHandlers: [ boom ] }) ] },
            ]);

            const caught = await catchAsyncError(() => {
                return router.handleRequest(makeContext(), makeRequest({ pathname: '/x' }), new ServerResponse());
            });

            assert(caught, 'expected an error to be thrown');
            assertMatches('impossible state', caught.message);
        });
    });

    describe('handleRequest cache policy', ({ it }) => {
        function makeHandlerRouter(handler) {
            return makeRouter([
                { pattern: '/x', targets: [ makeTargetSpec({ requestHandlers: [ handler ] }) ] },
            ]);
        }

        it('sets no-store when the handler declares no Cache-Control', async () => {
            const router = makeHandlerRouter((_ctx, _req, res) => res.respondWithJSON(200, {}));

            const response = await router.handleRequest(makeContext(), makeRequest({ pathname: '/x' }), new ServerResponse());

            assertEqual('no-store', response.headers.get('cache-control'));
            assertEqual(null, response.headers.get('vary'));
        });

        it('keeps a declared shared cache policy and varies on host', async () => {
            const router = makeHandlerRouter((_ctx, _req, res) => {
                return res.respondWithJSON(200, {}, { headers: { 'cache-control': 'public, max-age=60', vary: 'accept' } });
            });

            const response = await router.handleRequest(makeContext(), makeRequest({ pathname: '/x' }), new ServerResponse());

            assertEqual('public, max-age=60', response.headers.get('cache-control'));
            assertEqual('accept, host', response.headers.get('vary'));
        });

        it('does not vary a private response on host', async () => {
            const router = makeHandlerRouter((_ctx, _req, res) => {
                return res.respondWithJSON(200, {}, { headers: { 'cache-control': 'private="set-cookie", max-age=60' } });
            });

            const response = await router.handleRequest(makeContext(), makeRequest({ pathname: '/x' }), new ServerResponse());

            assertEqual(null, response.headers.get('vary'));
        });

        it('replaces a cache policy and removes the ETag declared before an error', async () => {
            const router = makeHandlerRouter((_ctx, _req, res) => {
                res.setHeader('cache-control', 'public, max-age=31536000, immutable, no-transform');
                res.setHeader('etag', '"abc"');
                throw new NotFoundError('missing');
            });

            const response = await router.handleRequest(makeContext(), makeRequest({ pathname: '/x' }), new ServerResponse());

            assertEqual(404, response.status);
            assertEqual('no-store, no-transform', response.headers.get('cache-control'));
            assertEqual(null, response.headers.get('etag'));
            assertEqual(null, response.headers.get('vary'));
        });

        it('sets no-store on an error response with no declared policy', async () => {
            const router = makeRouter([
                { pattern: '/x', targets: [ makeTargetSpec() ] },
            ]);

            const response = await router.handleRequest(makeContext(), makeRequest({ pathname: '/missing' }), new ServerResponse());

            assertEqual('no-store', response.headers.get('cache-control'));
        });

        it('makes a response for an authenticated user private and keeps other directives', async () => {
            const router = makeHandlerRouter((_ctx, _req, res) => {
                return res.respondWithJSON(200, {}, { headers: { 'cache-control': 'public, no-cache, no-transform', etag: '"abc"' } });
            });

            const response = await router.handleRequest(makeContext({ id: 'user-1' }), makeRequest({ pathname: '/x' }), new ServerResponse());

            assertEqual('private, no-store, no-transform', response.headers.get('cache-control'));
            assertEqual('"abc"', response.headers.get('etag'));
            assertEqual(null, response.headers.get('vary'));
        });

        it('makes a response that sets a cookie private for an anonymous user', async () => {
            const router = makeHandlerRouter((_ctx, _req, res) => {
                res.setCookie('session', 'abc');
                return res.respondWithJSON(200, {}, { headers: { 'cache-control': 'public, max-age=60' } });
            });

            const response = await router.handleRequest(makeContext(), makeRequest({ pathname: '/x' }), new ServerResponse());

            assertEqual('private, no-store', response.headers.get('cache-control'));
            assertEqual(null, response.headers.get('vary'));
        });

        it('keeps a public policy for an anonymous user when no cookie is set', async () => {
            const router = makeHandlerRouter((_ctx, _req, res) => {
                return res.respondWithJSON(200, {}, { headers: { 'cache-control': 'public, max-age=60' } });
            });

            const response = await router.handleRequest(makeContext(), makeRequest({ pathname: '/x' }), new ServerResponse());

            assertEqual('public, max-age=60', response.headers.get('cache-control'));
            assertEqual('host', response.headers.get('vary'));
        });

        it('makes an error response for an authenticated user private', async () => {
            const router = makeHandlerRouter(() => {
                throw new NotFoundError('missing');
            });

            const response = await router.handleRequest(makeContext({ id: 'user-1' }), makeRequest({ pathname: '/x' }), new ServerResponse());

            assertEqual('private, no-store', response.headers.get('cache-control'));
        });
    });

    describe('handleError', ({ it }) => {
        it('returns false for a non-HTTP, non-expected error', () => {
            const router = makeBasicRouter();

            assertEqual(false, router.handleError({}, {}, new ServerResponse(), new Error('boom')));
        });

        it('returns false for an unexpected error with an HTTP status code', () => {
            const router = makeBasicRouter();
            const wrapped = new WrappedError('impossible state', { httpStatusCode: 500 });
            const conflict = new ConflictError('impossible conflict', { expected: false });

            assertEqual(false, router.handleError({}, {}, new ServerResponse(), wrapped));
            assertEqual(false, router.handleError({}, {}, new ServerResponse(), conflict));
        });

        it('produces a 500 JSON:API response for an expected error without a status code', () => {
            const router = makeBasicRouter();

            const response = router.handleError({}, {}, new ServerResponse(), new OperationalError('store down'));

            assertEqual(500, response.status);
        });

        it('produces a JSON:API response for an expected HTTP error', () => {
            const router = makeBasicRouter();

            const response = router.handleError({}, {}, new ServerResponse(), new NotFoundError('missing'));

            assertEqual(404, response.status);
            assertEqual('application/vnd.api+json; charset=utf-8', response.headers.get('content-type'));
            assertEqual('404', JSON.parse(response.body).errors[0].status);
        });

        it('sets the Allow header for a 405 error with allowedMethods', () => {
            const router = makeBasicRouter();
            const error = new MethodNotAllowedError('nope', { allowedMethods: [ 'GET', 'POST' ] });

            const response = router.handleError({}, {}, new ServerResponse(), error);

            assertEqual(405, response.status);
            assertEqual('GET, POST', response.headers.get('allow'));
        });

        it('sets the Retry-After header for an error with retryAfterSeconds', () => {
            const router = makeBasicRouter();
            const error = new ServiceUnavailableError('busy', { retryAfterSeconds: 5 });

            const response = router.handleError({}, {}, new ServerResponse(), error);

            assertEqual(503, response.status);
            assertEqual('5', response.headers.get('retry-after'));
            assertEqual('application/vnd.api+json; charset=utf-8', response.headers.get('content-type'));
            assertEqual('503', JSON.parse(response.body).errors[0].status);
        });

        it('omits the Retry-After header when the error has no retry hint', () => {
            const router = makeBasicRouter();

            const response = router.handleError({}, {}, new ServerResponse(), new ServiceUnavailableError('busy'));

            assertEqual(503, response.status);
            assertEqual(null, response.headers.get('retry-after'));
        });

        it('returns false for an unexpected error that carries retryAfterSeconds', () => {
            const router = makeBasicRouter();
            const error = new ServiceUnavailableError('busy', { expected: false, retryAfterSeconds: 5 });

            assertEqual(false, router.handleError({}, {}, new ServerResponse(), error));
        });
    });

    describe('mapErrorToJsonError', ({ it }) => {
        it('maps an HTTP error to its public fields', () => {
            const json = HttpRouter.mapErrorToJsonError(new NotFoundError('missing'));

            assertEqual('404', json.status);
            assertEqual('NOT_FOUND_ERROR', json.code);
            assertEqual('NotFoundError', json.title);
            assertEqual('missing', json.detail);
        });

        it('hides internal details for a non-HTTP error', () => {
            const json = HttpRouter.mapErrorToJsonError(new Error('secret internals'));

            assertEqual('500', json.status);
            assertEqual('INTERNAL_SERVER_ERROR', json.code);
            assertEqual('InternalServerError', json.title);
            assertEqual('Internal server error', json.detail);
        });
    });
});
