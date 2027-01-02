import { describe } from 'kixx-test';
import { assertEqual } from 'kixx-assert';

import { ForbiddenError, UnauthenticatedError } from '../../../../../kixx/errors/mod.js';
import ServerResponse from '../../../../../kixx/http-router/server-response.js';
import adminAuthErrorHandler from '../../../../../plugins/admin/lib/error-handlers/admin-auth-error-handler.js';


function createContext() {
    const renders = [];
    const service = {
        async renderPage(_context, options) {
            renders.push(options);
            return { type: 'hypertext', hypertext: '<main>Error</main>' };
        },
    };

    return { renders, getService: () => service };
}

function createRequest(pathname) {
    return { id: 'request-1', headers: new Headers(), url: new URL(pathname, 'https://www.example.com') };
}


describe('adminAuthErrorHandler()', ({ it }) => {

    it('renders the error page in the login template, and never redirects', async () => {
        for (const error of [ new ForbiddenError('no'), new UnauthenticatedError('who?') ]) {
            const context = createContext();
            const response = new ServerResponse();

            // eslint-disable-next-line no-await-in-loop
            const returned = await adminAuthErrorHandler(context, createRequest('/login/admin/new'), response, error);

            assertEqual(response, returned);
            assertEqual(error.httpStatusCode, response.status);
            assertEqual(null, response.headers.get('location'));

            const [ options ] = context.renders;
            assertEqual('/login/admin/errors', options.pathname);
            assertEqual('admin-login.html', options.baseTemplateId);
            assertEqual(false, options.usePageCache);
            assertEqual(error.message, options.props.error.message);
        }
    });

    it('never shows an unexpected error\'s message', async () => {
        const context = createContext();
        const response = new ServerResponse();

        await adminAuthErrorHandler(context, createRequest('/login/admin/new'), response, new Error('a detail'));

        assertEqual(500, response.status);
        assertEqual(false, JSON.stringify(context.renders[0].props).includes('a detail'));
    });

    it('leaves a JSON request to the router', async () => {
        const context = createContext();

        const returned = await adminAuthErrorHandler(
            context,
            createRequest('/login/admin/new.json'),
            new ServerResponse(),
            new ForbiddenError('no'),
        );

        assertEqual(false, returned);
        assertEqual(0, context.renders.length);
    });
});
