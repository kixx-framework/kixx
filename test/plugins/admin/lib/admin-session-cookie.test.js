import { describe } from 'kixx-test';
import { assertEqual, assertMatches } from 'kixx-assert';

import ServerResponse from '../../../../kixx/http-router/server-response.js';
import {
    ADMIN_SESSION_COOKIE_NAME,
    clearAdminSessionCookie,
    setAdminSessionCookie,
} from '../../../../plugins/admin/lib/admin-session-cookie.js';


const SESSION_ID = 'ab'.repeat(32);

function createRequest(protocol, cookie = null) {
    return {
        url: new URL(`${ protocol }//www.example.com/login/admin/new`),
        getCookie: (name) => (name === ADMIN_SESSION_COOKIE_NAME ? cookie : null),
    };
}

// The attributes of the one cookie a response sets, by lowercase name.
function readCookie(response) {
    const cookies = response.headers.getSetCookie();
    assertEqual(1, cookies.length);

    const [ pair, ...attributes ] = cookies[0].split('; ');
    const result = { pair };

    for (const attribute of attributes) {
        const [ name, value = true ] = attribute.split('=');
        result[name.toLowerCase()] = value;
    }

    return result;
}


describe('admin session cookie', ({ it }) => {

    it('holds the session id for the life of the session, out of reach of scripts', () => {
        const response = new ServerResponse();
        setAdminSessionCookie(createRequest('https:'), response, SESSION_ID);

        const cookie = readCookie(response);

        assertEqual(`kixx_admin_session=${ SESSION_ID }`, cookie.pair);
        assertEqual('/', cookie.path);
        assertEqual(String(60 * 60 * 24 * 3), cookie['max-age']);
        assertEqual(true, cookie.httponly);
        assertEqual(true, cookie.secure);
        assertMatches(/^lax$/i, cookie.samesite);
    });

    it('is Secure only over HTTPS, so a local sign-in works', () => {
        for (const write of [
            (request, response) => setAdminSessionCookie(request, response, SESSION_ID),
            clearAdminSessionCookie,
        ]) {
            for (const [ protocol, secure ] of [ [ 'https:', true ], [ 'http:', undefined ] ]) {
                const response = new ServerResponse();
                write(createRequest(protocol, SESSION_ID), response);
                assertEqual(secure, readCookie(response).secure);
            }
        }
    });

    it('expires the browser\'s copy', () => {
        const response = new ServerResponse();
        clearAdminSessionCookie(createRequest('https:', SESSION_ID), response);

        const cookie = readCookie(response);

        assertEqual('kixx_admin_session=', cookie.pair);
        assertEqual('/', cookie.path);
        assertEqual('0', cookie['max-age']);
    });

    it('sets nothing when the request carries no session cookie', () => {
        for (const value of [ null, '' ]) {
            const response = new ServerResponse();
            clearAdminSessionCookie(createRequest('https:', value), response);
            assertEqual(0, response.headers.getSetCookie().length);
        }
    });
});
