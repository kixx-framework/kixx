import { describe } from 'kixx-test';
import { assert, assertEqual } from 'kixx-assert';
import {
    getAdminUserLoginForm,
    getNewAdminUserForm,
    postAdminLogout,
    postAdminUserLoginForm,
    postNewAdminUserForm,
} from '../../../../../plugins/admin/lib/request-handlers/admin-users.js';


const VALID_EMAIL = 'admin@example.com';
const VALID_PASSWORD = 'a sufficiently long password';
const VALID_INVITE = 'valid-invite';

// Only an id in this form reaches the store.
const SESSION_ID = 'a1'.repeat(32);


describe('Admin users request handlers', ({ it }) => {
    it('offers authenticated signup a logout that returns to the invite', async () => {
        const response = makeResponse();
        const context = makeContext({ adminSession: makeAdminSession() });
        const request = makeRequest(null, {
            adminSessionId: SESSION_ID,
            url: 'https://example.com/users/admin/new?invite=abc',
        });

        await getNewAdminUserForm(context, request, response);

        assertEqual('signedInAs,adminPanelLink,logoutForm', Object.keys(response.props).join(','));
        assertEqual(VALID_EMAIL, response.props.signedInAs.emailAddress);
        assertEqual('/admin', response.props.adminPanelLink);
        assertEqual('/logout', response.props.logoutForm.url);
        assertEqual('new-csrf-token', response.props.logoutForm.csrf.token);
        assertEqual('return_to', response.props.logoutForm.returnTo.fieldName);
        assertEqual('/users/admin/new?invite=abc', response.props.logoutForm.returnTo.value);
        assertEqual(0, context.calls.rateLimit);
    });

    it('offers authenticated signup POST a logout without reading the body', async () => {
        const response = makeResponse();
        const context = makeContext({ adminSession: makeAdminSession() });
        const request = makeRequest(makeValidSignupFields(), { adminSessionId: SESSION_ID });

        await postNewAdminUserForm(context, request, response, () => {});

        assertEqual(VALID_EMAIL, response.props.signedInAs.emailAddress);
        assertEqual(undefined, response.props.logoutForm.returnTo);
        assertEqual(0, request.calls.formData);
        assertEqual(0, context.calls.rateLimit);
        assertEqual(0, context.calls.createAdminUser);
    });

    it('offers an authenticated login GET the admin panel or an account switch', async () => {
        const response = makeResponse();
        const context = makeContext({ adminSession: makeAdminSession() });
        const request = makeRequest(null, { adminSessionId: SESSION_ID });

        await getAdminUserLoginForm(context, request, response);

        assertEqual(null, response.redirect);
        assertEqual(undefined, response.props.form);
        assertEqual(VALID_EMAIL, response.props.signedInAs.emailAddress);
        assertEqual('/admin', response.props.adminPanelLink);
        assertEqual('/logout', response.props.logoutForm.url);
        assertEqual('csrf_token', response.props.logoutForm.csrf.fieldName);
        assertEqual('new-csrf-token', response.props.logoutForm.csrf.token);
        assertEqual(undefined, response.props.logoutForm.returnTo);
        assertEqual(0, response.calls.adminSessionCookie);
    });

    it('renders the login GET without a session cookie', async () => {
        const response = makeResponse();
        const context = makeContext();
        const request = makeRequest();

        await getAdminUserLoginForm(context, request, response, () => {});

        assert(response.props.form, 'expected the login form');
        assertEqual(1, context.calls.getService);
        assertEqual(0, response.calls.adminSessionCookie);
    });

    it('renders the login GET without clearing an invalid session cookie', async () => {
        const response = makeResponse();
        const context = makeContext();
        const request = makeRequest(null, { adminSessionId: SESSION_ID });

        await getAdminUserLoginForm(context, request, response, () => {});

        assert(response.props.form, 'expected the login form');
        assertEqual(0, response.calls.adminSessionCookie);
    });

    it('propagates an unexpected login GET session error', async () => {
        const unexpected = new Error('session storage unavailable');
        const response = makeResponse();
        const context = makeContext({ adminSessionError: unexpected });
        const request = makeRequest(null, { adminSessionId: SESSION_ID });

        const caught = await catchAsyncError(() => {
            return getAdminUserLoginForm(context, request, response, () => {});
        });

        assert(caught, 'expected login GET to reject');
        assertEqual('AssertionError', caught.name);
        assertEqual(unexpected, caught.cause);
        assertEqual(0, context.calls.getService);
    });

    it('redirects an authenticated login POST before processing it', async () => {
        const response = makeResponse();
        const context = makeContext({ adminSession: makeAdminSession() });
        const request = makeRequest(null, { adminSessionId: SESSION_ID });
        let skipCallCount = 0;

        await postAdminUserLoginForm(context, request, response, () => {
            skipCallCount += 1;
        });

        assertEqual(1, skipCallCount);
        assertEqual(303, response.redirect.status);
        assertEqual('/admin', response.redirect.location);
        assertEqual(0, request.calls.formData);
        assertEqual(0, context.calls.getService);
        assertEqual(0, context.calls.rateLimit);
        assertEqual(0, context.calls.getAdminUserByEmailAddress);
        assertEqual(0, response.calls.cookie);
        assertEqual(0, response.calls.adminSessionCookie);
    });

    it('processes login POST without clearing an invalid session cookie', async () => {
        const response = makeResponse();
        const context = makeContext();
        const request = makeRequest({
            email_address: 'not-an-email',
            password: VALID_PASSWORD,
        }, { adminSessionId: SESSION_ID });

        await postAdminUserLoginForm(context, request, response, () => {});

        assertEqual(422, response.status);
        assertEqual(1, request.calls.formData);
        assertEqual(0, response.calls.adminSessionCookie);
    });

    it('propagates an unexpected login POST session error before reading the body', async () => {
        const unexpected = new Error('session storage unavailable');
        const response = makeResponse();
        const context = makeContext({ adminSessionError: unexpected });
        const request = makeRequest(null, { adminSessionId: SESSION_ID });

        const caught = await catchAsyncError(() => {
            return postAdminUserLoginForm(context, request, response, () => {});
        });

        assert(caught, 'expected login POST to reject');
        assertEqual('AssertionError', caught.name);
        assertEqual(unexpected, caught.cause);
        assertEqual(0, request.calls.formData);
        assertEqual(0, response.calls.adminSessionCookie);
    });

    it('responds with 422 for an invalid signup form', async () => {
        const response = makeResponse();
        const context = makeContext();
        const request = makeRequest({
            email_address: 'not-an-email',
            password: VALID_PASSWORD,
            invite_token: VALID_INVITE,
        });

        await postNewAdminUserForm(context, request, response, () => {});

        assertEqual(422, response.status);
    });

    it('responds with 409 when the signup email already exists', async () => {
        const response = makeResponse();
        const context = makeContext({ existingAdminUser: {} });
        const request = makeRequest(makeValidSignupFields());

        await postNewAdminUserForm(context, request, response, () => {});

        assertEqual(409, response.status);
    });

    it('responds with 409 when an email race spends the invite', async () => {
        const response = makeResponse();
        const conflict = new Error('email claimed concurrently');
        conflict.name = 'DocumentUniqueIndexViolationError';
        const context = makeContext({ createAdminUserError: conflict });
        const request = makeRequest(makeValidSignupFields());

        await postNewAdminUserForm(context, request, response, () => {});

        assertEqual(409, response.status);
    });

    it('responds with 422 for an invalid login form', async () => {
        const response = makeResponse();
        const context = makeContext();
        const request = makeRequest({
            email_address: 'not-an-email',
            password: VALID_PASSWORD,
        });

        await postAdminUserLoginForm(context, request, response, () => {});

        assertEqual(422, response.status);
    });

    it('keeps invalid login credentials at 200', async () => {
        const response = makeResponse();
        const context = makeContext();
        const request = makeRequest({
            email_address: VALID_EMAIL,
            password: VALID_PASSWORD,
        });

        await postAdminUserLoginForm(context, request, response, () => {});

        assertEqual(200, response.status);
        assertEqual('Invalid email or password.', response.props.formError);
    });

    it('keeps throttled login attempts at 200', async () => {
        const response = makeResponse();
        const context = makeContext({ loginThrottled: true });
        const request = makeRequest({
            email_address: VALID_EMAIL,
            password: VALID_PASSWORD,
        });

        await postAdminUserLoginForm(context, request, response, () => {});

        assertEqual(200, response.status);
        assertEqual(true, response.props.throttled);
    });

    it('propagates unexpected signup errors', async () => {
        const unexpected = new Error('unexpected write failure');
        const response = makeResponse();
        const context = makeContext({ createAdminUserError: unexpected });
        const request = makeRequest(makeValidSignupFields());

        const caught = await catchAsyncError(() => {
            return postNewAdminUserForm(context, request, response, () => {});
        });

        assert(caught, 'expected signup to reject');
        assertEqual('AssertionError', caught.name);
        assertEqual(unexpected, caught.cause);
    });

    it('does not create an admin user when signup CSRF validation fails', async () => {
        const response = makeResponse();
        const context = makeContext({ csrfValid: false });
        const request = makeRequest(makeValidSignupFields());

        const caught = await catchAsyncError(() => {
            return postNewAdminUserForm(context, request, response, () => {});
        });

        assert(caught, 'expected signup to reject');
        assertEqual('InvalidCsrfTokenError', caught.code);
        assertEqual(0, context.calls.createAdminUser);
        assertEqual(0, context.calls.getAdminUserByEmailAddress);
    });

    it('does not authenticate credentials when login CSRF validation fails', async () => {
        const response = makeResponse();
        const context = makeContext({ csrfValid: false });
        const request = makeRequest({
            email_address: VALID_EMAIL,
            password: VALID_PASSWORD,
        });

        const caught = await catchAsyncError(() => {
            return postAdminUserLoginForm(context, request, response, () => {});
        });

        assert(caught, 'expected login to reject');
        assertEqual('InvalidCsrfTokenError', caught.code);
        assertEqual(0, context.calls.getAdminUserByEmailAddress);
    });

    it('logs out by deleting the session and clearing its cookies', async () => {
        const response = makeResponse();
        const context = makeContext({ adminSession: makeAdminSession() });
        const request = makeRequest({}, { adminSessionId: SESSION_ID });

        await postAdminLogout(context, request, response);

        assertEqual(SESSION_ID, context.calls.deletedSessionIds.join(','));
        assertEqual('kixx_admin_session,kixx_csrf_session', response.cookies.join(','));
        assertEqual(303, response.redirect.status);
        assertEqual('/form', response.redirect.location);
    });

    it('redirects logout to a same-origin return path', async () => {
        const response = makeResponse();
        const context = makeContext({ adminSession: makeAdminSession() });
        const request = makeRequest({ return_to: '/users/admin/new?invite=abc' }, { adminSessionId: SESSION_ID });

        await postAdminLogout(context, request, response);

        assertEqual(SESSION_ID, context.calls.deletedSessionIds.join(','));
        assertEqual(303, response.redirect.status);
        assertEqual('/users/admin/new?invite=abc', response.redirect.location);
    });

    it('keeps a return path whose slashes name this site', async () => {
        for (const [ returnTo, location ] of [
            [ '/a//b?next=//evil.example', '/a//b?next=//evil.example' ],
            [ '/%2F/evil.example', '/%2F/evil.example' ],
        ]) {
            const response = makeResponse();
            const context = makeContext({ adminSession: makeAdminSession() });
            const request = makeRequest({ return_to: returnTo }, { adminSessionId: SESSION_ID });

            // eslint-disable-next-line no-await-in-loop
            await postAdminLogout(context, request, response);

            assertEqual(location, response.redirect.location);
        }
    });

    it('ignores a logout return path that leaves the site', async () => {
        for (const returnTo of [
            '//evil.example',
            '/\\evil.example',
            'https://evil.example',
            'relative',
            // Each of these resolves to "//evil.example" on this site.
            '/.//evil.example',
            '/..//evil.example',
            '/a/..//evil.example',
            '/./\\evil.example',
            '/%2e//evil.example',
            '/%2E%2e//evil.example',
            '/.\t//evil.example',
            '/.//evil.example/../evil.example',
        ]) {
            const response = makeResponse();
            const context = makeContext({ adminSession: makeAdminSession() });
            const request = makeRequest({ return_to: returnTo }, { adminSessionId: SESSION_ID });

            await postAdminLogout(context, request, response);

            assertEqual('/form', response.redirect.location, returnTo);
        }
    });

    it('logs out without a session cookie by redirecting to login', async () => {
        const response = makeResponse();
        const context = makeContext();
        const request = makeRequest({});

        await postAdminLogout(context, request, response);

        assertEqual(0, context.calls.deletedSessionIds.length);
        assertEqual(0, response.calls.adminSessionCookie);
        assertEqual(303, response.redirect.status);
        assertEqual('/form', response.redirect.location);
    });

    it('does not log out when logout CSRF validation fails', async () => {
        const response = makeResponse();
        const context = makeContext({ adminSession: makeAdminSession(), csrfValid: false });
        const request = makeRequest({}, { adminSessionId: SESSION_ID });

        await postAdminLogout(context, request, response);

        assertEqual(0, context.calls.deletedSessionIds.length);
        assertEqual(0, response.calls.cookie);
        assertEqual(303, response.redirect.status);
        assertEqual('/form', response.redirect.location);
    });

    it('propagates an unexpected logout storage error without clearing cookies', async () => {
        const unexpected = new Error('session storage unavailable');
        const response = makeResponse();
        const context = makeContext({ deleteSessionError: unexpected });
        const request = makeRequest({}, { adminSessionId: SESSION_ID });

        const caught = await catchAsyncError(() => postAdminLogout(context, request, response));

        assert(caught, 'expected logout to reject');
        assertEqual('AssertionError', caught.name);
        assertEqual(unexpected, caught.cause);
        assertEqual(0, response.calls.cookie);
    });
});


function makeValidSignupFields() {
    return {
        email_address: VALID_EMAIL,
        password: VALID_PASSWORD,
        invite_token: VALID_INVITE,
    };
}

function makeAdminSession() {
    return {
        isExpired: () => false,
        get: (name) => name === 'userId' ? 'admin-user-id' : null,
    };
}

function makeRequest(fields, options) {
    const { adminSessionId = null, url = 'https://example.com/' } = options ?? {};
    const formData = new FormData();
    for (const [ name, value ] of Object.entries(fields ?? {})) {
        formData.set(name, value);
    }
    formData.set('csrf_token', 'valid-csrf-token');

    return {
        calls: { formData: 0 },
        ip: '192.0.2.1',
        queryParams: {},
        url: new URL(url),
        async formData() {
            this.calls.formData += 1;
            return formData;
        },
        getCookie(name) {
            if (name === 'kixx_admin_session') {
                return adminSessionId;
            }
            return name === 'kixx_csrf_session' ? 'csrf-session' : null;
        },
    };
}

function makeResponse() {
    return {
        calls: {
            adminSessionCookie: 0,
            cookie: 0,
        },
        cookies: [],
        status: 200,
        props: {},
        redirect: null,
        updateProps(props) {
            Object.assign(this.props, props);
            return this;
        },
        respondWithRedirect(status, location) {
            this.redirect = { status, location };
            return this;
        },
        setCookie(name) {
            this.calls.cookie += 1;
            this.cookies.push(name);
            if (name === 'kixx_admin_session') {
                this.calls.adminSessionCookie += 1;
            }
        },
    };
}

function makeContext(options) {
    const {
        adminSession = null,
        adminSessionError = null,
        createAdminUserError = null,
        csrfValid = true,
        deleteSessionError = null,
        existingAdminUser = null,
        loginThrottled = false,
    } = options ?? {};
    const calls = {
        createAdminUser: 0,
        deletedSessionIds: [],
        getAdminUserByEmailAddress: 0,
        getService: 0,
        rateLimit: 0,
    };

    const inviteRecord = {
        getStatus: () => 'pending',
        get: (name) => name === 'roles' ? [ 'Admin' ] : null,
    };
    const rateLimitState = {
        throttled: loginThrottled,
        retryAfterSeconds: loginThrottled ? 60 : 0,
    };

    const collections = {
        AdminInvite: {
            getByTokenHash: async () => inviteRecord,
            markConsumed: async () => {},
        },
        AdminUser: {
            get: async () => ({
                toAuthenticatedUser: () => ({ id: 'admin-user-id', emailAddress: VALID_EMAIL }),
            }),
            async getByEmailAddress() {
                calls.getAdminUserByEmailAddress += 1;
                return existingAdminUser;
            },
            async createNewAdminUser() {
                calls.createAdminUser += 1;
                if (createAdminUserError) {
                    throw createAdminUserError;
                }
                return {
                    toAuthenticatedUser: () => ({ id: 'admin-user-id' }),
                };
            },
        },
        RateLimit: {
            async getState() {
                calls.rateLimit += 1;
                return rateLimitState;
            },
            recordFailure: async () => rateLimitState,
        },
        UserSession: {
            async get() {
                if (adminSessionError) {
                    throw adminSessionError;
                }
                return adminSession;
            },
            async delete(_context, id) {
                if (deleteSessionError) {
                    throw deleteSessionError;
                }
                calls.deletedSessionIds.push(id);
                return true;
            },
        },
    };

    return {
        calls,
        requestId: 'request-id',
        config: {
            env: {
                ADMIN: {
                    passwordHashing: { iterations: 1 },
                    rateLimits: { login: {}, signup: {}, invite: {} },
                },
            },
        },
        logger: { warn() {} },
        getCollection: (name) => collections[name],
        getEnvString: () => null,
        getService() {
            calls.getService += 1;
            return {
                sign: async () => 'new-csrf-token',
                verify: async () => csrfValid,
            };
        },
        getHttpTarget(name) {
            const pathnames = {
                'admin-panel/admin-directory/render-admin-directory': '/admin',
                'admin-logout/logout': '/logout',
            };
            const pathname = pathnames[name] ?? '/form';
            return { compilePathname: () => ({ pathname }) };
        },
    };
}

async function catchAsyncError(fn) {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    return null;
}
