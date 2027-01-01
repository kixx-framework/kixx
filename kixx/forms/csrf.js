import { ForbiddenError } from '../errors/mod.js';
import { isNonEmptyString } from '../assertions/mod.js';
import { generateSecretToken } from '../utils/crypto.js';


export const CSRF_COOKIE_NAME = 'kixx_csrf_session';
export const CSRF_FIELD_NAME = 'csrf_token';
export const CSRF_HEADER_NAME = 'x-kixx-csrf-token';
export const CSRF_TOKEN_TTL_SECONDS = 60 * 30;

// The `code` validateCsrfFormData() reports an expired or mismatched token with.
// Handlers that can recover — by re-rendering their page with a fresh token, or
// by redirecting with a notice — match on this to separate a stale form from a
// real access-control failure. Left uncaught it reaches the route's error handler
// as a 403, which usually replaces the whole page.
export const INVALID_CSRF_TOKEN_CODE = 'InvalidCsrfTokenError';


/**
 * Reports whether the request arrived over HTTPS, which decides the `Secure`
 * attribute on every cookie this application sets.
 *
 * Browsers silently drop a `Secure` cookie over plain HTTP, so setting it
 * unconditionally would break local development on http://localhost: the login
 * would appear to succeed while no session cookie is ever stored. Deriving the
 * flag from the request protocol keeps deployed environments secure without that
 * failure mode. Every cookie writer must use this single decision, so a session
 * cookie and its paired CSRF cookie can never disagree about being sent.
 * @param {import('../http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @returns {boolean} True when the request URL protocol is `https:`.
 */
export function isSecureRequest(request) {
    return request.url.protocol === 'https:';
}

/**
 * A form render context carrying the hidden CSRF field the template must emit.
 * Without the `csrf` property the rendered form cannot be submitted, because
 * validateCsrfFormData() rejects a submission with no token.
 *
 * @typedef {import('./base-form.js').FormRenderContext & {csrf: {fieldName: string, token: string}}} CsrfFormRenderContext
 */

/**
 * Builds a form render context with a fresh synchronizer CSRF token.
 *
 * The token is a stateless HMAC envelope binding the browser's `sid` cookie
 * value and an expiration, verified without any storage lookup. The token is
 * new on every render, but the `sid` is not: the cookie is browser-wide, so
 * replacing it would silently invalidate the forms every other open tab is
 * holding. See `mintCsrfToken()`.
 *
 * @param {import('../context/request-context.js').default} context - Current request context.
 * @param {import('../http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @param {import('../http-router/server-response.js').default} response - Response being built.
 * @param {import('./base-form.js').default} form - Form instance to render.
 * @param {import('../errors/lib/validation-error.js').default|string|null} [error] - Optional validation or domain error.
 * @returns {Promise<CsrfFormRenderContext>} Form context including `csrf.fieldName` and `csrf.token`.
 */
export async function getCsrfFormContext(context, request, response, form, error) {
    const formContext = form.getFormContext(context, error);
    const csrf = await getCsrfToken(context, request, response);

    return Object.assign({}, formContext, { csrf });
}

/**
 * Mints a CSRF token without building a full form render context.
 *
 * Use this on a page that renders several state-specific action forms — for
 * example per-row publish/unpublish buttons whose action URLs are compiled by
 * hand with `HttpTarget#compilePathname()` rather than through one `BaseForm`
 * subclass. Every such form can share the one token this returns, the same
 * way a page with a primary form reuses `form.csrf` for its other forms.
 *
 * @param {import('../context/request-context.js').default} context - Current request context.
 * @param {import('../http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @param {import('../http-router/server-response.js').default} response - Response being built.
 * @returns {Promise<{fieldName: string, token: string}>} CSRF field name and token.
 */
export async function getCsrfToken(context, request, response) {
    const { sid, token } = await mintCsrfToken(context, request);

    // Refresh the cookie on every render with the full TTL so it always
    // outlives a token minted in this same response; the sid itself is not a
    // credential; without the signing secret it cannot be turned into a token.
    response.setCookie(CSRF_COOKIE_NAME, sid, {
        path: '/',
        maxAge: CSRF_TOKEN_TTL_SECONDS,
        secure: isSecureRequest(request),
        httpOnly: true,
        sameSite: 'Lax',
    });

    return {
        fieldName: CSRF_FIELD_NAME,
        token,
    };
}

/**
 * Re-renders a page whose submission was rejected, with a fresh CSRF token.
 *
 * Rejecting a submission does not end the interaction: an expired form and a
 * failed field validation are both mistakes the user can correct, so the page
 * comes back with its data intact rather than being replaced by an error page.
 *
 * @param {import('../context/request-context.js').default} context - Current request context.
 * @param {import('../http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @param {import('../http-router/server-response.js').default} response - Response being built.
 * @param {object} options - Render options.
 * @param {import('./base-form.js').default} options.form - Form instance to re-render.
 * @param {Object} options.props - Page props to render alongside the form.
 * @param {Error|string} [options.error] - Validation error, or a notice code for the template.
 * @param {number} [options.status] - Response status; required when `error` is a notice code.
 * @returns {Promise<import('../http-router/server-response.js').default>} The updated response.
 */
export async function renderWithFreshCsrf(context, request, response, { form, props, error, status }) {
    // A notice code carries no status of its own, so callers recovering from a
    // rejected submission pass the caught error's status explicitly. The response
    // keeps reporting the rejection honestly even though the page renders.
    response.status = status || error?.httpStatusCode || 500;

    return response.updateProps(Object.assign({}, props, {
        form: await getCsrfFormContext(context, request, response, form, error),
    }));
}

// sids minted for requests that arrived without a CSRF cookie. One request can
// mint several tokens (e.g. a page header's logout form plus the page's own
// form); without this, each would get its own sid, the last Set-Cookie would
// win, and every earlier token would fail verification.
const mintedSids = new WeakMap();

// Reuses the browser's existing sid when the cookie carries one, and mints a
// new one otherwise. Reusing sid is what keeps a second tab (or a reload)
// from invalidating forms already on screen: every render signs a fresh
// token, but all of them verify against the same sid until the cookie is
// cleared or the secret rotates.
async function mintCsrfToken(context, request) {
    const signer = context.getService('CsrfTokenSigner');
    const sid = getRequestSid(request);
    const token = await signer.sign(sid, CSRF_TOKEN_TTL_SECONDS);

    return { sid, token };
}

function getRequestSid(request) {
    const existingSid = request.getCookie(CSRF_COOKIE_NAME);

    if (isNonEmptyString(existingSid)) {
        return existingSid;
    }

    let sid = mintedSids.get(request);

    if (!sid) {
        sid = generateSecretToken();
        mintedSids.set(request, sid);
    }

    return sid;
}

/**
 * Reads submitted form data and validates its CSRF token before callers construct a Form.
 * @param {import('../context/request-context.js').default} context - Current request context.
 * @param {import('../http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @returns {Promise<FormData>} Parsed form data after CSRF validation succeeds.
 * @throws {ForbiddenError} When the CSRF cookie or submitted token is missing, forged, expired, or bound to a different sid.
 */
export async function validateCsrfFormData(context, request) {
    const formData = await request.formData();
    await validateCsrfToken(context, request, formData.get(CSRF_FIELD_NAME));

    return formData;
}

/**
 * Validates the CSRF header used by one-shot raw upload bodies without reading the body.
 * @param {import('../context/request-context.js').default} context - Current request context.
 * @param {import('../http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @returns {Promise<void>}
 * @throws {ForbiddenError} When the CSRF cookie or header token is invalid.
 */
export async function validateCsrfHeader(context, request) {
    await validateCsrfToken(context, request, request.headers.get(CSRF_HEADER_NAME));
}

async function validateCsrfToken(context, request, token) {
    const sid = request.getCookie(CSRF_COOKIE_NAME);
    const signer = context.getService('CsrfTokenSigner');

    const isValidToken = isNonEmptyString(sid)
        && isNonEmptyString(token)
        && await signer.verify(token, sid);

    if (!isValidToken) {
        throw new ForbiddenError('That form couldn\'t be verified. Please reload and try again.', {
            code: INVALID_CSRF_TOKEN_CODE,
        });
    }

}

/**
 * Clears the browser's CSRF cookie.
 *
 * Unlike a stored pre-session, there is nothing server-side to delete: the
 * token's validity lives entirely in its signature, so clearing the cookie
 * only removes the sid the browser would otherwise keep resubmitting for
 * reuse. This is deliberate at the login and signup boundary: the CSRF cookie
 * has served its purpose once a real session exists.
 *
 * @param {import('../http-router/server-request-interface.js').ServerRequestInterface} request - Current request.
 * @param {import('../http-router/server-response.js').default} response - Response being built.
 * @returns {void}
 */
export function clearCsrfToken(request, response) {
    response.setCookie(CSRF_COOKIE_NAME, '', {
        path: '/',
        maxAge: 0,
        secure: isSecureRequest(request),
        httpOnly: true,
        sameSite: 'Lax',
    });
}
