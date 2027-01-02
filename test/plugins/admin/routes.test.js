import { describe, MockTracker } from 'kixx-test';
import {
    assert,
    assertEqual,
    assertFalsy,
    assertMatches,
} from 'kixx-assert';

import { flattenRoutes } from '../../../kixx/http-router/virtual-host.js';
import { createAdminInvite } from '../../../plugins/admin/lib/transaction-scripts/admin-invites/create-admin-invite.js';
import { revokeAdminInvite } from '../../../plugins/admin/lib/transaction-scripts/admin-invites/revoke-admin-invite.js';
import AdminAPIClient from '../../../devkit/lib/admin/admin-api-client.js';
import { breakCollection, expireInvite } from './helpers/admin-context.js';
import { readAdminManifest } from './helpers/admin-manifest.js';
import {
    LOGIN_PATH,
    LOGOUT_PATH,
    PANEL_PATH,
    SIGNUP_PATH,
    SITE_ORIGIN,
    describeLogged,
    loadAdminRoutes,
    readHiddenField,
    useAdminSite,
} from './helpers/admin-site.js';


const BOOTSTRAP_TOKEN = 'the-bootstrap-token-of-this-test';
const WITH_BOOTSTRAP = { env: { ADMIN_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN } };

const EMAIL = 'first@example.com';
const PASSWORD = 'a-password-of-this-test';
const WRONG_PASSWORD = 'a-wrong-password-of-this-test';

const INVITE_PATH = '/admin-api/v1/users/invite';
const JSON_API_CONTENT_TYPE = 'application/vnd.api+json';

const SESSION_COOKIE = 'kixx_admin_session';
const CSRF_COOKIE = 'kixx_csrf_session';


function signUp(browser, token, { email = EMAIL, password = PASSWORD } = {}) {
    return browser.submit(
        `${ SIGNUP_PATH }?invite=${ token }`,
        { invite_token: token, email_address: email, password },
        { to: SIGNUP_PATH },
    );
}

function signIn(browser, { email = EMAIL, password = PASSWORD } = {}) {
    return browser.submit(LOGIN_PATH, { email_address: email, password });
}

function createInvite(context) {
    return createAdminInvite(context, { createdBy: 'an-admin-id', roleId: 'developer' });
}

// Creates the account with the bootstrap token, and signs it out.
async function createFirstAdmin(site) {
    const browser = site.openBrowser({ ip: '198.51.100.1' });
    const { status } = await signUp(browser, BOOTSTRAP_TOKEN);
    assertEqual(303, status);

    return browser.cookies.get(SESSION_COOKIE);
}

function postInvite(site, { token, type = 'AdminUser', attributes, contentType = JSON_API_CONTENT_TYPE }) {
    const headers = { 'content-type': contentType };

    if (token) {
        headers.authorization = `Bearer ${ token }`;
    }

    return site.send(INVITE_PATH, {
        method: 'POST',
        headers,
        body: JSON.stringify({ data: { type, attributes: attributes ?? { emailAddress: EMAIL, password: PASSWORD } } }),
    });
}


describe('admin routes', ({ describe: group }) => {

    group('the route table', ({ it }) => {
        it('gives each target the name a redirect or a form looks up', async () => {
            const names = flattenRoutes(await loadAdminRoutes()).flatMap((route) => {
                return route.targets.map((target) => `${ target.methods.join() } ${ route.pattern } ${ route.name }/${ target.name }`);
            });

            assertEqual([
                'GET,HEAD /login/admin/new{.:suffix} admin-login-form/render-form',
                'POST /login/admin/new{.:suffix} admin-login-form/post-form',
                'GET,HEAD /users/admin/new{.:suffix} new-admin-user-form/render-form',
                'POST /users/admin/new{.:suffix} new-admin-user-form/post-form',
                'POST /logout/admin admin-logout/logout',
                'POST /admin-api/v1/users/invite{/} admin-api-users/accept-invite/post',
            ].join('\n'), names.join('\n'));
        });

        it('never mounts the Admin API\'s whole prefix, which other plugins share', async () => {
            const mounts = readAdminManifest().routes.map(({ mount }) => mount);
            const patterns = (await loadAdminRoutes()).map(({ pattern }) => pattern);

            for (const value of [ ...mounts, ...patterns ]) {
                assertFalsy(/^\/admin-api(\/v1)?\/?(\{\/\}|\*)?$/.test(value), value);
            }
        });
    });

    group('sign-up, sign-in, and sign-out', ({ it }) => {
        it('takes the first administrator from the bootstrap token to signed out', async () => {
            await useAdminSite(async (site) => {
                const browser = site.openBrowser();

                const signedUp = await signUp(browser, BOOTSTRAP_TOKEN, { email: ' First@Example.com ' });
                assertEqual(303, signedUp.status);
                assertEqual(PANEL_PATH, signedUp.location);
                assertEqual(false, browser.cookies.has(CSRF_COOKIE));

                const user = await site.context.getCollection('AdminUser').getByEmailAddress(site.context, EMAIL);
                assertEqual('root-admin', user.get('roles').join());

                const firstSession = browser.cookies.get(SESSION_COOKIE);
                const signupCookie = signedUp.headers.getSetCookie().find((cookie) => cookie.startsWith(SESSION_COOKIE));
                assertMatches(/^[0-9a-f]{64}$/, firstSession);
                assertMatches(/; HttpOnly/i, signupCookie);
                assertMatches(/; Secure/i, signupCookie);

                // Signed in, the login page offers a sign-out instead of a form.
                const loginPage = await browser.get(LOGIN_PATH);
                assert(loginPage.html.includes('Already logged in'));
                assert(loginPage.html.includes(EMAIL));

                const signedOut = await browser.post(LOGOUT_PATH, {
                    csrf_token: readHiddenField(loginPage.html, 'csrf_token'),
                });
                assertEqual(303, signedOut.status);
                assertEqual(LOGIN_PATH, signedOut.location);
                assertEqual(0, browser.cookies.size);

                // The stored session is gone, not only the browser's cookie.
                browser.cookies.set(SESSION_COOKIE, firstSession);
                const replayed = await browser.get(LOGIN_PATH);
                assertFalsy(replayed.html.includes('Already logged in'));
                browser.cookies.clear();

                const signedIn = await signIn(browser);
                assertEqual(303, signedIn.status);
                assertEqual(PANEL_PATH, signedIn.location);
                assertMatches(/^[0-9a-f]{64}$/, browser.cookies.get(SESSION_COOKIE));
                assert(browser.cookies.get(SESSION_COOKIE) !== firstSession);

                const panel = await browser.get(signedIn.location);
                assertEqual(200, panel.status);
                assertMatches('<title>Admin Panel | Admin</title>', panel.html);
                assertEqual(0, site.errors.length);
            }, WITH_BOOTSTRAP);
        });

        it('creates a user and a session from a valid invite (ADM-6)', async () => {
            await useAdminSite(async (site) => {
                const { token } = await createInvite(site.context);
                const browser = site.openBrowser();
                const response = await signUp(browser, token);

                assertEqual(303, response.status);
                assertEqual(PANEL_PATH, response.location);

                const user = await site.context.getCollection('AdminUser').getByEmailAddress(site.context, EMAIL);
                const session = await site.context.getCollection('UserSession').get(
                    site.context,
                    browser.cookies.get(SESSION_COOKIE),
                );
                assertEqual('developer', user.get('roles').join());
                assertEqual(user.id, session.get('userId'));
            });
        });

        it('shows the invalid invite page for a spent, expired, or revoked invite (ADM-6)', async () => {
            const spoil = {
                async spent(site, { token }) {
                    await signUp(site.openBrowser({ ip: '198.51.100.9' }), token, { email: 'other@example.com' });
                },
                expired: (site, { invite }) => expireInvite(site.context, invite.id),
                revoked: (site, { invite }) => revokeAdminInvite(site.context, invite.id),
            };

            for (const [ name, spoilInvite ] of Object.entries(spoil)) {
                // eslint-disable-next-line no-await-in-loop
                await useAdminSite(async (site) => {
                    const created = await createInvite(site.context);
                    const browser = site.openBrowser();

                    // The form was open before the invite stopped working.
                    const page = await browser.get(`${ SIGNUP_PATH }?invite=${ created.token }`);
                    assertEqual(created.token, readHiddenField(page.html, 'invite_token'), name);

                    await spoilInvite(site, created);

                    const posted = await browser.post(SIGNUP_PATH, {
                        csrf_token: readHiddenField(page.html, 'csrf_token'),
                        invite_token: created.token,
                        email_address: EMAIL,
                        password: PASSWORD,
                    });
                    const reopened = await browser.get(`${ SIGNUP_PATH }?invite=${ created.token }`);

                    for (const response of [ posted, reopened ]) {
                        assertEqual(200, response.status, name);
                        assert(response.html.includes('Invalid invite'), name);
                        assertEqual(null, readHiddenField(response.html, 'invite_token'), name);
                    }

                    assertEqual(false, browser.cookies.has(SESSION_COOKIE), name);
                    assertEqual(null, await site.context.getCollection('AdminUser').getByEmailAddress(site.context, EMAIL));
                });
            }
        });

        it('shows the form again with the fault and the invite, and without the password', async () => {
            await useAdminSite(async (site) => {
                const { token } = await createInvite(site.context);
                const response = await signUp(site.openBrowser(), token, { email: 'not-an-email' });

                assertEqual(422, response.status);
                assert(response.html.includes('Email address must be valid'));
                assertEqual(token, readHiddenField(response.html, 'invite_token'));
                assertFalsy(response.html.includes(PASSWORD));
            });
        });

        it('returns to the invite after a sign-out', async () => {
            await useAdminSite(async (site) => {
                const browser = site.openBrowser();
                await signUp(browser, BOOTSTRAP_TOKEN);

                const { token } = await createInvite(site.context);
                const inviteUrl = `${ SIGNUP_PATH }?invite=${ token }`;
                const page = await browser.get(inviteUrl);

                const response = await browser.post(LOGOUT_PATH, {
                    csrf_token: readHiddenField(page.html, 'csrf_token'),
                    return_to: readHiddenField(page.html, 'return_to'),
                });

                assertEqual(303, response.status);
                assertEqual(inviteUrl, response.location);
            }, WITH_BOOTSTRAP);
        });

        it('sends a new user to sign in when the session can\'t be created', async () => {
            await useAdminSite(async (site) => {
                const { token } = await createInvite(site.context);
                breakCollection(site.context, 'UserSession', 'createForUser');

                const browser = site.openBrowser();
                const response = await signUp(browser, token);

                assertEqual(303, response.status);
                assertEqual(`${ LOGIN_PATH }?notice=session_create_failed`, response.location);

                const page = await browser.get(response.location);
                assert(page.html.includes('Account created'));
            });
        });

        it('treats a malformed session cookie as no session', async () => {
            await useAdminSite(async (site) => {
                const browser = site.openBrowser();

                for (const value of [ 'x', '..', 'A'.repeat(64), 'a'.repeat(600) ]) {
                    browser.cookies.set(SESSION_COOKIE, value);

                    // eslint-disable-next-line no-await-in-loop
                    const { status, html } = await browser.get(LOGIN_PATH);

                    assertEqual(200, status);
                    assert(readHiddenField(html, 'csrf_token'));
                }

                assertEqual(0, site.errors.length);
            });
        });

        it('answers input the stores could refuse without an unexpected error', async () => {
            await useAdminSite(async (site) => {
                const emails = [ 'a\u0000b@example.com', 'a\u0007b@example.com', `${ 'a'.repeat(2000) }@example.com`, '\ud800@example.com' ];

                for (const email of emails) {
                    for (const ip of [ '203.0.113.7', '9'.repeat(600), '203.0.113.7\tx' ]) {
                        // eslint-disable-next-line no-await-in-loop
                        const response = await signIn(site.openBrowser({ ip }), { email });
                        assertEqual(200, response.status);
                    }
                }

                const browser = site.openBrowser({ ip: '198.51.100.9' });
                const control = await browser.submit(
                    LOGIN_PATH,
                    { invite_token: '\u0000..', email_address: EMAIL, password: PASSWORD },
                    { to: SIGNUP_PATH },
                );
                assertEqual(200, control.status);
                assert(control.html.includes('Invalid invite'));
                assertEqual(0, site.errors.length);
            });
        });
    });

    group('rejected sign-ins', ({ after, it }) => {
        const tracker = new MockTracker();

        function passSeconds(seconds) {
            const now = Date.now() + (seconds * 1000);
            tracker.reset();
            tracker.method(Date, 'now', () => now);
        }

        after(() => tracker.reset());

        it('shows the form again with a fresh token, and the same message for an unknown address', async () => {
            await useAdminSite(async (site) => {
                await createFirstAdmin(site);

                for (const email of [ EMAIL, 'nobody@example.com' ]) {
                    const browser = site.openBrowser();

                    // eslint-disable-next-line no-await-in-loop
                    const page = await browser.get(LOGIN_PATH);
                    const token = readHiddenField(page.html, 'csrf_token');

                    // A token changes with the time it expires, in seconds.
                    passSeconds(2);

                    // eslint-disable-next-line no-await-in-loop
                    const response = await browser.post(LOGIN_PATH, {
                        csrf_token: token,
                        email_address: email,
                        password: WRONG_PASSWORD,
                    });

                    assertEqual(200, response.status);
                    assert(response.html.includes('Invalid email or password.'));
                    assertEqual(false, browser.cookies.has(SESSION_COOKIE));

                    const freshToken = readHiddenField(response.html, 'csrf_token');
                    assert(freshToken && freshToken !== token);

                    // eslint-disable-next-line no-await-in-loop
                    const again = await browser.post(LOGIN_PATH, {
                        csrf_token: freshToken,
                        email_address: email,
                        password: WRONG_PASSWORD,
                    });
                    assertEqual(200, again.status);
                }

                tracker.reset();
            }, WITH_BOOTSTRAP);
        });

        it('answers two at once as it answers one', async () => {
            await useAdminSite(async (site) => {
                await createFirstAdmin(site);

                const browsers = [ site.openBrowser(), site.openBrowser() ];
                const tokens = [];

                for (const browser of browsers) {
                    tokens.push(readHiddenField((await browser.get(LOGIN_PATH)).html, 'csrf_token'));
                }

                // From one address, so the store refuses one of the counts.
                const answers = await Promise.all(browsers.map((browser, index) => {
                    return browser.post(LOGIN_PATH, {
                        csrf_token: tokens[index],
                        email_address: EMAIL,
                        password: WRONG_PASSWORD,
                    });
                }));

                assertEqual(answers[0].status, answers[1].status);

                for (const { status, html } of answers) {
                    assert(status < 500, `got a ${ status }`);
                    assertMatches('Invalid email or password', html);
                }

                assertMatches('rate limit failure not counted', describeLogged(site.entries));
                assertEqual(0, site.errors.filter(({ expected }) => !expected).length);
            }, WITH_BOOTSTRAP);
        });

        it('locks an address out after the configured failures, and no other', async () => {
            const rateLimits = { login: { maxFailures: 3, windowSeconds: 900, cooldownSeconds: 120 } };

            await useAdminSite(async (site) => {
                await createFirstAdmin(site);

                const browser = site.openBrowser();

                // Each failure names another account, so only the address adds up.
                for (const email of [ 'a@example.com', 'b@example.com' ]) {
                    // eslint-disable-next-line no-await-in-loop
                    const response = await signIn(browser, { email, password: WRONG_PASSWORD });
                    assertFalsy(response.html.includes('Too many attempts'));
                }

                const last = await signIn(browser, { email: 'c@example.com', password: WRONG_PASSWORD });
                assertEqual(200, last.status);
                assert(last.html.includes('Too many attempts. Please try again in 2 minutes.'));
                assertFalsy(last.html.includes('Invalid email or password.'));

                // Locked out with the right password too.
                const locked = await signIn(browser);
                assert(locked.html.includes('Too many attempts'));
                assertEqual(false, browser.cookies.has(SESSION_COOKIE));

                const elsewhere = await signIn(site.openBrowser({ ip: '198.51.100.20' }));
                assertEqual(303, elsewhere.status);
            }, { ...WITH_BOOTSTRAP, rateLimits });
        });
    });

    group('a submission without a valid CSRF token', ({ it }) => {
        it('is a 403 on the sign-in and sign-up forms, and changes nothing', async () => {
            await useAdminSite(async (site) => {
                await createFirstAdmin(site);

                const { token } = await createInvite(site.context);
                const forms = {
                    [LOGIN_PATH]: { email_address: EMAIL, password: PASSWORD },
                    [SIGNUP_PATH]: { invite_token: token, email_address: 'new@example.com', password: PASSWORD },
                };

                for (const [ path, fields ] of Object.entries(forms)) {
                    for (const csrf of [ {}, { csrf_token: 'forged' } ]) {
                        const browser = site.openBrowser();
                        // eslint-disable-next-line no-await-in-loop
                        await browser.get(path);
                        // eslint-disable-next-line no-await-in-loop
                        const response = await browser.post(path, { ...fields, ...csrf });

                        assertEqual(403, response.status, path);
                        assertEqual(null, response.location, path);
                        assert(response.html.includes('Access denied'), path);
                        assert(response.html.includes('Back to login'), path);
                        assertEqual(false, browser.cookies.has(SESSION_COOKIE), path);
                    }
                }

                // The invite still works.
                assertEqual(303, (await signUp(site.openBrowser(), token, { email: 'new@example.com' })).status);
            }, WITH_BOOTSTRAP);
        });

        it('doesn\'t sign out, and goes to a page with a fresh sign-out form', async () => {
            await useAdminSite(async (site) => {
                const browser = site.openBrowser();
                await signUp(browser, BOOTSTRAP_TOKEN);
                const session = browser.cookies.get(SESSION_COOKIE);

                for (const fields of [ {}, { csrf_token: 'forged' } ]) {
                    // eslint-disable-next-line no-await-in-loop
                    const response = await browser.post(LOGOUT_PATH, { ...fields, return_to: '/elsewhere' });

                    assertEqual(303, response.status);
                    assertEqual(LOGIN_PATH, response.location);
                    assertEqual(session, browser.cookies.get(SESSION_COOKIE));
                }

                assert((await browser.get(LOGIN_PATH)).html.includes('Already logged in'));
            }, WITH_BOOTSTRAP);
        });
    });

    group('errors', ({ it }) => {
        it('renders them in the login template, and as JSON:API for a .json path', async () => {
            await useAdminSite(async (site) => {
                const page = await site.openBrowser().get(LOGOUT_PATH);
                assertEqual(405, page.status);
                assertEqual('POST', page.headers.get('allow'));
                assertEqual(null, page.location);
                assert(page.html.includes('Method not allowed : Admin'));

                const json = await site.openBrowser().post(`${ LOGIN_PATH }.json`, {});
                assertEqual(403, json.status);
                assertEqual('InvalidCsrfTokenError', JSON.parse(json.html).errors[0].code);
            });
        });
    });

    group(`POST ${ INVITE_PATH }`, ({ it }) => {
        it('creates the account, and no session', async () => {
            await useAdminSite(async (site) => {
                const { token } = await createInvite(site.context);
                const response = await postInvite(site, { token });
                const { data } = await response.json();
                const user = await site.context.getCollection('AdminUser').getByEmailAddress(site.context, EMAIL);

                assertEqual(201, response.status);
                assertMatches(JSON_API_CONTENT_TYPE, response.headers.get('content-type'));
                assertEqual(0, response.headers.getSetCookie().length);
                assertEqual('AdminUser', data.type);
                assertEqual(user.id, data.id);
                assertEqual('emailAddress,userCreationDate', Object.keys(data.attributes).join());
                assertEqual(EMAIL, data.attributes.emailAddress);
                assertEqual('developer', user.get('roles').join());
            });
        });

        it('refuses a request with no bearer, a bad invite, or another media type', async () => {
            await useAdminSite(async (site) => {
                const { token } = await createInvite(site.context);

                const noBearer = await postInvite(site, {});
                assertEqual(401, noBearer.status);
                assertEqual('UNAUTHENTICATED_ERROR', (await noBearer.json()).errors[0].code);

                const badInvite = await postInvite(site, { token: 'not-an-invite' });
                assertEqual(403, badInvite.status);
                assertEqual('InvalidInvite', (await badInvite.json()).errors[0].code);

                const wrongType = await postInvite(site, { token, contentType: 'application/json' });
                assertEqual(415, wrongType.status);

                const wrongResource = await postInvite(site, { token, type: 'User' });
                assertEqual(409, wrongResource.status);

                for (const attributes of [ {}, { emailAddress: 42, password: [] } ]) {
                    // eslint-disable-next-line no-await-in-loop
                    const response = await postInvite(site, { token, attributes });
                    assertEqual(422, response.status);
                }

                // None of them spent the invite. It works once.
                assertEqual(201, (await postInvite(site, { token })).status);

                const spent = await postInvite(site, { token, attributes: { emailAddress: 'b@example.com', password: PASSWORD } });
                assertEqual(403, spent.status);
                assertEqual('InvalidInvite', (await spent.json()).errors[0].code);
            });
        });

        it('keeps the invite when the email address is taken', async () => {
            await useAdminSite(async (site) => {
                await createFirstAdmin(site);
                const { token } = await createInvite(site.context);

                const taken = await postInvite(site, { token });
                assertEqual(409, taken.status);
                assertEqual('NewUserConflictError', (await taken.json()).errors[0].code);

                const other = await postInvite(site, { token, attributes: { emailAddress: 'b@example.com', password: PASSWORD } });
                assertEqual(201, other.status);
            }, WITH_BOOTSTRAP);
        });

        it('takes the request the devkit\'s client builds, as it is', async () => {
            await useAdminSite(async (site) => {
                const client = new AdminAPIClient({ origin: SITE_ORIGIN, fetch: site.send });
                const account = await client.acceptInvite(BOOTSTRAP_TOKEN, { emailAddress: EMAIL, password: PASSWORD });
                const user = await site.context.getCollection('AdminUser').getByEmailAddress(site.context, EMAIL);

                assertEqual(user.id, account.adminUserId);
                assertEqual(EMAIL, account.emailAddress);

                let error = null;
                try {
                    await client.acceptInvite(BOOTSTRAP_TOKEN, { emailAddress: 'b@example.com', password: PASSWORD });
                } catch (cause) {
                    error = cause;
                }
                assertEqual('InvalidInviteError', error?.name);
            }, WITH_BOOTSTRAP);
        });
    });

    group('secrets', ({ it }) => {

        // Every flow, the failures included. Resolves each secret it used.
        async function runEveryFlow(site) {
            const sessions = [];
            const browser = site.openBrowser();

            await signUp(browser, BOOTSTRAP_TOKEN, { email: 'not-an-email' });
            await signUp(browser, BOOTSTRAP_TOKEN);
            sessions.push(browser.cookies.get(SESSION_COOKIE));

            const { token: pageInvite } = await createInvite(site.context);
            const { token: apiInvite } = await createInvite(site.context);
            const { token: lostInvite } = await createInvite(site.context);

            const signupUrl = `${ SIGNUP_PATH }?invite=${ pageInvite }`;
            assertEqual(200, (await browser.get(signupUrl, { headers: { 'kixx-boosted': 'true' } })).status);
            assertEqual(404, (await browser.get(signupUrl, { headers: { 'kixx-partial': 'no-such-partial' } })).status);
            assertEqual(400, (await browser.get(signupUrl, { headers: { 'kixx-partial': '' } })).status);

            const page = await browser.get(signupUrl);
            await browser.post(LOGOUT_PATH, {});
            await browser.post(LOGOUT_PATH, {
                csrf_token: readHiddenField(page.html, 'csrf_token'),
                return_to: readHiddenField(page.html, 'return_to'),
            });

            // An address that is taken, then a good one, then a spent invite.
            await signUp(browser, pageInvite);
            await signUp(browser, pageInvite, { email: 'second@example.com' });
            sessions.push(browser.cookies.get(SESSION_COOKIE));
            await signUp(site.openBrowser(), pageInvite);

            const other = site.openBrowser();
            await signIn(other, { password: WRONG_PASSWORD });
            await signIn(other, { email: 'nobody@example.com' });
            await other.post(LOGIN_PATH, { email_address: EMAIL, password: PASSWORD });
            await signIn(other);
            sessions.push(other.cookies.get(SESSION_COOKIE));
            await other.get(`${ LOGIN_PATH }.json`);

            await postInvite(site, { token: apiInvite });
            await postInvite(site, { token: apiInvite, attributes: { emailAddress: 'third@example.com', password: 'short-pass' } });
            await postInvite(site, { token: apiInvite, attributes: { emailAddress: 'third@example.com', password: PASSWORD } });
            await postInvite(site, { token: apiInvite });

            // Failures of the stores, which are logged with their causes.
            breakCollection(site.context, 'UserSession', 'createForUser');
            await signUp(site.openBrowser(), lostInvite, { email: 'fourth@example.com' });
            await signIn(site.openBrowser());

            breakCollection(site.context, 'UserSession', 'get');
            await other.get(LOGIN_PATH);

            breakCollection(site.context, 'UserSession', 'delete');
            const form = await site.openBrowser().get(LOGIN_PATH);
            assert(readHiddenField(form.html, 'csrf_token'));

            assertEqual(3, new Set(sessions).size);
            for (const session of sessions) {
                assertMatches(/^[0-9a-f]{64}$/, session);
            }

            return {
                sessions,
                emails: [ EMAIL, 'nobody@example.com', 'second@example.com', 'third@example.com', 'fourth@example.com' ],
                passwords: [ PASSWORD, WRONG_PASSWORD, 'short-pass' ],
                invites: [ BOOTSTRAP_TOKEN, pageInvite, apiInvite, lostInvite ],
            };
        }

        // The stores of both platforms, since each has log lines of its own.
        for (const useNodeStores of [ false, true ]) {
            it(`are in no log line or error at any level, over the ${ useNodeStores ? 'Node.js' : 'Cloudflare' } stores`, async () => {
                await useAdminSite(async (site) => {
                    const { sessions, emails, passwords, invites } = await runEveryFlow(site);
                    const logged = describeLogged([ site.entries, site.errors ]);

                    // The layers it covers: both stores, the page renderer, and
                    // the plugin.
                    for (const text of [ 'trace kv-store-get', 'trace document-store-engine-create', 'trace document-store-engine-query', 'skip base template render for page', 'get-page-assets', 'failed to create session after signup' ]) {
                        assert(logged.includes(text), text);
                    }
                    assert(site.errors.some((error) => !error.expected));

                    for (const secret of [ ...sessions, ...emails, ...passwords, ...invites, 'a-secret-for-tests' ]) {
                        assertFalsy(logged.includes(secret), `logged at index ${ logged.indexOf(secret) }`);
                    }
                }, { ...WITH_BOOTSTRAP, useNodeStores });
            });
        }

        it('are in no response body, but for the invite its own sign-up form carries', async () => {
            await useAdminSite(async (site) => {
                const { sessions, passwords, invites } = await runEveryFlow(site);
                const carried = new RegExp(
                    `name="invite_token" value="(${ invites.join('|') })"|value="${ SIGNUP_PATH }\\?invite&#x3D;[^"]+"|value="${ SIGNUP_PATH }\\?invite=[^"]+"`,
                    'g',
                );

                assert(site.bodies.length > 20);
                assert(site.bodies.some((body) => body.match(carried)));

                for (const body of site.bodies) {
                    const rest = body.replaceAll(carried, '');

                    for (const secret of [ ...sessions, ...passwords, ...invites ]) {
                        assertFalsy(rest.includes(secret), rest.slice(0, 200));
                    }
                }
            }, WITH_BOOTSTRAP);
        });
    });
});
